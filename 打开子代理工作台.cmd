@echo off
pwsh.exe -NoProfile -File "%~dp0Open-Workbench.ps1"
if errorlevel 1 pause
