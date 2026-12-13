@echo off
chcp 65001 >nul
rem PCWatch 伺服器一鍵安裝：自動裝 Node.js 並設定好一切。會要求系統管理員權限。
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-server.ps1"
echo.
pause
