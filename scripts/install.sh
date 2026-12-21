#!/usr/bin/env bash
# Install, update or remove pi-warmer on a Linux machine that uses systemd.
#
#   curl -fsSL https://raw.githubusercontent.com/jpuren/pi-warmer/main/scripts/install.sh | sudo bash
#   sudo /opt/pi-warmer/scripts/install.sh update
#   sudo /opt/pi-warmer/scripts/install.sh uninstall [--purge]
#
# "self-update" is run by the pi-warmer-update service when someone clicks
# Update in the web interface; it is not meant to be run by hand.
#
# What install does:
#   1. Installs git, curl and tar with the system package manager (if missing).
#   2. Uses the Node.js 22.13+ already on the machine, or downloads the official
#      Node.js 22 build from nodejs.org into /opt/nodejs and checks its checksum.
#   3. Clones pi-warmer into /opt/pi-warmer (owned by root, read-only for the service).
#   4. Creates an unprivileged "piwarmer" user and the data directory /var/lib/pi-warmer.
#   5. Writes /etc/pi-warmer.env (kept on later runs) and a hardened systemd unit,
#      then enables the service so it starts at boot.
#   6. Installs the updater: pi-warmer-update.path watches for the request file the
#      web interface writes, and starts pi-warmer-update.service (root) to update.
#
# Settings (environment variables):
#   PIWARMER_REPO  git URL to install from   (default: the existing checkout's origin,
#                                             else https://github.com/jpuren/pi-warmer.git)
#   PIWARMER_REF   branch or tag to install  (default: the existing checkout's branch, else main)
#   PIWARMER_DIR   install directory         (default: /opt/pi-warmer)
#   PORT           port for a new install    (default: 8420)

set -euo pipefail

APP_DIR="${PIWARMER_DIR:-/opt/pi-warmer}"
# An update keeps the branch and repository of the existing checkout unless told otherwise.
REPO="${PIWARMER_REPO:-$(git -C "$APP_DIR" remote get-url origin 2>/dev/null || echo https://github.com/jpuren/pi-warmer.git)}"
REF="${PIWARMER_REF:-$(git -C "$APP_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || echo main)}"
DATA_DIR="/var/lib/pi-warmer"
ENV_FILE="/etc/pi-warmer.env"
UNIT_FILE="/etc/systemd/system/pi-warmer.service"
UPDATE_UNIT="/etc/systemd/system/pi-warmer-update.service"
UPDATE_PATH_UNIT="/etc/systemd/system/pi-warmer-update.path"
UPDATER_DIR="/var/lib/pi-warmer-updater"     # root-owned; the service can read it, not write it
REQUEST_FILE="$DATA_DIR/update-request"      # written by the web interface to ask for an update
SERVICE_USER="piwarmer"
NODE_MAJOR=22
NODE_MIN="22.13.0"
NODE_ROOT="/opt/nodejs"
TMP_DIR=""
SELF_COPY=""
trap '[ -n "$TMP_DIR" ] && rm -rf "$TMP_DIR"; [ -n "$SELF_COPY" ] && rm -f "$SELF_COPY"; true' EXIT

log()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# True when version $1 is greater than or equal to version $2.
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }

# Node.js architecture name for this machine.
node_arch() {
  case "$(uname -m)" in
    x86_64|amd64)  echo x64 ;;
    aarch64|arm64) echo arm64 ;;
    armv7l)        echo armv7l ;;
    *) die "Unsupported CPU ($(uname -m)). Node.js $NODE_MAJOR needs x86_64, arm64 or armv7l (a Pi Zero or Pi 1 is too old)." ;;
  esac
}

need_root() {
  if [ "$(id -u)" -ne 0 ]; then
    die "Run this as root, for example: curl -fsSL <url> | sudo bash"
  fi
}

