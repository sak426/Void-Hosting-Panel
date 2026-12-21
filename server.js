const express = require("express");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, execSync } = require("child_process");
const { WebSocketServer } = require("ws");

const BRAND_NAME = process.env.BRAND_NAME || "Void Hosting";
const PANEL_PORT = Number(process.env.PANEL_PORT || 3000);
const BIND_HOST = process.env.BIND_HOST || "0.0.0.0";
const RUNTIME_MODE = (process.env.RUNTIME_MODE || "non-docker").toLowerCase();
const NETWORK_MODE = (process.env.NETWORK_MODE || "ipv4").toLowerCase();
const PUBLIC_IP = process.env.PUBLIC_IP || "127.0.0.1";
const OWNER_EMAIL = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
const OWNER_PASS_HASH = process.env.OWNER_PASS_HASH || "";
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SERVERS_DIR = process.env.SERVERS_DIR || path.join(__dirname, "servers");
const BACKUPS_DIR = process.env.BACKUPS_DIR || path.join(__dirname, "backups");
const DB_FILE = path.join(DATA_DIR, "db.json");

for (const d of [DATA_DIR, SERVERS_DIR, BACKUPS_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, key] = stored.split(":");
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(key, "hex");
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function signToken(payload) {
  const head = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 7 * 86400000 })).toString("base64url");
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac("sha256", JWT_SECRET).update(`${parts[0]}.${parts[1]}`).digest("base64url");
  if (parts[2] !== expected) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function loadDb() {
  let db = { nextServerNumber: 1, users: [], servers: [] };
  if (fs.existsSync(DB_FILE)) {
    try {
      db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    } catch {}
  }
  if (!Array.isArray(db.users)) db.users = [];
  if (!Array.isArray(db.servers)) db.servers = [];
  if (!db.nextServerNumber) db.nextServerNumber = db.servers.length + 1;

  if (OWNER_EMAIL) {
    let owner = db.users.find((u) => u.email.toLowerCase() === OWNER_EMAIL);
    if (!owner) {
      owner = {
        id: crypto.randomUUID(),
        name: OWNER_EMAIL.split("@")[0].replace(/[^a-zA-Z0-9 _-]/g, "") || "Owner",
        email: OWNER_EMAIL,
        passHash: OWNER_PASS_HASH,
        role: "owner",
        createdAt: Date.now()
      };
      db.users.push(owner);
    } else {
      owner.role = "owner";
      if (OWNER_PASS_HASH) owner.passHash = OWNER_PASS_HASH;
    }
  }

  for (const u of db.users) {
    if (OWNER_EMAIL && u.email.toLowerCase() === OWNER_EMAIL) u.role = "owner";
  }

  saveDb(db);
  return db;
}

