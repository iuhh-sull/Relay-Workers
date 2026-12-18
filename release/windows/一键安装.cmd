@echo off
setlocal
set "RelayShell="
for %%I in (pwsh.exe) do set "RelayShell=%%~$PATH:I"
if not defined RelayShell if exist "%ProgramFiles%\PowerShell\7\pwsh.exe" set "RelayShell=%ProgramFiles%\PowerShell\7\pwsh.exe"
if not defined RelayShell (
  echo PowerShell 7 is required. Install it first, then run this file again.
  pause
  exit /b 1
)
"%RelayShell%" -NoLogo -NoProfile -File "%~dp0Install-Relay.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
