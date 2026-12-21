#!/usr/bin/env bash
set -euo pipefail

REPO_BASE="${1:-https://raw.githubusercontent.com/sak426/Void-Hosting-Panel/main}"
INSTALL_DIR="/opt/void-hosting"
CONFIG_FILE="${INSTALL_DIR}/config.env"
SERVICE_NAME="void-hosting.service"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}"
PANEL_PORT="${2:-3000}"

CYAN='\033[1;36m'
WHITE='\033[1;37m'
GREEN='\033[1;32m'
RED='\033[1;31m'
YELLOW='\033[1;33m'
BOLD='\033[1m'
NC='\033[0m'

if [ "$(id -u)" -ne 0 ]; then
  echo -e "${RED}[ERROR] Please run this installer with sudo (root).${NC}"
  exit 1
fi

read_tty() {
  local prompt="$1"
  local var_name="$2"
  local val=""
  if [ -r /dev/tty ]; then
    read -r -p "$prompt" val < /dev/tty || true
  else
    read -r -p "$prompt" val || true
  fi
  printf -v "$var_name" '%s' "$val"
}

read_secret_tty() {
  local prompt="$1"
  local var_name="$2"
  local val=""
  if [ -r /dev/tty ]; then
    read -r -s -p "$prompt" val < /dev/tty || true
    echo "" > /dev/tty
  else
    read -r -s -p "$prompt" val || true
    echo ""
  fi
  printf -v "$var_name" '%s' "$val"
}

show_banner() {
  clear 2>/dev/null || true
  echo -e "${WHITE}"
  cat << 'EOF'
              ██╗   ██╗
              ██║   ██║ ██████╗
              ╚██╗ ██╔╝ ╚═════╝
               ╚████╔╝
                ╚═══╝
EOF
  echo -e "${CYAN}"
  cat << 'EOF'
 ██╗   ██╗ ██████╗ ██╗██████╗     ██╗  ██╗ ██████╗ ███████╗████████╗██╗███╗   ██╗ ██████╗
 ██║   ██║██╔═══██╗██║██╔══██╗    ██║  ██║██╔═══██╗██╔════╝╚══██╔══╝██║████╗  ██║██╔════╝
 ██║   ██║██║   ██║██║██║  ██║    ███████║██║   ██║███████╗   ██║   ██║██╔██╗ ██║██║  ███╗
 ╚██╗ ██╔╝██║   ██║██║██║  ██║    ██╔══██║██║   ██║╚════██║   ██║   ██║██║╚██╗██║██║   ██║
  ╚████╔╝ ╚██████╔╝██║██████╔╝    ██║  ██║╚██████╔╝███████║   ██║   ██║██║ ╚████║╚██████╔╝
   ╚═══╝   ╚═════╝ ╚═╝╚═════╝     ╚═╝  ╚═╝ ╚═════╝ ╚══════╝   ╚═╝   ╚═╝╚═╝  ╚═══╝ ╚═════╝
EOF
  echo -e "${WHITE}"
  echo "============================================================================================"
  echo "                VOID HOSTING — ALL-IN-ONE MINECRAFT PANEL INSTALLER"
  echo "============================================================================================"
  echo -e "${NC}"
  echo -e "  ${GREEN}1)${NC} Install VOID HOSTING Panel"
  echo -e "  ${RED}2)${NC} Uninstall VOID HOSTING Panel"
  echo -e "  ${YELLOW}0)${NC} Exit"
  echo ""
  echo "============================================================================================"
}

