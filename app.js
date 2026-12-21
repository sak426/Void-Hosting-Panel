const state = {
  token: localStorage.getItem("void_token") || "",
  user: null,
  system: null,
  servers: [],
  activeServerId: null,
  activePtab: "overview",
  cwd: "",
  ws: null,
  authMode: "signin"
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(window._toastT);
  window._toastT = setTimeout(() => el.classList.add("hidden"), 2600);
}

function esc(s) {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

async function api(url, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// AUTH UI
$("tab-signin").onclick = () => switchAuthMode("signin");
$("tab-signup").onclick = () => switchAuthMode("signup");

function switchAuthMode(mode) {
  state.authMode = mode;
  $("tab-signin").classList.toggle("active", mode === "signin");
  $("tab-signup").classList.toggle("active", mode === "signup");
  $("name-field").classList.toggle("hidden", mode === "signin");
  $("auth-title").textContent = mode === "signin" ? "Sign in to your account" : "Create your Void account";
  $("auth-submit").textContent = mode === "signin" ? "Sign In" : "Create Account";
  $("auth-msg").classList.add("hidden");
}

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("auth-msg").classList.add("hidden");
  try {
    const endpoint = state.authMode === "signin" ? "/api/auth/login" : "/api/auth/register";
    const body = {
      name: $("auth-name").value.trim(),
      email: $("auth-email").value.trim(),
      password: $("auth-pass").value
    };
    const data = await api(endpoint, { method: "POST", body: JSON.stringify(body) });
    state.token = data.token;
    localStorage.setItem("void_token", data.token);
    await bootApp();
  } catch (err) {
    $("auth-msg").textContent = err.message;
    $("auth-msg").classList.remove("hidden");
  }
});

// 3-LINE DRAWER
function openDrawer() {
  $("nav-drawer").classList.add("open");
  $("drawer-backdrop").classList.remove("hidden");
}
function closeDrawer() {
  $("nav-drawer").classList.remove("open");
  $("drawer-backdrop").classList.add("hidden");
}
$("hamburger-btn").onclick = openDrawer;
$("drawer-close").onclick = closeDrawer;
$("drawer-backdrop").onclick = closeDrawer;
$("brand-home").onclick = () => showDashboard();

document.querySelectorAll(".drawer-item[data-nav]").forEach((btn) => {
  btn.onclick = () => {
    closeDrawer();
    const nav = btn.dataset.nav;
    if (nav === "dashboard" || nav === "servers") showDashboard();
    else if (nav === "create-server") openCreateModal();
    else if (nav === "manage-users") openUsersModal();
    else if (nav === "node-info" && state.system) {
      showToast(`Node: ${state.system.runtimeMode.toUpperCase()} | ${state.system.networkMode.toUpperCase()} | ${state.system.publicIp}`);
    }
  };
});

$("drawer-logout").onclick = () => {
  localStorage.removeItem("void_token");
  state.token = "";
  if (state.ws) state.ws.close();
  location.reload();
};

document.querySelectorAll("[data-close-modal]").forEach((b) => {
  b.onclick = () => $(b.dataset.closeModal).classList.add("hidden");
});

// BOOT APP
async function bootApp() {
  if (!state.token) {
    $("auth-view").classList.remove("hidden");
    $("app-shell").classList.add("hidden");
    return;
  }
  try {
    const me = await api("/api/auth/me");
    state.user = me.user;
    state.system = me.system;

    $("auth-view").classList.add("hidden");
    $("app-shell").classList.remove("hidden");

    // Dynamic User Name everywhere
    const displayName = state.user.name || state.user.email.split("@")[0];
    $("welcome-heading").textContent = `Welcome back, ${displayName}`;
    $("top-username").textContent = displayName;
    $("user-avatar").textContent = displayName[0].toUpperCase();

    const isOwner = state.user.role === "owner";
    const rolePill = $("role-pill");
    rolePill.textContent = isOwner ? "OWNER" : "USER";
    rolePill.classList.toggle("owner", isOwner);
    document.querySelectorAll(".owner-only").forEach((el) => el.classList.toggle("hidden", !isOwner));

    await refreshServers();
    showDashboard();
  } catch {
    localStorage.removeItem("void_token");
    state.token = "";
    $("auth-view").classList.remove("hidden");
    $("app-shell").classList.add("hidden");
  }
}

