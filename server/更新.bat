@echo off
chcp 65001 >nul
rem PCWatch server updater. Keep this file ASCII with CRLF line endings.
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  if errorlevel 1 pause
  exit /b
)
cd /d "%~dp0"
rem One line on purpose: the update replaces this file while it is running.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update-server.ps1" & echo. & pause & exit /b
