@echo off
REM Reinicia el bridge con ECG_CAPTURE=1 y lanza una sesion de captura JSON+hex.
cd /d "%~dp0"

echo Deteniendo bridge en 3928...
powershell -NoProfile -Command ^
  "$c=Get-NetTCPConnection -LocalPort 3928 -State Listen -ErrorAction SilentlyContinue; foreach($x in $c){ if($x.OwningProcess -gt 0){ Stop-Process -Id $x.OwningProcess -Force -ErrorAction SilentlyContinue } }"

timeout /t 1 /nobreak >nul

set ECG_BRIDGE_PORT=3928
set ECG_MD100C_ADDRESS=FB:1E:E4:A4:03:00
set ECG_CAPTURE=1
set ECG_CAPTURE_DIR=%~dp0captures

echo Arrancando bridge con captura hex...
start "ecg-bridge-capture" /MIN cmd /c "node server.mjs"

timeout /t 2 /nobreak >nul
echo Encienta el MD100C_P, pon los dedos y deja correr la captura.
node capturar-sesion.mjs --seconds 100
echo.
echo Archivos en: %~dp0captures
pause