async function refreshServers() {
  const data = await api("/api/servers");
  state.servers = data.servers || [];
  renderDashboard();
  if (state.activeServerId) updateActivePanelHeader();
}

function showDashboard() {
  state.activeServerId = null;
  if (state.ws) { state.ws.close(); state.ws = null; }
  $("dashboard-view").classList.remove("hidden");
  $("panel-view").classList.add("hidden");
  refreshServers();
}

// RENDER DASHBOARD
function renderDashboard() {
  const q = ($("global-search").value || "").trim().toLowerCase();
  const list = state.servers.filter((s) => !q || s.name.toLowerCase().includes(q));

  let online = 0, usedRam = 0, totalRam = 0, totalCpu = 0;
  for (const s of state.servers) {
    if (s.status === "online") online++;
    usedRam += Number(s.ramMb || 0);
    totalRam += Number(s.ramMb ? s.ramMb : 0);
    totalCpu += Number(s.cpu || 0);
  }
  const allocRamGb = (state.servers.reduce((a, s) => a + Number(s.ramMb || 0), 0) / 1024).toFixed(1);
  const limitRamGb = (state.servers.reduce((a, s) => a + Number(s.ramMb ? (s.ramMbLimit || s.ramMb) : 0), 0) / 1024).toFixed(1);
  const sumLimitGb = (state.servers.reduce((a, s) => a + Number(s.ramMb || 0), 0) / 1024).toFixed(1);
  const actualAllocGb = (state.servers.reduce((a, s) => a + (Number(s.ramMbLimit || s.ramMb || 0)), 0) / 1024).toFixed(1);

  $("tele-online").textContent = `${online} Online`;
  $("tele-ram").textContent = `${(usedRam / 1024).toFixed(1)} / ${(state.system?.totalRamGb || actualAllocGb)} GB`;
  $("tele-cpu").textContent = `${totalCpu.toFixed(1)}%`;
  $("tele-mode").textContent = (state.system?.runtimeMode || "Protected").toUpperCase();

  const grid = $("server-cards-grid");
  if (!list.length) {
    grid.innerHTML = `<div class="empty-card">${state.user?.role === "owner" ? "Koi server nahi hai. Top-left 3-line menu se '+ Create Paid Server' banayein." : "Abhi aapke account par koi server assigned nahi hai."}</div>`;
    return;
  }

  grid.innerHTML = list.map((s) => {
    const maxRamMb = Math.max(512, Number(s.ramMbLimit || s.ramMb || 4096));
    const curRamMb = Number(s.ramMb || 0);
    const ramPct = Math.min(100, Math.round((curRamMb / maxRamMb) * 100));
    const diskMaxMb = Math.max(1024, Number(s.diskGb || 25) * 1024);
    const diskPct = Math.min(100, Math.round((Number(s.diskMb || 0) / diskMaxMb) * 100));
    const cpuPct = Math.min(100, Math.round(Number(s.cpu || 0) / (s.cpuCores || 1)));

    return `
      <article class="srv-card">
        <div class="srv-card-top">
          <div>
            <div class="srv-card-title">${esc(s.name)}</div>
            <span class="status-pill ${s.status}">${s.status.toUpperCase()}</span>
          </div>
          <div class="quick-pwr">
            <button title="Start" onclick="quickPower('${s.id}','start')">▶</button>
            <button title="Stop" onclick="quickPower('${s.id}','stop')">■</button>
            <button title="Restart" onclick="quickPower('${s.id}','restart')">↻</button>
            <button title="Console" onclick="openServer('${s.id}','console')">&gt;_</button>
          </div>
        </div>

        <div class="bar-group">
          <div>
            <div class="bar-row"><span class="muted">Memory</span><span>${curRamMb} MB / ${(maxRamMb/1024).toFixed(1)} GB</span></div>
            <div class="bar-track"><div class="bar-fill" style="width:${ramPct}%"></div></div>
          </div>
          <div>
            <div class="bar-row"><span class="muted">Disk</span><span>${s.diskMb || 0} MB / ${s.diskGb || 25} GB</span></div>
            <div class="bar-track"><div class="bar-fill" style="width:${diskPct}%"></div></div>
          </div>
          <div>
            <div class="bar-row"><span class="muted">CPU</span><span>${s.cpu || 0}% / ${s.cpuCores || 4} cores</span></div>
            <div class="bar-track"><div class="bar-fill cpu" style="width:${cpuPct}%"></div></div>
          </div>
        </div>

        <button class="manage-btn" onclick="openServer('${s.id}','overview')">Manage Instance →</button>
      </article>
    `;
  }).join("");
}

