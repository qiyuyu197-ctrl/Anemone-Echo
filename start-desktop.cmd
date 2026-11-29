@echo off
setlocal
cd /d "%~dp0"
set ELECTRON_RUN_AS_NODE=
node app\desktop\launch.cjs
if errorlevel 1 pause
