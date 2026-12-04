# Серверная часть reversex yt (yt-dlp + ffmpeg)

Позволяет скачивать видео с YouTube и любых сайтов в максимальном качестве (4K/8K) **всегда со звуком**, обрабатывая склейку на вашем сервере.

## Установка на Linux-сервер (одной командой по SSH)

```bash
git clone https://github.com/dosik74/reverse-ytg.git ~/projects/reverse-ytg && cd ~/projects/reverse-ytg && bash server/install_server.sh
```

Если репозиторий уже клонирован:
```bash
cd ~/projects/reverse-ytg && git pull && bash server/install_server.sh
```

## Использование

- **Локально / Tailscale:** `http://192.168.1.170:8080/ytdl` или `http://100.70.142.15:8080/ytdl`
- **Для всех пользователей через интернет (Cloudflare Tunnel):**
  ```bash
  cloudflared tunnel --url http://127.0.0.1:8082
  ```
  Полученный `https://....trycloudflare.com` (или ваш постоянный домен Cloudflare Tunnel) вставьте в поле **URL сервера** в настройках расширения `reversex yt`.