$("global-search").addEventListener("input", renderDashboard);

window.quickPower = async (id, action) => {
  try {
    await api(`/api/servers/${id}/power`, { method: "POST", body: JSON.stringify({ action }) });
    showToast(`Server ${action} command sent!`);
    setTimeout(refreshServers, 1200);
  } catch (err) { showToast(err.message); }
};

// OPEN SERVER CONTROL PANEL
window.openServer = async (id, tab = "overview") => {
  state.activeServerId = id;
  $("dashboard-view").classList.add("hidden");
  $("panel-view").classList.remove("hidden");
  updateActivePanelHeader();
  switchPanelTab(tab);
  connectServerWs(id);
};

function getActiveServer() {
  return state.servers.find((s) => s.id === state.activeServerId);
}

function updateActivePanelHeader() {
  const s = getActiveServer();
  if (!s) return;
  $("p-srv-name").textContent = s.name;
  $("p-srv-node").textContent = s.node || "Void Hosting Node";
  $("p-copy-ip").textContent = `${s.ip}:${s.port}`;
  const st = $("p-srv-status");
  st.textContent = (s.status || "offline").toUpperCase();
  st.className = `status-pill ${s.status || "offline"}`;

  $("ov-cpu").textContent = `${s.cpu || 0}%`;
  $("ov-cpu-limit").textContent = `${(s.cpuCores || 4) * 100}% / ${s.cpuCores || 4} cores`;
  $("ov-ram").textContent = `${s.ramMb || 0} MB`;
  $("ov-ram-limit").textContent = `Limit: ${s.ramMbLimit || s.ramMb || 4096} MB`;
  const diskPct = Math.min(100, Math.round(((s.diskMb || 0) / ((s.diskGb || 25) * 1024)) * 100));
  $("ov-disk-pct").textContent = `${diskPct}%`;
  $("ov-disk-used").textContent = `${s.diskMb || 0} MB`;
  $("ov-disk-limit").textContent = `${s.diskGb || 25} GB`;
  $("ov-players").textContent = `${(s.players || []).length} / 20`;
  $("ov-player-names").textContent = (s.players || []).length ? s.players.join(", ") : "No active players";

  drawLineChart("cpu-chart", s.historyCpu || [0], "#38bdf8");
  drawLineChart("ram-chart", s.historyRam || [0], "#10b981");
}

$("p-copy-ip").onclick = () => {
  navigator.clipboard?.writeText($("p-copy-ip").textContent);
  showToast("Server IP:Port copied!");
};

document.querySelectorAll(".pwr[data-power]").forEach((btn) => {
  btn.onclick = () => state.activeServerId && window.quickPower(state.activeServerId, btn.dataset.power);
});

// PANEL SIDEBAR TABS
document.querySelectorAll(".side-btn[data-ptab]").forEach((btn) => {
  btn.onclick = () => switchPanelTab(btn.dataset.ptab);
});

