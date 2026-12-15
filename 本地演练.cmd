@echo off
pwsh.exe -NoProfile -File "%~dp0Try-Demo.ps1"
if errorlevel 1 pause
