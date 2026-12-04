<#
.SYNOPSIS
    Установщик локального Companion (yt-dlp + ffmpeg + Firefox Native Messaging) для reversex yt.
#>
$ErrorActionPreference = "Stop"

Write-Host "=== Установка reversex yt Companion ===" -ForegroundColor Cyan

# 1. Установка yt-dlp и ffmpeg через winget (если не установлены)
if (-not (Get-Command yt-dlp -ErrorAction SilentlyContinue)) {
    Write-Host "[1/4] Установка yt-dlp через winget..."
    winget install --id yt-dlp.yt-dlp -e --accept-source-agreements --accept-package-agreements
} else {
    Write-Host "[1/4] yt-dlp уже установлен." -ForegroundColor Green
}

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    Write-Host "[2/4] Установка ffmpeg через winget..."
    winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
} else {
    Write-Host "[2/4] ffmpeg уже установлен." -ForegroundColor Green
}

# 2. Создание vdh_companion.bat и streamforge_companion.json
$CompanionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PyScript = Join-Path $CompanionDir "vdh_companion.py"
$BatPath = Join-Path $CompanionDir "vdh_companion.bat"
$ManifestPath = Join-Path $CompanionDir "streamforge_companion.json"

Write-Host "[3/4] Создание запускаемого батника и Native Messaging манифеста..."
"@echo off`r`npython `"$PyScript`" %*" | Set-Content -Path $BatPath -Encoding ASCII

$manifest = @{
    name = "streamforge_companion"
    description = "reversex yt Native Messaging Companion (yt-dlp/ffmpeg)"
    path = $BatPath
    type = "stdio"
    allowed_extensions = @("streamforge-vdh@local.extension")
} | ConvertTo-Json -Depth 4
$manifest | Set-Content -Path $ManifestPath -Encoding UTF8

# 3. Регистрация Native Messaging хоста в реестре Windows для Firefox
Write-Host "[4/4] Регистрация Native Messaging в реестре Windows (HKCU)..."
$RegPath = "HKCU:\Software\Mozilla\NativeMessagingHosts\streamforge_companion"
New-Item -Path $RegPath -Force | Out-Null
Set-ItemProperty -Path $RegPath -Name "(Default)" -Value $ManifestPath

Write-Host ""
Write-Host "Готово! Перезапустите Firefox (или обновите вкладку PATH, если только что поставили yt-dlp/ffmpeg)." -ForegroundColor Green
Write-Host "В настройках reversex yt нажмите 'Проверить Companion'." -ForegroundColor Cyan
