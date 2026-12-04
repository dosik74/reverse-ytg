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
sudo systemctl restart reversex-ytdl.service
sudo systemctl enable reversex-ytdl.service
sleep 1

echo "[4/4] Настройка проксирования /ytdl/ в Nginx..."
NGINX_TARGET=""
for f in /etc/nginx/sites-enabled/*; do
  [ -e "$f" ] || continue
  if grep -q "8080" "$f"; then
    NGINX_TARGET="$f"
    break
  fi
done
if [ -z "$NGINX_TARGET" ] && [ -f "/etc/nginx/sites-available/monitor" ]; then
  NGINX_TARGET="/etc/nginx/sites-available/monitor"
fi

if [ -n "$NGINX_TARGET" ]; then
  sudo python3 - "$NGINX_TARGET" <<'PY'
import re, sys
path = sys.argv[1]
txt = open(path, 'r', encoding='utf-8').read()
# Remove old broken /ytdl/ block if any
txt = re.sub(r'\n\s*location\s+(?:\^~\s+)?/ytdl/\s*\{[^}]*\}\s*', '\n', txt)
block = """
    location ^~ /ytdl/ {
        proxy_pass http://127.0.0.1:8082/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_read_timeout 1800s;
        proxy_buffering off;
    }
"""
m = re.search(r'(\n\s*location\s+/\s*\{)', txt)
if m:
    txt = txt[:m.start()] + block + txt[m.start():]
else:
    idx = txt.rfind('}')
    if idx != -1:
        txt = txt[:idx] + block + txt[idx:]
open(path, 'w', encoding='utf-8').write(txt)
PY
  sudo nginx -t && sudo systemctl reload nginx
else
  echo "Внимание: конфиг Nginx на порт 8080 не найден. Сервер слушает на http://127.0.0.1:8082"
fi

echo ""
echo "=== Проверка работы ==="
echo -n "8082: "; curl -s http://127.0.0.1:8082/health || true; echo ""
echo -n "8080/ytdl: "; curl -s http://127.0.0.1:8080/ytdl/health || true; echo ""
sudo systemctl --no-pager -l status reversex-ytdl.service | head -n 12 || true
echo "Готово! В настройках расширения reversex yt укажите:"
echo "  LAN:       http://192.168.1.170:8080/ytdl"
echo "  Tailscale: http://100.70.142.15:8080/ytdl"
echo "Для публичного HTTPS для всех пользователей запустите:"
echo "  cloudflared tunnel --url http://127.0.0.1:8082"