function saveDb(db) {
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

let db = loadDb();

const runtimes = new Map();
const wsClients = new Set();

function getRuntime(serverId) {
  if (!runtimes.has(serverId)) {
    runtimes.set(serverId, {
      proc: null,
      status: "offline",
      logs: [],
      players: [],
      cpu: 0,
      ramMb: 0,
      diskMb: 0,
      historyCpu: Array(20).fill(0),
      historyRam: Array(20).fill(0)
    });
  }
  return runtimes.get(serverId);
}

function pushLog(serverId, text) {
  const rt = getRuntime(serverId);
  const lines = String(text).replace(/\r/g, "").split("\n").filter(Boolean);
  for (const line of lines) {
    rt.logs.push(line);
    if (rt.logs.length > 250) rt.logs.shift();

    const joinMatch = line.match(/:\s*([A-Za-z0-9_]{2,16})\s+joined the game/i);
    if (joinMatch && !rt.players.includes(joinMatch[1])) rt.players.push(joinMatch[1]);
    const leaveMatch = line.match(/:\s*([A-Za-z0-9_]{2,16})\s+left the game/i);
    if (leaveMatch) rt.players = rt.players.filter((p) => p !== leaveMatch[1]);
    if (/Done \([0-9.]+s\)! For help/i.test(line)) {
      rt.status = "online";
      broadcastServer(serverId, { type: "status", serverId, status: "online" });
    }
    broadcastServer(serverId, { type: "log", serverId, line });
  }
}

function broadcastServer(serverId, payload) {
  const msg = JSON.stringify(payload);
  for (const client of wsClients) {
    if (client.readyState === 1 && (!client.serverId || client.serverId === serverId)) {
      client.send(msg);
    }
  }
}

function recordActivity(srv, action, actor) {
  if (!Array.isArray(srv.activity)) srv.activity = [];
  srv.activity.unshift({ action, actor, time: Date.now() });
  if (srv.activity.length > 40) srv.activity.length = 40;
  saveDb(db);
}

function getServerDir(serverId) {
  const dir = path.join(SERVERS_DIR, serverId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeResolve(baseDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const full = path.resolve(baseDir, clean);
  if (!full.startsWith(path.resolve(baseDir))) throw new Error("Invalid path");
  return full;
}

function getDirSizeMb(dir) {
  try {
    const out = execSync(`du -sm "${dir}" 2>/dev/null || echo "0"`, { encoding: "utf8" });
    return Number(out.split(/\s+/)[0]) || 0;
  } catch {
    return 0;
  }
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "User-Agent": "VoidHostingPanel/1.0" }, timeout: 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(httpGetJson(res.headers.location));
      }
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => { req.destroy(); reject(new Error("Request timeout")); });
    req.on("error", reject);
  });
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "User-Agent": "VoidHostingPanel/1.0" }, timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(downloadFile(res.headers.location, destPath));
      }
      if (res.statusCode !== 200) return reject(new Error(`Download failed: HTTP ${res.statusCode}`));
      const file = fs.createWriteStream(destPath);
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve(destPath)));
      file.on("error", reject);
    });
    req.on("timeout", () => { req.destroy(); reject(new Error("Download timeout")); });
    req.on("error", reject);
  });
}

async function installServerJar(srv) {
  const dir = getServerDir(srv.id);
  const jarPath = path.join(dir, srv.jarFile || "server.jar");
  const sw = (srv.software || "paper").toLowerCase();
  const ver = (srv.version || "1.21.4").trim();

  pushLog(srv.id, `[Void Hosting] Downloading ${sw.toUpperCase()} ${ver}...`);
  let url = "";
  if (sw === "purpur") {
    url = `https://api.purpurmc.org/v2/purpur/${encodeURIComponent(ver)}/latest/download`;
  } else if (sw === "velocity") {
    const proj = await httpGetJson("https://api.papermc.io/v2/projects/velocity");
    const vLatest = proj.versions[proj.versions.length - 1];
    const builds = await httpGetJson(`https://api.papermc.io/v2/projects/velocity/versions/${vLatest}`);
    const bLatest = builds.builds[builds.builds.length - 1];
    const bInfo = await httpGetJson(`https://api.papermc.io/v2/projects/velocity/versions/${vLatest}/builds/${bLatest}`);
    const fname = bInfo.downloads.application.name;
    url = `https://api.papermc.io/v2/projects/velocity/versions/${vLatest}/builds/${bLatest}/downloads/${fname}`;
  } else {
    const proj = await httpGetJson("https://api.papermc.io/v2/projects/paper");
    const targetVer = proj.versions.includes(ver) ? ver : proj.versions[proj.versions.length - 1];
    const builds = await httpGetJson(`https://api.papermc.io/v2/projects/paper/versions/${targetVer}`);
    const bLatest = builds.builds[builds.builds.length - 1];
    const bInfo = await httpGetJson(`https://api.papermc.io/v2/projects/paper/versions/${targetVer}/builds/${bLatest}`);
    const fname = bInfo.downloads.application.name;
    url = `https://api.papermc.io/v2/projects/paper/versions/${targetVer}/builds/${bLatest}/downloads/${fname}`;
  }

  await downloadFile(url, jarPath);
  fs.writeFileSync(path.join(dir, "eula.txt"), "eula=true\n");
  const propFile = path.join(dir, "server.properties");
  if (!fs.existsSync(propFile)) {
    fs.writeFileSync(
      propFile,
      `server-port=${srv.port}\nmotd=\\u00A7b${BRAND_NAME} \\u00A77| \\u00A7f${srv.name}\nmax-players=20\nonline-mode=false\ndifficulty=normal\ngamemode=survival\npvp=true\n`
    );
  }
  pushLog(srv.id, `[Void Hosting] ${sw.toUpperCase()} JAR ready!`);
}