check_system() {
  [ "$(uname -s)" = "Linux" ] || die "This script supports Linux only."
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] \
    || die "systemd is required (pi-warmer runs as a systemd service)."
  # Node.js needs glibc; Alpine (musl) is not supported by the official builds.
  if ls /lib/ld-musl-* >/dev/null 2>&1; then
    die "Alpine/musl is not supported. Use Debian, Ubuntu, Raspberry Pi OS, Fedora or similar."
  fi
}

install_packages() {
  local missing=()
  for c in git curl tar xz; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
  [ -f /etc/ssl/certs/ca-certificates.crt ] || [ -d /etc/pki/tls/certs ] || missing+=(ca-certificates)
  [ ${#missing[@]} -eq 0 ] && return
  log "Installing packages: git curl tar xz ca-certificates"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl ca-certificates tar xz-utils
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q git curl ca-certificates tar xz
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q git curl ca-certificates tar xz
  elif command -v zypper >/dev/null 2>&1; then
    zypper --non-interactive install git curl ca-certificates tar xz
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm --needed git curl ca-certificates tar xz
  else
    die "No supported package manager found. Install git, curl, tar and xz, then run this again."
  fi
}

# Sets NODE_BIN to a Node.js >= 22.13 that the service user can run.
ensure_node() {
  local found real ver
  found="$(command -v node 2>/dev/null || true)"
  if [ -n "$found" ]; then
    real="$(readlink -f "$found")"
    ver="$("$real" -p 'process.versions.node' 2>/dev/null || echo 0)"
    case "$real" in
      /home/*|/root/*) ;; # per-user installs (nvm and similar) can't be used by the service
      *) if version_ge "$ver" "$NODE_MIN"; then
           NODE_BIN="$real"; log "Using Node.js $ver at $NODE_BIN"; return
         fi ;;
    esac
  fi
  install_node
}

install_node() {
  local arch base file ver tmp
  arch="$(node_arch)"
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  tmp="$(mktemp -d)"
  TMP_DIR="$tmp"
  log "Looking up the latest Node.js ${NODE_MAJOR} for linux-${arch}"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || die "Could not reach nodejs.org."
  file="$(node_tarball_name "$tmp/SHASUMS256.txt" "$arch")"
  [ -n "$file" ] || die "No Node.js ${NODE_MAJOR} build found for linux-${arch}."
  ver="${file#node-}"; ver="${ver%%-linux-*}"
  if [ -x "$NODE_ROOT/$ver/bin/node" ]; then
    log "Node.js $ver is already in $NODE_ROOT"
  else
    log "Downloading $file"
    curl -fSL --progress-bar "$base/$file" -o "$tmp/$file" || die "Download failed."
    log "Checking the SHA-256 checksum"
    (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet -) \
      || die "Checksum mismatch for $file. Nothing was installed."
    rm -rf "${NODE_ROOT:?}/$ver"
    mkdir -p "$NODE_ROOT/$ver"
    tar -xJf "$tmp/$file" -C "$NODE_ROOT/$ver" --strip-components=1
  fi
  ln -sfn "$NODE_ROOT/$ver" "$NODE_ROOT/current"
  NODE_BIN="$NODE_ROOT/current/bin/node"
  log "Using Node.js $ver at $NODE_BIN"
}

# Prints the tarball file name for an architecture from a SHASUMS256.txt file.
node_tarball_name() {
  awk -v a="linux-$2.tar.xz" '$2 ~ "^node-v[0-9.]+-" a "$" { print $2; exit }' "$1"
}

fetch_code() {
  if [ -d "$APP_DIR/.git" ]; then
    log "Updating $APP_DIR to $REF"
    git -C "$APP_DIR" remote set-url origin "$REPO"
    git -C "$APP_DIR" fetch --quiet --depth 1 origin "$REF"
    git -C "$APP_DIR" reset --quiet --hard FETCH_HEAD
  else
    [ ! -e "$APP_DIR" ] || [ -z "$(ls -A "$APP_DIR" 2>/dev/null)" ] \
      || die "$APP_DIR exists and is not a pi-warmer checkout. Move it away or set PIWARMER_DIR."
    log "Cloning $REPO ($REF) into $APP_DIR"
    git clone --quiet --depth 1 --branch "$REF" "$REPO" "$APP_DIR"
  fi
  chown -R root:root "$APP_DIR"
  chmod +x "$APP_DIR/scripts/install.sh" 2>/dev/null || true
}

create_user() {
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    log "Creating the $SERVICE_USER user"
    useradd --system --user-group --home-dir "$DATA_DIR" --no-create-home \
      --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
  # Data left by an earlier install must belong to the service user.
  [ -d "$DATA_DIR" ] && chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
  return 0
}

write_env() {
  if [ -f "$ENV_FILE" ]; then
    log "Keeping the existing $ENV_FILE"
    return
  fi
  log "Writing $ENV_FILE"
  cat > "$ENV_FILE" <<EOF
# pi-warmer settings. Restart after editing: sudo systemctl restart pi-warmer
PORT=${PORT:-8420}
# Listen on all interfaces. Use 127.0.0.1 if a reverse proxy sits in front.
HOST=0.0.0.0
# Set to 1 when you serve pi-warmer over HTTPS (for example behind a reverse proxy).
PIWARMER_SECURE_COOKIES=0
# PIWARMER_SESSION_HOURS=168
# Optional: use your own key for encrypting stored Pi-hole passwords instead of data/secret.key.
# PIWARMER_SECRET=
EOF
  chmod 0640 "$ENV_FILE"
  chown root:"$SERVICE_USER" "$ENV_FILE"
}

write_unit() {
  log "Writing $UNIT_FILE"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=pi-warmer (Pi-hole cluster manager)
Documentation=https://github.com/jpuren/pi-warmer
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
Environment=PIWARMER_DATA=$DATA_DIR
Environment=PIWARMER_UPDATER=systemd
Environment=PIWARMER_UPDATER_STATE=$UPDATER_DIR
ExecStart=$NODE_BIN --disable-warning=ExperimentalWarning server.js
Restart=on-failure
RestartSec=5

# pi-warmer may only write to its data directory.
StateDirectory=pi-warmer
StateDirectoryMode=0700
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$UNIT_FILE"
}

# The web interface can't update pi-warmer itself (it can't write $APP_DIR), so it
# writes $REQUEST_FILE and this root path unit runs the update for it. The request
# file's contents are ignored: the update always comes from the checkout's own
# origin and branch.
write_updater_units() {
  log "Writing $UPDATE_PATH_UNIT and $UPDATE_UNIT"
  cat > "$UPDATE_PATH_UNIT" <<EOF
[Unit]
Description=Watch for pi-warmer update requests from the web interface

[Path]
PathExists=$REQUEST_FILE
Unit=pi-warmer-update.service

[Install]
WantedBy=multi-user.target
EOF
  cat > "$UPDATE_UNIT" <<EOF
[Unit]
Description=Update pi-warmer from its git repository
Documentation=https://github.com/jpuren/pi-warmer
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=PIWARMER_DIR=$APP_DIR
ExecStart=/bin/bash $APP_DIR/scripts/install.sh self-update
StateDirectory=pi-warmer-updater
StateDirectoryMode=0755
TimeoutStartSec=15min
EOF
  chmod 0644 "$UPDATE_PATH_UNIT" "$UPDATE_UNIT"
  mkdir -p "$UPDATER_DIR"
  chmod 0755 "$UPDATER_DIR"
}

start_service() {
  systemctl daemon-reload
  systemctl enable pi-warmer >/dev/null 2>&1
  systemctl enable --now pi-warmer-update.path >/dev/null 2>&1
  systemctl restart pi-warmer
  if wait_healthy; then
    local port ip
    port="$(service_port)"
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    echo
    log "pi-warmer is running and will start at boot."
    echo "    Open http://${ip:-localhost}:${port} and create the administrator account."
    echo "    Logs:    journalctl -u pi-warmer -f"
    echo "    Update:  from Settings in the web interface, or sudo $APP_DIR/scripts/install.sh update"
    return
  fi
  journalctl -u pi-warmer -n 20 --no-pager >&2 || true
  die "pi-warmer did not start. See the log above (journalctl -u pi-warmer)."
}

service_port() {
  local port
  port="$(sed -n 's/^PORT=\([0-9]*\).*/\1/p' "$ENV_FILE" 2>/dev/null | tail -n1)"
  echo "${port:-8420}"
}

# True once pi-warmer answers HTTP, and still answers a few seconds later
# (a version that crashes right after start-up counts as not healthy).
wait_healthy() {
  local url i
  url="http://127.0.0.1:$(service_port)/api/auth/status"
  for i in $(seq 1 30); do
    if curl -fs -o /dev/null "$url"; then
      sleep 5
      curl -fs -o /dev/null "$url" && return 0
    fi
    sleep 1
  done
  return 1
}

# Puts commit $1 back after a failed update and restores the database snapshot the
# web interface took when it asked for the update. Only a snapshot from the last
# few minutes is used, so an old one can never replace newer data.
rollback() {
  local old="$1" backup
  log "Rolling back to $old"
  systemctl stop pi-warmer || true
  git -C "$APP_DIR" cat-file -e "$old^{commit}" 2>/dev/null \
    || git -C "$APP_DIR" fetch --quiet --depth 1 origin "$old" \
    || return 1
  git -C "$APP_DIR" reset --quiet --hard "$old" || return 1
  backup="$(ls -t "$DATA_DIR"/update-backups/pi-warmer_*.db 2>/dev/null | head -n1 || true)"
  if [ -n "$backup" ] && [ "$(stat -c %Y "$backup")" -ge $(( ${STARTED_AT%000} - 600 )) ]; then
    log "Restoring the database from $backup"
    # The data directory belongs to the service user, so copy as that user:
    # root writing there could be redirected by a planted symlink.
    if command -v runuser >/dev/null 2>&1; then
      rm -f -- "$DATA_DIR/pi-warmer.db-wal" "$DATA_DIR/pi-warmer.db-shm"
      runuser -u "$SERVICE_USER" -- cp -f -- "$backup" "$DATA_DIR/pi-warmer.db" \
        || warn "Could not restore the database; starting with the current one."
    else
      warn "runuser is missing, so the database was not restored."
    fi
  else
    warn "No database snapshot from this update was found; starting with the current database."
  fi
  systemctl start pi-warmer
  wait_healthy
}

do_install() {
  need_root
  check_system
  install_packages
  ensure_node
  if [ "${PIWARMER_FETCHED:-}" != "1" ]; then
    fetch_code
    # Finish with the script just fetched, so its unit files and steps apply now
    # rather than on the next update.
    if [ -f "$APP_DIR/scripts/install.sh" ]; then
      [ -n "$TMP_DIR" ] && rm -rf "$TMP_DIR" # exec skips the EXIT trap
      PIWARMER_FETCHED=1 PIWARMER_REF="$REF" PIWARMER_REPO="$REPO" PIWARMER_DIR="$APP_DIR" \
        exec /bin/bash "$APP_DIR/scripts/install.sh" update
    fi
  fi
  create_user
  write_env
  write_unit
  write_updater_units
  start_service
}

# Writes $UPDATER_DIR/status.json for the web interface. Messages are fixed text
# from this script, so they need no JSON escaping.
STARTED_AT=0
write_status() { # state from to message
  local f="$UPDATER_DIR/status.json" finished=null
  [ "$1" = running ] || finished="$(date +%s)000"
  printf '{"state":"%s","from":"%s","to":"%s","started_at":%s,"finished_at":%s,"message":"%s"}\n' \
    "$1" "$2" "$3" "$STARTED_AT" "$finished" "$4" > "$f.tmp"
  chmod 0644 "$f.tmp"
  mv -f "$f.tmp" "$f"
}

# Run by pi-warmer-update.service when the web interface asks for an update.
do_self_update() {
  need_root
  # Fetching replaces this file while bash is still reading it, so run from a copy.
  if [ "${PIWARMER_SELF_COPY:-}" != "1" ]; then
    local copy
    copy="$(mktemp)"
    cp "$0" "$copy"
    PIWARMER_SELF_COPY=1 exec /bin/bash "$copy" self-update
  fi
  SELF_COPY="$0"
  # Remove the request first: the path unit starts us again if it is still there.
  rm -f -- "$REQUEST_FILE"
  mkdir -p "$UPDATER_DIR"
  chmod 0755 "$UPDATER_DIR"
  exec > >(tee "$UPDATER_DIR/last.log") 2>&1
  STARTED_AT="$(date +%s)000"
  local old new
  old="$(git -C "$APP_DIR" rev-parse HEAD)"
  write_status running "$old" "" "Updating"
  log "Updating pi-warmer from $old ($REPO $REF)"
  # A separate process, so that set -e applies and a failure can be reported.
  if PIWARMER_REF="$REF" PIWARMER_REPO="$REPO" /bin/bash "$0" update; then
    new="$(git -C "$APP_DIR" rev-parse HEAD)"
    if [ "$new" = "$old" ]; then
      write_status ok "$old" "$new" "Already up to date"
    else
      write_status ok "$old" "$new" "Updated"
    fi
  else
    new="$(git -C "$APP_DIR" rev-parse HEAD 2>/dev/null || echo)"
    local logs="See $UPDATER_DIR/last.log or journalctl -u pi-warmer-update"
    if [ -z "$new" ] || [ "$new" = "$old" ]; then
      # Failed before the new code was in place; the running version is untouched.
      systemctl is-active --quiet pi-warmer || systemctl start pi-warmer || true
      write_status failed "$old" "$new" "The update could not be downloaded or installed. $logs"
    elif rollback "$old"; then
      write_status rolled-back "$old" "$new" "Version ${new:0:7} did not start, so pi-warmer went back to ${old:0:7}. $logs"
    else
      write_status failed "$old" "$new" "Version ${new:0:7} did not start and going back to ${old:0:7} failed too. $logs"
    fi
    exit 1
  fi
}

do_uninstall() {
  need_root
  log "Stopping and removing the pi-warmer service"
  systemctl disable --now pi-warmer-update.path >/dev/null 2>&1 || true
  systemctl disable --now pi-warmer >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE" "$UPDATE_UNIT" "$UPDATE_PATH_UNIT"
  rm -rf "$UPDATER_DIR"
  systemctl daemon-reload
  rm -rf "$APP_DIR"
  if [ "${1:-}" = "--purge" ]; then
    log "Deleting data, settings and the $SERVICE_USER user"
    rm -rf "$DATA_DIR" "$ENV_FILE"
    userdel "$SERVICE_USER" 2>/dev/null || true
  else
    log "Kept $DATA_DIR (database, backups, secret.key) and $ENV_FILE. Add --purge to delete them."
  fi
  [ -d "$NODE_ROOT" ] && warn "Node.js in $NODE_ROOT was left in place. Remove it with: sudo rm -rf $NODE_ROOT"
  return 0
}

main() {
  case "${1:-install}" in
    install|update) do_install ;;
    self-update)    do_self_update ;;
    uninstall)      shift; do_uninstall "${1:-}" ;;
    *) die "Unknown command '$1'. Use: install, update or uninstall [--purge]." ;;
  esac
}

# Lets tests source the helper functions without running anything.
if [ "${PIWARMER_INSTALL_LIB:-}" != "1" ]; then
  main "$@"
fi
