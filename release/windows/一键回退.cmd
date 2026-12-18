@echo off
setlocal
set "RelayShell="
for %%I in (pwsh.exe) do set "RelayShell=%%~$PATH:I"
if not defined RelayShell if exist "%ProgramFiles%\PowerShell\7\pwsh.exe" set "RelayShell=%ProgramFiles%\PowerShell\7\pwsh.exe"
if not defined RelayShell (
  echo PowerShell 7 is required. See MIGRATION.md.
  pause
  exit /b 1
)
"%RelayShell%" -NoLogo -NoProfile -File "%~dp0manage.ps1" -Action Rollback
set "RelayResult=%errorlevel%"
pause
exit /b %RelayResult%
