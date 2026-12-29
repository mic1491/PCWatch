@echo off
chcp 65001 >nul
rem PCWatch server updater. ASCII + CRLF only. ASCII title on purpose.
rem "elev" guard: relaunch elevated at most once, so no flashing loop even if
rem the admin check misreports. The update runs in a SEPARATE window and this
rem file exits immediately, so it is never overwritten while still running.
if "%~1"=="elev" goto run
net session >nul 2>&1
if %errorlevel% equ 0 goto run
echo Requesting administrator rights...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elev' -Verb RunAs"
exit /b
:run
cd /d "%~dp0"
start "PCWatch Update" powershell -NoProfile -ExecutionPolicy Bypass -NoExit -File "%~dp0update-server.ps1"
exit /b