async function startMinecraftServer(srv) {
  const rt = getRuntime(srv.id);
  if (rt.proc) return;
  const dir = getServerDir(srv.id);
  const jarName = srv.jarFile || "server.jar";
  const jarPath = path.join(dir, jarName);

  rt.status = "starting";
  rt.players = [];
  broadcastServer(srv.id, { type: "status", serverId: srv.id, status: "starting" });

  if (!fs.existsSync(jarPath)) {
    try {
      await installServerJar(srv);
    } catch (err) {
      rt.status = "offline";
      pushLog(srv.id, `[ERROR] JAR download failed: ${err.message}`);
      broadcastServer(srv.id, { type: "status", serverId: srv.id, status: "offline" });
      return;
    }
  }

  fs.writeFileSync(path.join(dir, "eula.txt"), "eula=true\n");
  const ramMb = Math.max(512, Number(srv.ramMb || 2048));
  const extraFlags = String(srv.javaFlags || "-XX:+UseG1GC").split(/\s+/).filter(Boolean);

  let proc;
  if (RUNTIME_MODE === "docker") {
    const cname = `void_${srv.id.replace(/[^a-zA-Z0-9_.-]/g, "")}`;
    try { execSync(`docker rm -f ${cname} >/dev/null 2>&1 || true`); } catch {}
    const dockerArgs = [
      "run", "--rm", "-i", "--name", cname,
      "-m", `${ramMb}m`,
      "-p", `${srv.port}:${srv.port}/tcp`,
      "-p", `${srv.port}:${srv.port}/udp`,
      "-v", `${dir}:/data`,
      "-w", "/data",
      "eclipse-temurin:21-jre",
      "java", `-Xms256M`, `-Xmx${ramMb}M`, ...extraFlags, "-jar", jarName, "nogui"
    ];
    pushLog(srv.id, `[Void Hosting] Booting Docker container (${ramMb}MB RAM, port ${srv.port})...`);
    proc = spawn("docker", dockerArgs, { cwd: dir });
  } else {
    pushLog(srv.id, `[Void Hosting] Booting Native Java (${ramMb}MB RAM, port ${srv.port})...`);
    proc = spawn("java", [`-Xms256M`, `-Xmx${ramMb}M`, ...extraFlags, "-jar", jarName, "nogui"], { cwd: dir });
  }

  rt.proc = proc;
  proc.stdout.on("data", (d) => pushLog(srv.id, d.toString("utf8")));
  proc.stderr.on("data", (d) => pushLog(srv.id, d.toString("utf8")));
  proc.on("close", (code) => {
    rt.proc = null;
    rt.status = "offline";
    rt.players = [];
    rt.cpu = 0;
    rt.ramMb = 0;
    pushLog(srv.id, `[Void Hosting] Server process exited (code ${code ?? 0}).`);
    broadcastServer(srv.id, { type: "status", serverId: srv.id, status: "offline" });
  });
}

function stopMinecraftServer(srv, force = false) {
  const rt = getRuntime(srv.id);
  if (!rt.proc) {
    rt.status = "offline";
    return;
  }
  if (force) {
    pushLog(srv.id, `[Void Hosting] Force killing server...`);
    if (RUNTIME_MODE === "docker") {
      try { execSync(`docker kill void_${srv.id.replace(/[^a-zA-Z0-9_.-]/g, "")} >/dev/null 2>&1 || true`); } catch {}
    }
    rt.proc.kill("SIGKILL");
  } else {
    rt.status = "stopping";
    broadcastServer(srv.id, { type: "status", serverId: srv.id, status: "stopping" });
    try { rt.proc.stdin.write("stop\n"); } catch { rt.proc.kill("SIGTERM"); }
  }
}

