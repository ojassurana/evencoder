#!/usr/bin/env bash
# EvenCoder installer: lets your Even G2 glasses drive this computer's terminals.
#
#   curl -fsSL https://<your-evencoder-server>/install | bash
#
# The server fills in its own address below when it serves this file.
#
# Installs into ~/.evencoder (no sudo needed except, on Linux, to install tmux if missing),
# prints a pairing code to enter in the EvenCoder phone app, and runs the agent as a
# background service that starts at login and reconnects by itself.
set -euo pipefail

SERVER="${EVENCODER_SERVER:-__EVENCODER_SERVER__}"
case "$SERVER" in http://*|https://*) ;; *) echo "Set EVENCODER_SERVER=https://<your-evencoder-server> and run this again." >&2; exit 1 ;; esac
SERVER="${SERVER%/}"
DIR="${EVENCODER_HOME:-$HOME/.evencoder}"
NODE_MIN=20
NODE_VER="v22.12.0"
OS="$(uname -s)"
ARCH="$(uname -m)"

say() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

mkdir -p "$DIR/bin"
export PATH="$DIR/bin:$DIR/node/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# ---- dependencies --------------------------------------------------------------

as_root() { if [ "$(id -u)" = 0 ]; then "$@"; elif have sudo; then sudo "$@"; else return 1; fi; }
pkg_install() { # best effort with whatever package manager exists
  if [ "$OS" = Darwin ]; then
    have brew || return 1
    brew install "$@" >/dev/null
  elif have apt-get; then as_root apt-get update -qq && as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@"
  elif have dnf; then as_root dnf install -y -q "$@"
  elif have yum; then as_root yum install -y -q "$@"
  elif have apk; then as_root apk add --no-cache "$@"
  elif have pacman; then as_root pacman -Sy --noconfirm "$@"
  elif have zypper; then as_root zypper -n install "$@"
  else return 1; fi
}

for t in curl tar; do have "$t" || pkg_install "$t" || die "please install $t and run this again"; done

if ! have tmux; then
  say "Installing tmux"
  pkg_install tmux || die "please install tmux (macOS: install Homebrew from https://brew.sh, then 'brew install tmux') and run this again"
fi

node_ok() { have node && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge "$NODE_MIN" ]; }
if ! node_ok; then
  say "Installing Node.js $NODE_VER into $DIR/node"
  case "$OS-$ARCH" in
    Darwin-arm64) P=darwin-arm64 ;; Darwin-x86_64) P=darwin-x64 ;;
    Linux-x86_64) P=linux-x64 ;; Linux-aarch64|Linux-arm64) P=linux-arm64 ;; Linux-armv7l) P=linux-armv7l ;;
    *) die "no Node.js build for $OS $ARCH; install Node $NODE_MIN+ yourself and run this again" ;;
  esac
  rm -rf "$DIR/node" "$DIR/node.tmp" && mkdir -p "$DIR/node.tmp"
  curl -fsSL "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-$P.tar.gz" | tar -xz -C "$DIR/node.tmp" --strip-components 1
  mv "$DIR/node.tmp" "$DIR/node"
fi
NODE="$(command -v node)"
node_ok || die "Node.js $NODE_MIN+ is needed"
echo "$NODE" > "$DIR/node-path"

# cloudflared is optional: it lets the phone open dev servers running on this computer.
if ! have cloudflared; then
  if [ "$OS" = Darwin ] && have brew; then brew install cloudflared >/dev/null 2>&1 || true
  elif [ "$OS" = Linux ]; then
    case "$ARCH" in x86_64) CF=amd64 ;; aarch64|arm64) CF=arm64 ;; *) CF="" ;; esac
    [ -n "$CF" ] && curl -fsSL -o "$DIR/bin/cloudflared" "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$CF" && chmod +x "$DIR/bin/cloudflared" || true
  fi
fi

# ---- the agent -----------------------------------------------------------------

say "Downloading the EvenCoder agent"
rm -rf "$DIR/app.new" && mkdir -p "$DIR/app.new"
curl -fsSL "$SERVER/agent.tgz" | tar -xz -C "$DIR/app.new"
rm -rf "$DIR/app.old"; [ -d "$DIR/app" ] && mv "$DIR/app" "$DIR/app.old"
mv "$DIR/app.new" "$DIR/app" && rm -rf "$DIR/app.old"
chmod +x "$DIR/app/bin/open" "$DIR/app/evencoder"
ln -sf "$DIR/app/evencoder" "$DIR/bin/evencoder"

# Put `evencoder` on PATH.
mkdir -p "$HOME/.local/bin"
ln -sf "$DIR/app/evencoder" "$HOME/.local/bin/evencoder"
for rc in "$HOME/.zshrc" "$HOME/.bashrc"; do
  [ -f "$rc" ] || continue
  grep -q '.local/bin' "$rc" 2>/dev/null || printf '\n# EvenCoder\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$rc"
done

# ---- background service --------------------------------------------------------

SVC_PATH="$DIR/bin:$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.local/bin"
if [ "$OS" = Darwin ]; then
  PLIST="$HOME/Library/LaunchAgents/com.ojassurana.evencoder.plist"
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.ojassurana.evencoder</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$DIR/app/agent.mjs</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$SVC_PATH</string>
    <key>HOME</key><string>$HOME</string>
    <key>LANG</key><string>en_US.UTF-8</string>
    <key>EVENCODER_HOME</key><string>$DIR</string>
  </dict>
  <key>WorkingDirectory</key><string>$HOME</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DIR/agent.log</string>
  <key>StandardErrorPath</key><string>$DIR/agent.log</string>
</dict></plist>
PLIST
elif systemctl --user show-environment >/dev/null 2>&1; then
  UNIT="$HOME/.config/systemd/user/evencoder.service"
  mkdir -p "$(dirname "$UNIT")"
  cat > "$UNIT" <<UNIT
[Unit]
Description=EvenCoder agent (Even G2 glasses terminal control)
After=network-online.target

[Service]
ExecStart=$NODE $DIR/app/agent.mjs run
Environment=PATH=$SVC_PATH
Environment=EVENCODER_HOME=$DIR
Environment=LANG=C.UTF-8
WorkingDirectory=$HOME
Restart=always
RestartSec=5
StandardOutput=append:$DIR/agent.log
StandardError=append:$DIR/agent.log

[Install]
WantedBy=default.target
UNIT
  # Keep running after logout / start at boot on servers (may need sudo; fine if it fails).
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || as_root loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || warn "could not enable start-at-boot (loginctl enable-linger); the agent runs while you are logged in"
else
  warn "no launchd/systemd user session: the agent runs in the background now, but will not restart after a reboot"
fi

# ---- pair and start --------------------------------------------------------------

if [ -f "$DIR/config.json" ] && grep -q '"token"' "$DIR/config.json"; then
  say "Already paired; restarting the agent with the new version"
  "$DIR/app/evencoder" restart
else
  "$NODE" "$DIR/app/agent.mjs" pair --server "$SERVER"
  "$DIR/app/evencoder" start
fi

say "Done. This computer now shows up in EvenCoder on your glasses."
echo "    evencoder status | logs | restart | attach | uninstall"
