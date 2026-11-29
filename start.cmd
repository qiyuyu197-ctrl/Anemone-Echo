@echo off
setlocal
cd /d "%~dp0"
start "Anemone Echo Server" /min cmd /c "node server.mjs"
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:5290/"