setInterval(() => {
  for (const srv of db.servers) {
    const rt = getRuntime(srv.id);
    if (rt.proc && rt.proc.pid) {
      try {
        const out = execSync(`ps -p ${rt.proc.pid} -o %cpu=,rss= 2>/dev/null || echo "0 0"`, { encoding: "utf8" }).trim();
        const [cpuStr, rssStr] = out.split(/\s+/);
        rt.cpu = Math.min(100 * (srv.cpuCores || 2), Number(cpuStr) || 0);
        rt.ramMb = Math.round((Number(rssStr) || 0) / 1024);
      } catch {
        rt.cpu = 0;
      }
      if (rt.status === "starting" && rt.ramMb > 120) rt.status = "online";
    } else {
      rt.cpu = 0;
      rt.ramMb = 0;
    }
    rt.diskMb = getDirSizeMb(getServerDir(srv.id));
    rt.historyCpu.push(Number(rt.cpu.toFixed(1)));
    rt.historyRam.push(rt.ramMb);
    if (rt.historyCpu.length > 24) rt.historyCpu.shift();
    if (rt.historyRam.length > 24) rt.historyRam.shift();

    broadcastServer(srv.id, {
      type: "stats",
      serverId: srv.id,
      status: rt.status,
      cpu: Number(rt.cpu.toFixed(1)),
      ramMb: rt.ramMb,
      diskMb: rt.diskMb,
      players: rt.players,
      historyCpu: rt.historyCpu,
      historyRam: rt.historyRam
    });
  }
}, 2500);

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.static(__dirname));

function authMiddleware(req, res, next) {
  const hdr = req.headers.authorization || "";
  const token = hdr.startsWith("Bearer ") ? hdr.slice(7) : "";
  const decoded = verifyToken(token);
  if (!decoded) return res.status(401).json({ error: "Unauthorized" });
  const user = db.users.find((u) => u.id === decoded.id);
  if (!user) return res.status(401).json({ error: "User not found" });
  if (OWNER_EMAIL && user.email.toLowerCase() === OWNER_EMAIL) user.role = "owner";
  req.user = user;
  next();
}

function ownerOnly(req, res, next) {
  if (req.user.role !== "owner") return res.status(403).json({ error: "Owner permission required" });
  next();
}

function canAccessServer(user, srv) {
  if (!srv) return false;
  if (user.role === "owner") return true;
  if (srv.ownerEmail.toLowerCase() === user.email.toLowerCase()) return true;
  return Array.isArray(srv.subusers) && srv.subusers.includes(user.email.toLowerCase());
}

function enrichServer(srv) {
  const rt = getRuntime(srv.id);
  return {
    ...srv,
    ip: PUBLIC_IP,
    status: rt.status,
    cpu: Number(rt.cpu.toFixed(1)),
    ramMb: rt.ramMb,
    diskMb: rt.diskMb,
    players: rt.players,
    historyCpu: rt.historyCpu,
    historyRam: rt.historyRam
  };
}

app.post("/api/auth/login", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const user = db.users.find((u) => u.email.toLowerCase() === email);
  if (!user || !verifyPassword(password, user.passHash)) {
    return res.status(401).json({ error: "Invalid Gmail or password" });
  }
  if (OWNER_EMAIL && user.email.toLowerCase() === OWNER_EMAIL) {
    user.role = "owner";
    saveDb(db);
  }
  const token = signToken({ id: user.id, email: user.email, role: user.role });
  res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
});

app.post("/api/auth/register", (req, res) => {
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!name || !email.includes("@") || password.length < 6) {
    return res.status(400).json({ error: "Valid name, Gmail aur kam se kam 6-char password dalein" });
  }
  if (db.users.some((u) => u.email.toLowerCase() === email)) {
    return res.status(409).json({ error: "Account already exists. Please Sign In." });
  }
  const role = OWNER_EMAIL && email === OWNER_EMAIL ? "owner" : "user";
  const user = { id: crypto.randomUUID(), name, email, passHash: hashPassword(password), role, createdAt: Date.now() };
  db.users.push(user);
  saveDb(db);
  const token = signToken({ id: user.id, email: user.email, role: user.role });
  res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
});

app.get("/api/auth/me", authMiddleware, (req, res) => {
  res.json({
    user: { id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role },
    system: {
      brand: BRAND_NAME,
      runtimeMode: RUNTIME_MODE,
      networkMode: NETWORK_MODE,
      publicIp: PUBLIC_IP,
      totalRamGb: Math.round(os.totalmem() / 1073741824),
      cpuCores: os.cpus().length
    }
  });
});

app.get("/api/servers", authMiddleware, (req, res) => {
  const visible = db.servers.filter((s) => canAccessServer(req.user, s)).map(enrichServer);
  res.json({ servers: visible });
});

