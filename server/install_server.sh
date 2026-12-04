#!/usr/bin/env bash
set -euo pipefail

echo "=== Установка reversex yt сервера (yt-dlp + ffmpeg + systemd + nginx /ytdl/) ==="

sudo apt-get update -y
sudo apt-get install -y ffmpeg python3 curl ca-certificates

echo "[1/4] Установка актуального yt-dlp в /usr/local/bin/yt-dlp..."
sudo curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
sudo chmod +x /usr/local/bin/yt-dlp

echo "[2/4] Копирование ytdl_server.py в /opt/reversex-yt..."
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sudo mkdir -p /opt/reversex-yt
sudo cp "$SCRIPT_DIR/ytdl_server.py" /opt/reversex-yt/ytdl_server.py
sudo chmod +x /opt/reversex-yt/ytdl_server.py

echo "[3/4] Создание systemd сервиса reversex-ytdl..."
sudo tee /etc/systemd/system/reversex-ytdl.service >/dev/null <<EOF
[Unit]
Description=reversex yt Download & Mux Server (yt-dlp + ffmpeg)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$(whoami)
ExecStart=/usr/bin/python3 /opt/reversex-yt/ytdl_server.py
Environment=YTDL_HOST=127.0.0.1
Environment=YTDL_PORT=8082
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now reversex-ytdl.service

echo "[4/4] Настройка проксирования /ytdl/ в Nginx..."
NGINX_SITE="/etc/nginx/sites-available/monitor"
if [ -f "$NGINX_SITE" ]; then
  if ! grep -q "location /ytdl/" "$NGINX_SITE"; then
    sudo python3 - <<'PY'
path = '/etc/nginx/sites-available/monitor'
txt = open(path, 'r', encoding='utf-8').read()
block = """
    location /ytdl/ {
        proxy_pass http://127.0.0.1:8082/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_read_timeout 1800s;
        proxy_buffering off;
    }
"""
idx = txt.rfind('}')
if idx != -1:
    txt = txt[:idx] + block + txt[idx:]
    open(path, 'w', encoding='utf-8').write(txt)
PY
    sudo nginx -t && sudo systemctl reload nginx
  fi
else
  echo "Внимание: $NGINX_SITE не найден. Сервер слушает на http://127.0.0.1:8082"
fi

echo ""
echo "=== Проверка работы ==="
curl -s http://127.0.0.1:8082/health && echo ""
if [ -f "$NGINX_SITE" ]; then
  curl -s http://127.0.0.1:8080/ytdl/health && echo ""
fi
echo "Готово! В настройках расширения reversex yt укажите:"
echo "  LAN:       http://192.168.1.170:8080/ytdl"
echo "  Tailscale: http://100.70.142.15:8080/ytdl"
echo "Для публичного HTTPS для всех пользователей запустите:"
echo "  cloudflared tunnel --url http://127.0.0.1:8082"