do_install() {
  echo ""
  echo -e "${CYAN}========================================================${NC}"
  echo -e "${WHITE}${BOLD}  STEP 1: SERVER RUNTIME MODE${NC}"
  echo -e "${CYAN}========================================================${NC}"
  echo -e "  ${GREEN}1)${NC} Docker Supported     (Isolated Minecraft containers)"
  echo -e "  ${YELLOW}2)${NC} Non-Docker Supported (Direct native Java on VPS)"
  echo ""
  local ENV_CHOICE=""
  while true; do
    read_tty "Select Option [1-2]: " ENV_CHOICE
    case "$ENV_CHOICE" in
      1) RUNTIME_MODE="docker"; break ;;
      2) RUNTIME_MODE="non-docker"; break ;;
      *) echo -e "${RED}Invalid option. Sirf 1 ya 2 enter karein.${NC}" ;;
    esac
  done

  echo ""
  echo -e "${CYAN}========================================================${NC}"
  echo -e "${WHITE}${BOLD}  STEP 2: NETWORKING MODE${NC}"
  echo -e "${CYAN}========================================================${NC}"
  echo -e "  ${GREEN}1)${NC} IPv4     (Standard Public IPv4 VPS)"
  echo -e "  ${YELLOW}2)${NC} Non-IPv4 (IPv6 Only / Cloudflare Tunnel)"
  echo ""
  local NET_CHOICE=""
  while true; do
    read_tty "Select Option [1-2]: " NET_CHOICE
    case "$NET_CHOICE" in
      1) NETWORK_MODE="ipv4"; BIND_HOST="0.0.0.0"; break ;;
      2) NETWORK_MODE="non-ipv4"; BIND_HOST="::"; break ;;
      *) echo -e "${RED}Invalid option. Sirf 1 ya 2 enter karein.${NC}" ;;
    esac
  done

  echo ""
  echo -e "${CYAN}========================================================${NC}"
  echo -e "${WHITE}${BOLD}  STEP 3: OWNER ACCOUNT SETUP (AUTO OWNER PERMISSION)${NC}"
  echo -e "${CYAN}========================================================${NC}"
  local OWNER_EMAIL=""
  while true; do
    read_tty "Owner Gmail: " OWNER_EMAIL
    OWNER_EMAIL="$(printf '%s' "$OWNER_EMAIL" | tr 'A-Z' 'a-z' | tr -d '[:space:]')"
    if [[ "$OWNER_EMAIL" =~ ^[^@]+@[^@]+\.[^@]+$ ]]; then
      break
    fi
    echo -e "${RED}Valid Gmail address enter karein (e.g. name@gmail.com).${NC}"
  done

  local OWNER_PASS=""
  local CONFIRM_PASS=""
  while true; do
    read_secret_tty "Password (min 6 chars): " OWNER_PASS
    if [ "${#OWNER_PASS}" -lt 6 ]; then
      echo -e "${RED}Password kam se kam 6 characters ka hona chahiye.${NC}"
      continue
    fi
    read_secret_tty "Confirm Password: " CONFIRM_PASS
    if [ "$OWNER_PASS" = "$CONFIRM_PASS" ]; then
      echo -e "${GREEN}[✓] Password matched!${NC}"
      break
    fi
    echo -e "${RED}Password aur Confirm Password match nahi hue. Dobara try karein.${NC}"
  done

  echo ""
  echo -e "${CYAN}[*] Installing core packages...${NC}"
  apt-get update -y
  apt-get install -y curl ca-certificates gnupg unzip tar

  if ! command -v node >/dev/null 2>&1; then
    echo -e "${CYAN}[*] Installing Node.js 20...${NC}"
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  fi

  if [ "$RUNTIME_MODE" = "docker" ]; then
    if ! command -v docker >/dev/null 2>&1; then
      echo -e "${CYAN}[*] Installing Docker Engine...${NC}"
      curl -fsSL https://get.docker.com | sh
    fi
    systemctl enable docker >/dev/null 2>&1 || true
    systemctl start docker >/dev/null 2>&1 || true
  else
    if ! command -v java >/dev/null 2>&1; then
      echo -e "${CYAN}[*] Installing Java 21 (OpenJDK) for Non-Docker Minecraft servers...${NC}"
      apt-get install -y openjdk-21-jre-headless || apt-get install -y default-jre-headless
    fi
  fi

  mkdir -p "${INSTALL_DIR}/servers" "${INSTALL_DIR}/backups" "${INSTALL_DIR}/data"

  echo -e "${CYAN}[*] Downloading VOID HOSTING Panel files...${NC}"
  for file in package.json server.js index.html style.css app.js; do
    curl -fsSL "${REPO_BASE}/${file}?v=$(date +%s)" -o "${INSTALL_DIR}/${file}.tmp"
    mv "${INSTALL_DIR}/${file}.tmp" "${INSTALL_DIR}/${file}"
  done

  echo -e "${CYAN}[*] Installing Node.js dependencies...${NC}"
  cd "$INSTALL_DIR"
  npm install --omit=dev

  local PASS_HASH JWT_SECRET PUBLIC_IP
  PASS_HASH="$(VOID_RAW_PASS="$OWNER_PASS" node -e 'const c=require("crypto");const s=c.randomBytes(16).toString("hex");const h=c.scryptSync(process.env.VOID_RAW_PASS,s,64).toString("hex");process.stdout.write(s+":"+h);')"
  JWT_SECRET="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"

  if [ "$NETWORK_MODE" = "ipv4" ]; then
    PUBLIC_IP="$(curl -4 -s --max-time 4 https://api.ipify.org || hostname -I | awk '{print $1}')"
  else
    PUBLIC_IP="$(curl -6 -s --max-time 4 https://api64.ipify.org || echo 'localhost')"
  fi

  cat > "$CONFIG_FILE" <<EOF
