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
if not exist "%~dp0update-server.ps1" goto find
start "PCWatch Update" powershell -NoProfile -ExecutionPolicy Bypass -NoExit -File "%~dp0update-server.ps1"
exit /b
:find
rem Downloaded copy: ask the scheduled task where the server is installed.
start "PCWatch Update" powershell -NoProfile -ExecutionPolicy Bypass -NoExit -Command "$t = Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue; $f = ''; if ($t) { $d = [string]@($t.Actions)[0].WorkingDirectory; if ($d) { $f = Join-Path $d 'update-server.ps1' } }; if ($f -and (Test-Path -LiteralPath $f)) { & $f } else { Write-Host ([regex]::Unescape('\u627e\u4e0d\u5230 PCWatch \u4f3a\u670d\u5668\u3002\u8acb\u628a\u9019\u500b\u6a94\u6848\u62ff\u5230\u300c\u88dd\u4f3a\u670d\u5668\u7684\u90a3\u53f0\u96fb\u8166\u300d\u4e0a\u518d\u96d9\u64ca\u3002')) -ForegroundColor Yellow }"
exit /b
