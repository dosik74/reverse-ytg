#!/usr/bin/env bash
set -euo pipefail

echo "=== Настройка фонового systemd туннеля для reversex yt ==="

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Ошибка: cloudflared не найден в PATH" >&2
  exit 1
fi

CF_BIN="$(command -v cloudflared)"

sudo tee /etc/systemd/system/reversex-tunnel.service >/dev/null <<EOF
[Unit]
Description=reversex yt Cloudflare Tunnel (127.0.0.1:8082)
After=network-online.target reversex-ytdl.service
Wants=network-online.target

[Service]
Type=simple
User=$(whoami)
ExecStart=${CF_BIN} tunnel --no-autoupdate --url http://127.0.0.1:8082 --logfile /tmp/reversex-tunnel.log
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo rm -f /tmp/reversex-tunnel.log
sudo systemctl daemon-reload
sudo systemctl enable --now reversex-tunnel.service
sudo systemctl restart reversex-tunnel.service

echo "Ожидание выдачи HTTPS-адреса туннеля..."
TUNNEL_URL=""
for _ in $(seq 1 20); do
  if [ -f /tmp/reversex-tunnel.log ]; then
    TUNNEL_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' /tmp/reversex-tunnel.log | head -n1 || true)"
    if [ -n "$TUNNEL_URL" ]; then
      break
    fi
  fi
  sleep 1
done

echo ""
if [ -n "$TUNNEL_URL" ]; then
  echo "Туннель запущен в фоне как systemd-сервис (работает без вашего ПК):"
  echo "  $TUNNEL_URL"
  echo -n "Проверка /health: "
  curl -s "${TUNNEL_URL}/health" || true
  echo ""
else
  echo "Сервис запущен, но URL ещё не появился в /tmp/reversex-tunnel.log. Проверьте: grep trycloudflare /tmp/reversex-tunnel.log"
fi