app.post("/api/servers", authMiddleware, ownerOnly, (req, res) => {
  const num = db.nextServerNumber++;
  const defaultName = `Paid Server #${num}`;
  const usedPorts = new Set(db.servers.map((s) => Number(s.port)));
  let port = Number(req.body.port) || 25565;
  while (usedPorts.has(port)) port++;

  const srv = {
    id: crypto.randomBytes(4).toString("hex"),
    number: num,
    name: String(req.body.name || "").trim() || defaultName,
    ownerEmail: String(req.body.ownerEmail || req.user.email).trim().toLowerCase(),
    subusers: [],
    software: String(req.body.software || "paper").toLowerCase(),
    version: String(req.body.version || "1.21.4").trim(),
    jarFile: "server.jar",
    javaFlags: "-XX:+UseG1GC",
    ramMb: Math.max(512, Number(req.body.ramMb || 4096)),
    diskGb: Math.max(5, Number(req.body.diskGb || 25)),
    cpuCores: Math.max(1, Number(req.body.cpuCores || 4)),
    port,
    node: `${BRAND_NAME} Mumbai`,
    createdAt: Date.now(),
    schedules: [],
    databases: [],
    subdomains: [],
    activity: [{ action: `Created ${defaultName}`, actor: req.user.email, time: Date.now() }]
  };

  getServerDir(srv.id);
  db.servers.push(srv);
  saveDb(db);
  res.json({ server: enrichServer(srv) });
});

app.delete("/api/servers/:id", authMiddleware, ownerOnly, (req, res) => {
  const idx = db.servers.findIndex((s) => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Server not found" });
  const srv = db.servers[idx];
  stopMinecraftServer(srv, true);
  fs.rmSync(getServerDir(srv.id), { recursive: true, force: true });
  db.servers.splice(idx, 1);
  runtimes.delete(srv.id);
  saveDb(db);
  res.json({ ok: true });
});

app.post("/api/servers/:id/power", authMiddleware, async (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const action = String(req.body.action || "");
  recordActivity(srv, `Power: ${action.toUpperCase()}`, req.user.email);
  if (action === "start") {
    startMinecraftServer(srv);
  } else if (action === "stop") {
    stopMinecraftServer(srv, false);
  } else if (action === "kill") {
    stopMinecraftServer(srv, true);
  } else if (action === "restart") {
    stopMinecraftServer(srv, false);
    setTimeout(() => startMinecraftServer(srv), 3500);
  }
  res.json({ ok: true });
});

app.post("/api/servers/:id/command", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const cmd = String(req.body.command || "").trim();
  const rt = getRuntime(srv.id);
  if (!rt.proc) return res.status(400).json({ error: "Server offline hai" });
  rt.proc.stdin.write(`${cmd}\n`);
  pushLog(srv.id, `> ${cmd}`);
  res.json({ ok: true });
});

app.get("/api/servers/:id/files", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  try {
    const base = getServerDir(srv.id);
    const target = safeResolve(base, req.query.path || "");
    const items = fs.readdirSync(target, { withFileTypes: true }).map((e) => {
      const full = path.join(target, e.name);
      const st = fs.statSync(full);
      return {
        name: e.name,
        isDir: e.isDirectory(),
        size: st.size,
        mtime: st.mtimeMs,
        path: path.relative(base, full).replace(/\\/g, "/")
      };
    });
    items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    res.json({ path: path.relative(base, target).replace(/\\/g, "/"), items });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/servers/:id/file", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  try {
    const full = safeResolve(getServerDir(srv.id), req.query.path || "");
    const content = fs.readFileSync(full, "utf8");
    res.json({ content });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/servers/:id/file", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  try {
    const full = safeResolve(getServerDir(srv.id), req.body.path || "");
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, String(req.body.content ?? ""), "utf8");
    recordActivity(srv, `Edited file ${req.body.path}`, req.user.email);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/servers/:id/folder", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  try {
    const full = safeResolve(getServerDir(srv.id), req.body.path || "");
    fs.mkdirSync(full, { recursive: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/servers/:id/file", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  try {
    const full = safeResolve(getServerDir(srv.id), req.query.path || "");
    fs.rmSync(full, { recursive: true, force: true });
    recordActivity(srv, `Deleted ${req.query.path}`, req.user.email);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/servers/:id/properties", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const file = path.join(getServerDir(srv.id), "server.properties");
  const props = {};
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      props[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  res.json({ properties: props });
});

app.post("/api/servers/:id/properties", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const props = req.body.properties || {};
  const lines = Object.entries(props).map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(path.join(getServerDir(srv.id), "server.properties"), lines.join("\n") + "\n");
  recordActivity(srv, "Updated server.properties", req.user.email);
  res.json({ ok: true });
});

app.post("/api/servers/:id/startup", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  if (req.body.name) srv.name = String(req.body.name).trim();
  if (req.body.jarFile) srv.jarFile = String(req.body.jarFile).trim();
  if (req.body.javaFlags !== undefined) srv.javaFlags = String(req.body.javaFlags).trim();
  if (req.user.role === "owner") {
    if (req.body.ramMb) srv.ramMb = Math.max(512, Number(req.body.ramMb));
    if (req.body.diskGb) srv.diskGb = Math.max(5, Number(req.body.diskGb));
    if (req.body.cpuCores) srv.cpuCores = Math.max(1, Number(req.body.cpuCores));
    if (req.body.port) srv.port = Number(req.body.port);
  }
  recordActivity(srv, "Updated Startup/Settings", req.user.email);
  saveDb(db);
  res.json({ server: enrichServer(srv) });
});

