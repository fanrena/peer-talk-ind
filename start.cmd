@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [PeerTalk] Node.js 22.13 or newer is required, but "node" was not found.
  echo            Download: https://nodejs.org/
  pause
  exit /b 1
)

echo [PeerTalk] starting server on http://localhost:7878 ...
start "" cmd /c "timeout /t 2 >nul & start http://localhost:7878"
node --disable-warning=ExperimentalWarning server.js

echo.
echo [PeerTalk] server stopped.
pause
