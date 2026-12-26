@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo {"code":"NODE_MISSING","message":"Node.js 24+ is required. Please install Node.js and reopen your terminal."}
  exit /b 1
)
node "%~dp0relay.mjs" %*
exit /b %ERRORLEVEL%