app.post("/api/servers/:id/switch-egg", authMiddleware, async (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  srv.software = String(req.body.software || "paper").toLowerCase();
  srv.version = String(req.body.version || "1.21.4").trim();
  saveDb(db);
  try {
    await installServerJar(srv);
    recordActivity(srv, `Switched Egg to ${srv.software} ${srv.version}`, req.user.email);
    res.json({ ok: true, server: enrichServer(srv) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/plugins/search", authMiddleware, async (req, res) => {
  const q = String(req.query.q || "").trim();
  const facets = encodeURIComponent('[["categories:paper","categories:spigot","categories:bukkit","categories:purpur"]]');
  const url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(q)}&facets=${facets}&limit=15`;
  try {
    const data = await httpGetJson(url);
    const hits = (data.hits || []).map((h) => ({
      id: h.project_id,
      slug: h.slug,
      title: h.title,
      description: h.description,
      downloads: h.downloads,
      icon: h.icon_url
    }));
    res.json({ plugins: hits });
  } catch (err) {
    res.status(500).json({ error: "Plugin search failed: " + err.message });
  }
});

async function installModrinthPlugin(srv, slugOrId) {
  const versions = await httpGetJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(slugOrId)}/version`);
  if (!Array.isArray(versions) || !versions.length) throw new Error("No downloadable version found");
  const picked = versions.find((v) => (v.loaders || []).some((l) => ["paper", "purpur", "spigot", "bukkit"].includes(l))) || versions[0];
  const file = (picked.files || []).find((f) => f.primary) || picked.files[0];
  if (!file || !file.url) throw new Error("Plugin JAR URL missing");
  const pluginsDir = path.join(getServerDir(srv.id), "plugins");
  fs.mkdirSync(pluginsDir, { recursive: true });
  const dest = path.join(pluginsDir, file.filename);
  await downloadFile(file.url, dest);
  return file.filename;
}

app.get("/api/servers/:id/plugins", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const dir = path.join(getServerDir(srv.id), "plugins");
  fs.mkdirSync(dir, { recursive: true });
  const jars = fs.readdirSync(dir).filter((f) => f.endsWith(".jar")).map((f) => ({
    name: f,
    size: fs.statSync(path.join(dir, f)).size
  }));
  res.json({ installed: jars });
});

app.post("/api/servers/:id/plugins/install", authMiddleware, async (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  try {
    const filename = await installModrinthPlugin(srv, req.body.slug || req.body.id);
    recordActivity(srv, `Installed plugin ${filename}`, req.user.email);
    res.json({ ok: true, filename });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const AUTO_PACKS = {
  smp: {
    name: "Essential SMP Pack",
    slugs: ["luckperms", "essentialsx", "viaversion", "spark"]
  },
  performance: {
    name: "Lag Fix & Performance Pack",
    slugs: ["spark", "chunky", "serverutils"]
  },
  security: {
    name: "Security & Grief Protection Pack",
    slugs: ["worldguard", "worldedit", "luckperms"]
  },
  pvp: {
    name: "Lifesteal & PvP Starter Pack",
    slugs: ["viaversion", "viabackwards", "luckperms", "tab-was-taken"]
  }
};

app.post("/api/servers/:id/plugins/auto-pack", authMiddleware, async (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const pack = AUTO_PACKS[req.body.pack];
  if (!pack) return res.status(400).json({ error: "Invalid pack" });
  const installed = [];
  const failed = [];
  for (const slug of pack.slugs) {
    try {
      installed.push(await installModrinthPlugin(srv, slug));
    } catch (e) {
      failed.push(slug);
    }
  }
  recordActivity(srv, `Auto-Installed ${pack.name} (${installed.length} plugins)`, req.user.email);
  res.json({ ok: true, pack: pack.name, installed, failed });
});

app.get("/api/servers/:id/backups", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const bDir = path.join(BACKUPS_DIR, srv.id);
  fs.mkdirSync(bDir, { recursive: true });
  const files = fs.readdirSync(bDir).filter((f) => f.endsWith(".tar.gz")).map((f) => {
    const st = fs.statSync(path.join(bDir, f));
    return { name: f, size: st.size, createdAt: st.mtimeMs };
  });
  res.json({ backups: files.sort((a, b) => b.createdAt - a.createdAt) });
});

app.post("/api/servers/:id/backups", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const bDir = path.join(BACKUPS_DIR, srv.id);
  fs.mkdirSync(bDir, { recursive: true });
  const fname = `backup-${Date.now()}.tar.gz`;
  try {
    execSync(`tar -czf "${path.join(bDir, fname)}" -C "${getServerDir(srv.id)}" .`);
    recordActivity(srv, `Created backup ${fname}`, req.user.email);
    res.json({ ok: true, name: fname });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/servers/:id/backups/:name", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const file = safeResolve(path.join(BACKUPS_DIR, srv.id), req.params.name);
  fs.rmSync(file, { force: true });
  res.json({ ok: true });
});

app.post("/api/servers/:id/subusers", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!email.includes("@")) return res.status(400).json({ error: "Valid email dalein" });
  if (!Array.isArray(srv.subusers)) srv.subusers = [];
  if (!srv.subusers.includes(email)) srv.subusers.push(email);
  recordActivity(srv, `Added subuser ${email}`, req.user.email);
  saveDb(db);
  res.json({ subusers: srv.subusers });
});

app.delete("/api/servers/:id/subusers/:email", authMiddleware, (req, res) => {
  const srv = db.servers.find((s) => s.id === req.params.id);
  if (!canAccessServer(req.user, srv)) return res.status(403).json({ error: "Forbidden" });
  srv.subusers = (srv.subusers || []).filter((e) => e !== req.params.email.toLowerCase());
  saveDb(db);
  res.json({ subusers: srv.subusers });
});

app.get("/api/admin/users", authMiddleware, ownerOnly, (req, res) => {
  res.json({
    users: db.users.map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, createdAt: u.createdAt }))
  });
});

