@echo off
chcp 65001 >nul
rem 雙擊安裝 PCWatch。沒有系統管理員權限時，會自動跳出視窗要求權限。
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
echo.
pause
