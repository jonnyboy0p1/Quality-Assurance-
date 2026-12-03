@echo off
rem DNM + Permission Lost sorter — by Jonathan Roa
rem When this folder lives inside the Quality package, use the main server.
rem When zipped alone for AM handoff, the tiny local server below is used.

cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed or not on PATH.
  echo You can still double-click dnm-sorter.html to use the tool offline.
  start "" "%~dp0dnm-sorter.html"
  pause
  exit /b 1
)

rem Prefer the parent Quality server (one process for piles + DNM + bridge)
if exist "%~dp0..\server.js" (
  cd /d "%~dp0.."
  for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":4800" ^| findstr "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>&1
  )
  start "Quality Bridge Server" cmd /k node server.js
  timeout /t 2 /nobreak >nul
  start "" "http://127.0.0.1:4800/dnm"
  exit /b 0
)

start "DNM Sorter Server" cmd /k node server.js
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:4800/"
