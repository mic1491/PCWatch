@echo off
chcp 65001 >nul
rem PCWatch 伺服器線上更版：直接從 GitHub 下載最新版並重啟（免裝 git，保留所有設定與紀錄）。
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update-server.ps1"
echo.
pause
