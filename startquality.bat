@echo off
rem One-click start for the SITE1 Quality Bridge — by Jonathan Roa.
rem Put this next to server.js and fhnsquality.html
rem (C:\Users\you\Desktop\Quality) and double-click it.

cd /d "%~dp0"

set "RUNNER="
where node >nul 2>&1 && set "RUNNER=node"
if not defined RUNNER (
  if exist "%USERPROFILE%\.aki\bin\bun.exe" set "RUNNER=%USERPROFILE%\.aki\bin\bun.exe"
)
if not defined RUNNER (
  echo Neither Node.js nor Bun was found on PATH.
  echo Install Node.js from https://nodejs.org/ then run this again.
  pause
  exit /b 1
)

rem Stop any stale server on 4800 (old bun preview builds lacked /dnm routes)
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":4800" ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>&1
)

rem Start the bridge server in its own window (leave it running all shift)
start "Quality Bridge Server" cmd /k "%RUNNER%" server.js

rem Give the server a moment, then open the Quality hub
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:4800/"