function switchPanelTab(tab) {
  state.activePtab = tab;
  document.querySelectorAll(".side-btn").forEach((b) => b.classList.toggle("active", b.dataset.ptab === tab));
  document.querySelectorAll(".ptab-content").forEach((el) => el.classList.toggle("hidden", el.id !== `ptab-${tab}`));

  if (tab === "files") loadFiles("");
  else if (tab === "startup") fillStartup();
  else if (tab === "settings") fillSettings();
  else if (tab === "players") renderPlayers();
  else if (tab === "plugins") { loadInstalledPlugins(); searchPlugins(""); }
  else if (tab === "properties") loadProperties();
  else if (tab === "backups") loadBackups();
  else if (tab === "users") renderSubusers();
  else if (tab === "activity") renderActivity();
  else if (tab === "network") renderNetwork();
}

// LIVE WEBSOCKET
function connectServerWs(serverId) {
  if (state.ws) state.ws.close();
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(state.token)}&serverId=${encodeURIComponent(serverId)}`);
  state.ws = ws;
  const out = $("console-output");
  out.textContent = "";

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    const s = getActiveServer();
    if (msg.type === "init") {
      out.textContent = (msg.logs || []).join("\n") + (msg.logs?.length ? "\n" : "");
      out.scrollTop = out.scrollHeight;
    } else if (msg.type === "log") {
      out.textContent += msg.line + "\n";
      out.scrollTop = out.scrollHeight;
    } else if (msg.type === "status" && s) {
      s.status = msg.status;
      updateActivePanelHeader();
    } else if (msg.type === "stats" && s) {
      Object.assign(s, {
        status: msg.status, cpu: msg.cpu, ramMb: msg.ramMb, diskMb: msg.diskMb,
        players: msg.players, historyCpu: msg.historyCpu, historyRam: msg.historyRam
      });
      updateActivePanelHeader();
      if (state.activePtab === "players") renderPlayers();
    }
  };
}

$("console-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cmd = $("console-cmd").value.trim();
  if (!cmd || !state.activeServerId) return;
  try {
    await api(`/api/servers/${state.activeServerId}/command`, { method: "POST", body: JSON.stringify({ command: cmd }) });
    $("console-cmd").value = "";
  } catch (err) { showToast(err.message); }
});

// LINE CHART
function drawLineChart(canvasId, points, color) {
  const c = $(canvasId);
  if (!c) return;
  const ctx = c.getContext("2d");
  const w = c.width = c.clientWidth || 600;
  const h = c.height = 90;
  ctx.clearRect(0, 0, w, h);
  const max = Math.max(10, ...points) * 1.2;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  points.forEach((v, i) => {
    const x = (i / Math.max(1, points.length - 1)) * w;
    const y = h - 8 - (v / max) * (h - 16);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

// FILE MANAGER
async function loadFiles(p) {
  state.cwd = p;
  $("files-cwd").textContent = "/" + p;
  const data = await api(`/api/servers/${state.activeServerId}/files?path=${encodeURIComponent(p)}`);
  const list = $("files-list");
  if (!data.items.length) { list.innerHTML = `<div class="muted sm">Empty directory</div>`; return; }
  list.innerHTML = data.items.map((f) => `
    <div class="list-row">
      <span style="cursor:pointer" onclick="${f.isDir ? `loadFiles('${esc(f.path)}')` : `openFileEditor('${esc(f.path)}')`}">
        ${f.isDir ? "📁" : "📄"} ${esc(f.name)}
      </span>
      <div class="inline-actions">
        <span class="muted sm">${f.isDir ? "Folder" : `${(f.size / 1024).toFixed(1)} KB`}</span>
        <button class="btn-danger sm" onclick="deleteFile('${esc(f.path)}')">Delete</button>
      </div>
    </div>
  `).join("");
}
window.loadFiles = loadFiles;

$("files-up").onclick = () => {
  const parts = state.cwd.split("/").filter(Boolean);
  parts.pop();
  loadFiles(parts.join("/"));
};

$("files-new-file").onclick = async () => {
  const name = prompt("New file name (e.g. notes.txt):");
  if (!name) return;
  const full = state.cwd ? `${state.cwd}/${name}` : name;
  await api(`/api/servers/${state.activeServerId}/file`, { method: "POST", body: JSON.stringify({ path: full, content: "" }) });
  loadFiles(state.cwd);
};

$("files-new-folder").onclick = async () => {
  const name = prompt("New folder name:");
  if (!name) return;
  const full = state.cwd ? `${state.cwd}/${name}` : name;
  await api(`/api/servers/${state.activeServerId}/folder`, { method: "POST", body: JSON.stringify({ path: full }) });
  loadFiles(state.cwd);
};

window.openFileEditor = async (p) => {
  const data = await api(`/api/servers/${state.activeServerId}/file?path=${encodeURIComponent(p)}`);
  $("editor-filename").textContent = p;
  $("editor-textarea").value = data.content;
  $("file-editor-box").classList.remove("hidden");
};
$("editor-close").onclick = () => $("file-editor-box").classList.add("hidden");
$("editor-save").onclick = async () => {
  const p = $("editor-filename").textContent;
  await api(`/api/servers/${state.activeServerId}/file`, { method: "POST", body: JSON.stringify({ path: p, content: $("editor-textarea").value }) });
  showToast("File saved!");
};
window.deleteFile = async (p) => {
  if (!confirm(`Delete ${p}?`)) return;
  await api(`/api/servers/${state.activeServerId}/file?path=${encodeURIComponent(p)}`, { method: "DELETE" });
  loadFiles(state.cwd);
};

// STARTUP & SETTINGS
function fillStartup() {
  const s = getActiveServer();
  if (!s) return;
  $("st-jar").value = s.jarFile || "server.jar";
  $("st-ram").value = s.ramMb || 4096;
  $("st-cpu").value = s.cpuCores || 4;
  $("st-port").value = s.port || 25565;
  $("st-flags").value = s.javaFlags || "-XX:+UseG1GC";
}
$("startup-form").onsubmit = async (e) => {
  e.preventDefault();
  await api(`/api/servers/${state.activeServerId}/startup`, {
    method: "POST",
    body: JSON.stringify({
      jarFile: $("st-jar").value, ramMb: Number($("st-ram").value),
      cpuCores: Number($("st-cpu").value), port: Number($("st-port").value), javaFlags: $("st-flags").value
    })
  });
  showToast("Startup updated!");
  refreshServers();
};

function fillSettings() {
  const s = getActiveServer();
  if (s) $("set-name").value = s.name;
}
$("settings-form").onsubmit = async (e) => {
  e.preventDefault();
  await api(`/api/servers/${state.activeServerId}/startup`, { method: "POST", body: JSON.stringify({ name: $("set-name").value }) });
  showToast("Server renamed!");
  refreshServers();
};
$("delete-server-btn").onclick = async () => {
  if (!confirm("Delete this server permanently?")) return;
  await api(`/api/servers/${state.activeServerId}`, { method: "DELETE" });
  showToast("Server deleted!");
  showDashboard();
};

// PLAYERS
function renderPlayers() {
  const s = getActiveServer();
  const list = $("players-list");
  if (!s?.players?.length) { list.innerHTML = `<div class="muted sm">No players online right now.</div>`; return; }
  list.innerHTML = s.players.map((p) => `<div class="list-row"><strong>${esc(p)}</strong><span class="status-pill online">ONLINE</span></div>`).join("");
}
$("player-action-form").onsubmit = async (e) => {
  e.preventDefault();
  const cmd = `${$("pl-action").value} ${$("pl-name").value.trim()}`;
  try {
    await api(`/api/servers/${state.activeServerId}/command`, { method: "POST", body: JSON.stringify({ command: cmd }) });
    showToast(`Executed: ${cmd}`);
    $("pl-name").value = "";
  } catch (err) { showToast(err.message); }
};

// PLUGIN INSTALLER & AUTO PLUGIN INSTALLER
async function searchPlugins(q) {
  $("plugin-results").innerHTML = `<div class="muted sm">Loading plugins...</div>`;
  try {
    const data = await api(`/api/plugins/search?q=${encodeURIComponent(q)}`);
    $("plugin-results").innerHTML = (data.plugins || []).map((p) => `
      <div class="plugin-card">
        <div>
          <strong>${esc(p.title)}</strong>
          <p class="muted sm">${esc((p.description || "").slice(0, 90))}</p>
        </div>
        <button class="btn-white sm" onclick="installPlugin('${esc(p.slug)}')">Install Plugin</button>
      </div>
    `).join("");
  } catch (err) { $("plugin-results").innerHTML = `<div class="muted sm">${esc(err.message)}</div>`; }
}
$("plugin-search-form").onsubmit = (e) => { e.preventDefault(); searchPlugins($("plugin-query").value); };

window.installPlugin = async (slug) => {
  showToast(`Installing ${slug}...`);
  try {
    const res = await api(`/api/servers/${state.activeServerId}/plugins/install`, { method: "POST", body: JSON.stringify({ slug }) });
    showToast(`Installed ${res.filename}! Restart server to apply.`);
    loadInstalledPlugins();
  } catch (err) { showToast(err.message); }
};

async function loadInstalledPlugins() {
  const data = await api(`/api/servers/${state.activeServerId}/plugins`);
  $("installed-plugins").innerHTML = (data.installed || []).length
    ? data.installed.map((f) => `<div class="list-row"><span>🧩 ${esc(f.name)}</span><button class="btn-danger sm" onclick="deleteFile('plugins/${esc(f.name)}').then(loadInstalledPlugins)">Remove</button></div>`).join("")
    : `<div class="muted sm">No plugins installed yet.</div>`;
}

document.querySelectorAll("[data-pack]").forEach((btn) => {
  btn.onclick = async () => {
    showToast("Auto-installing plugin pack...");
    try {
      const res = await api(`/api/servers/${state.activeServerId}/plugins/auto-pack`, { method: "POST", body: JSON.stringify({ pack: btn.dataset.pack }) });
      showToast(`${res.pack}: ${res.installed.length} plugins installed!`);
    } catch (err) { showToast(err.message); }
  };
});

// PROPERTIES
async function loadProperties() {
  const data = await api(`/api/servers/${state.activeServerId}/properties`);
  const entries = Object.entries(data.properties || {});
  $("props-editor").innerHTML = entries.length
    ? entries.map(([k, v]) => `<div class="field"><label>${esc(k)}</label><input data-prop="${esc(k)}" value="${esc(v)}" /></div>`).join("")
    : `<div class="muted sm">Start server once to generate server.properties.</div>`;
}
$("save-props-btn").onclick = async () => {
  const properties = {};
  document.querySelectorAll("[data-prop]").forEach((i) => (properties[i.dataset.prop] = i.value));
  await api(`/api/servers/${state.activeServerId}/properties`, { method: "POST", body: JSON.stringify({ properties }) });
  showToast("server.properties saved!");
};

// BACKUPS, SUBUSERS, ACTIVITY, EGG, NETWORK
async function loadBackups() {
  const data = await api(`/api/servers/${state.activeServerId}/backups`);
  $("backups-list").innerHTML = data.backups.length
    ? data.backups.map((b) => `<div class="list-row"><span>${esc(b.name)} (${(b.size/1048576).toFixed(2)} MB)</span><button class="btn-danger sm" onclick="delBackup('${esc(b.name)}')">Delete</button></div>`).join("")
    : `<div class="muted sm">No backups created yet.</div>`;
}
$("create-backup-btn").onclick = async () => {
  showToast("Creating backup...");
  await api(`/api/servers/${state.activeServerId}/backups`, { method: "POST" });
  showToast("Backup created!");
  loadBackups();
};
window.delBackup = async (name) => {
  await api(`/api/servers/${state.activeServerId}/backups/${encodeURIComponent(name)}`, { method: "DELETE" });
  loadBackups();
};

function renderSubusers() {
  const s = getActiveServer();
  $("subusers-list").innerHTML = (s?.subusers || []).length
    ? s.subusers.map((e) => `<div class="list-row"><span>${esc(e)}</span><button class="btn-danger sm" onclick="remSubuser('${esc(e)}')">Remove</button></div>`).join("")
    : `<div class="muted sm">No subusers added.</div>`;
}
$("subuser-form").onsubmit = async (e) => {
  e.preventDefault();
  await api(`/api/servers/${state.activeServerId}/subusers`, { method: "POST", body: JSON.stringify({ email: $("subuser-email").value }) });
  $("subuser-email").value = "";
  await refreshServers();
  renderSubusers();
};
window.remSubuser = async (email) => {
  await api(`/api/servers/${state.activeServerId}/subusers/${encodeURIComponent(email)}`, { method: "DELETE" });
  await refreshServers();
  renderSubusers();
};

function renderActivity() {
  const s = getActiveServer();
  $("activity-list").innerHTML = (s?.activity || []).map((a) => `
    <div class="list-row"><span>${esc(a.action)} <span class="muted sm">by ${esc(a.actor)}</span></span><span class="muted sm">${new Date(a.time).toLocaleString()}</span></div>
  `).join("") || `<div class="muted sm">No activity yet.</div>`;
}

$("egg-form").onsubmit = async (e) => {
  e.preventDefault();
  showToast("Downloading new server JAR...");
  try {
    await api(`/api/servers/${state.activeServerId}/switch-egg`, {
      method: "POST",
      body: JSON.stringify({ software: $("egg-software").value, version: $("egg-version").value })
    });
    showToast("Egg updated & JAR ready!");
  } catch (err) { showToast(err.message); }
};

function renderNetwork() {
  const s = getActiveServer();
  if (!s) return;
  $("network-info").innerHTML = `
    <div class="list-row"><span>Primary IP</span><strong>${esc(s.ip)}</strong></div>
    <div class="list-row"><span>Minecraft Port</span><strong>${esc(s.port)}</strong></div>
    <div class="list-row"><span>Runtime Mode</span><strong>${esc((state.system?.runtimeMode || "").toUpperCase())}</strong></div>
  `;
}

// OWNER MODALS
function openCreateModal() {
  $("cs-owner").value = state.user?.email || "";
  $("create-modal").classList.remove("hidden");
}

$("create-server-form").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/servers", {
      method: "POST",
      body: JSON.stringify({
        name: $("cs-name").value.trim(),
        ownerEmail: $("cs-owner").value.trim(),
        software: $("cs-sw").value,
        version: $("cs-ver").value.trim(),
        ramMb: Number($("cs-ram").value),
        diskGb: Number($("cs-disk").value),
        cpuCores: Number($("cs-cpu").value),
        port: Number($("cs-port").value)
      })
    });
    $("create-modal").classList.add("hidden");
    $("cs-name").value = "";
    showToast(`Created ${res.server.name}!`);
    refreshServers();
  } catch (err) { showToast(err.message); }
};

async function openUsersModal() {
  $("users-modal").classList.remove("hidden");
  const data = await api("/api/admin/users");
  $("admin-users-list").innerHTML = data.users.map((u) => `
    <div class="list-row">
      <div><strong>${esc(u.name)}</strong><div class="muted sm">${esc(u.email)}</div></div>
      <div class="inline-actions">
        <span class="role-pill ${u.role === "owner" ? "owner" : ""}">${u.role.toUpperCase()}</span>
        <button class="btn-dark sm" onclick="toggleRole('${u.id}','${u.role === "owner" ? "user" : "owner"}')">
          ${u.role === "owner" ? "Make User" : "Make Owner"}
        </button>
      </div>
    </div>
  `).join("");
}

window.toggleRole = async (userId, role) => {
  try {
    await api("/api/admin/users/role", { method: "POST", body: JSON.stringify({ userId, role }) });
    showToast("Permission updated!");
    openUsersModal();
  } catch (err) { showToast(err.message); }
};

bootApp();