BRAND_NAME=Void Hosting
PANEL_PORT=${PANEL_PORT}
BIND_HOST=${BIND_HOST}
RUNTIME_MODE=${RUNTIME_MODE}
NETWORK_MODE=${NETWORK_MODE}
PUBLIC_IP=${PUBLIC_IP}
OWNER_EMAIL=${OWNER_EMAIL}
OWNER_PASS_HASH=${PASS_HASH}
JWT_SECRET=${JWT_SECRET}
DATA_DIR=${INSTALL_DIR}/data
SERVERS_DIR=${INSTALL_DIR}/servers
BACKUPS_DIR=${INSTALL_DIR}/backups
EOF
  chmod 600 "$CONFIG_FILE"

  cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=VOID HOSTING — All-in-One Minecraft Server Panel
After=network.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${CONFIG_FILE}
ExecStart=/usr/bin/env node ${INSTALL_DIR}/server.js
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable "$SERVICE_NAME" >/dev/null
  systemctl restart "$SERVICE_NAME"
  sleep 2

  if ! systemctl is-active --quiet "$SERVICE_NAME"; then
    echo -e "${RED}[ERROR] VOID HOSTING service start nahi hui! Logs:${NC}"
    journalctl -u "$SERVICE_NAME" -n 20 --no-pager || true
    exit 1
  fi

  local ACCESS_URL="http://${PUBLIC_IP}:${PANEL_PORT}"
  if [ "$NETWORK_MODE" = "non-ipv4" ]; then
    ACCESS_URL="http://[${PUBLIC_IP}]:${PANEL_PORT}  (ya Tunnel -> http://localhost:${PANEL_PORT})"
  fi

  echo ""
  echo -e "${GREEN}${BOLD}================================================================${NC}"
  echo -e "${GREEN}${BOLD}  VOID HOSTING PANEL — SUCCESSFULLY INSTALLED!${NC}"
  echo -e "${GREEN}${BOLD}================================================================${NC}"
  echo "  Panel URL      : ${ACCESS_URL}"
  echo "  Runtime Mode   : ${RUNTIME_MODE}"
  echo "  Network Mode   : ${NETWORK_MODE}"
  echo "  Owner Gmail    : ${OWNER_EMAIL} (FULL OWNER PERMISSION)"
  echo "  Service Status : RUNNING (${SERVICE_NAME})"
  echo -e "${GREEN}${BOLD}================================================================${NC}"
  echo ""
}

do_uninstall() {
  echo ""
  echo -e "${YELLOW}[-] Uninstalling VOID HOSTING Panel...${NC}"
  if systemctl list-unit-files | grep -q "^${SERVICE_NAME}"; then
    systemctl stop "$SERVICE_NAME" 2>/dev/null || true
    systemctl disable "$SERVICE_NAME" 2>/dev/null || true
  fi
  rm -f "$SERVICE_FILE"
  systemctl daemon-reload 2>/dev/null || true
  rm -rf "$INSTALL_DIR"
  echo -e "${GREEN}[✓] VOID HOSTING Panel completely uninstalled!${NC}"
}

show_banner
CHOICE=""
read_tty "Select Option [1-2, 0 to Exit]: " CHOICE

case "$CHOICE" in
  1) do_install ;;
  2) do_uninstall ;;
  0) echo "Exited."; exit 0 ;;
  *) echo -e "${RED}[ERROR] Invalid option. Sirf 1, 2 ya 0 enter karein.${NC}"; exit 1 ;;
esac
