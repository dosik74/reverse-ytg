# Опциональный Companion App (Native Messaging)

Расширение **StreamForge** работает полностью автономно в Firefox (архитектура v10): перехватывает сетевые запросы, парсит HLS/DASH и склеивает MP4/TS/WebM/MKV/M4A прямо в браузере без установки сторонних программ.

Этот опциональный скрипт нужен **только** в редких случаях, когда YouTube отдаёт поток исключительно в новом протоколе `SABR` (POST-сегменты) без прямых GET-потоков `videoplayback`, либо для автоматической загрузки через `yt-dlp`.

## Установка на Windows (опционально)

1. Убедитесь, что установлены Python 3 и `yt-dlp` (`pip install yt-dlp`).
2. Создайте `companion\vdh_companion.bat`:
   ```bat
   @echo off
   python "%~dp0vdh_companion.py" %*
   ```
3. Скопируйте `manifest.template.json` в `streamforge_companion.json` и укажите в поле `"path"` полный путь к `vdh_companion.bat`.
4. Зарегистрируйте манифест в реестре Windows для Firefox:
   ```powershell
   New-Item -Path "HKCU:\Software\Mozilla\NativeMessagingHosts\streamforge_companion" -Force |
     Set-ItemProperty -Name "(Default)" -Value "C:\путь\к\streamforge_companion.json"
   ```
5. В настройках расширения нажмите **Проверить Companion**.
