@echo off
setlocal
cd /d "%~dp0"

if "%PORT%"=="" set PORT=4173

where node >nul 2>nul
if %errorlevel%==0 (
  echo Starting SmoothFrame on http://127.0.0.1:%PORT%
  node server.js
  goto :eof
)

where python >nul 2>nul
if %errorlevel%==0 (
  echo Starting SmoothFrame Companion on http://127.0.0.1:%PORT%
  python backend\server.py
  goto :eof
)

echo Error: install Node.js 18+ or Python 3 to run SmoothFrame locally.
pause
