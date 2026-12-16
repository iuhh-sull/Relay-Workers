@echo off
setlocal
set "RelayShell="
for %%I in (pwsh.exe) do set "RelayShell=%%~$PATH:I"
if not defined RelayShell if exist "%ProgramFiles%\PowerShell\7\pwsh.exe" set "RelayShell=%ProgramFiles%\PowerShell\7\pwsh.exe"
if not defined RelayShell set "RelayShell=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%RelayShell%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0Open-Workbench.ps1" %*
if errorlevel 1 (
  pause
  exit /b 1
)
