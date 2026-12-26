#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_NAME="mybrowser-portal.service"
SYSTEMD_USER_DIR="$HOME/.config/systemd/user"
UID_NUM="$(id -u)"

mkdir -p "$SYSTEMD_USER_DIR"

cat > "$SYSTEMD_USER_DIR/$SERVICE_NAME" <<EOF
[Unit]
Description=Chrome Web Portal (Headed Chrome LAN Control, Recorder & Scheduler)
After=network-online.target pipewire.service pipewire-pulse.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=XDG_RUNTIME_DIR=/run/user/$UID_NUM
Environment=PULSE_SERVER=unix:/run/user/$UID_NUM/pulse/native
ExecStart=$(command -v node) $APP_DIR/server.js
Restart=always
RestartSec=3
KillMode=control-group
TimeoutStopSec=15

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
loginctl enable-linger "$USER" 2>/dev/null || true

echo "Installed and started $SERVICE_NAME!"
systemctl --user status "$SERVICE_NAME" --no-pager