app.post("/api/admin/users/role", authMiddleware, ownerOnly, (req, res) => {
  const target = db.users.find((u) => u.id === req.body.userId);
  if (!target) return res.status(404).json({ error: "User not found" });
  if (target.email.toLowerCase() === OWNER_EMAIL) {
    return res.status(400).json({ error: "Main Owner Gmail ka role change nahi ho sakta" });
  }
  target.role = req.body.role === "owner" ? "owner" : "user";
  saveDb(db);
  res.json({ ok: true });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const u = new URL(req.url, `http://localhost:${PANEL_PORT}`);
  const decoded = verifyToken(u.searchParams.get("token"));
  if (!decoded) return ws.close(4001, "Unauthorized");
  ws.userId = decoded.id;
  ws.serverId = u.searchParams.get("serverId") || null;
  wsClients.add(ws);

  if (ws.serverId) {
    const rt = getRuntime(ws.serverId);
    ws.send(JSON.stringify({
      type: "init",
      serverId: ws.serverId,
      status: rt.status,
      logs: rt.logs,
      cpu: rt.cpu,
      ramMb: rt.ramMb,
      diskMb: rt.diskMb,
      players: rt.players,
      historyCpu: rt.historyCpu,
      historyRam: rt.historyRam
    }));
  }

  ws.on("close", () => wsClients.delete(ws));
});

server.listen(PANEL_PORT, BIND_HOST, () => {
  console.log(`[${BRAND_NAME}] Panel running on ${BIND_HOST}:${PANEL_PORT} (${RUNTIME_MODE} | ${NETWORK_MODE})`);
});
