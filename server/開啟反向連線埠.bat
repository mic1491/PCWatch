@echo off
chcp 65001 >nul
rem PCWatch: open reverse-connection firewall port 8788. ASCII + CRLF only.
rem "elev" guard: relaunch elevated at most once (no flashing loop).
if "%~1"=="elev" goto run
net session >nul 2>&1
if %errorlevel% equ 0 goto run
echo Requesting administrator rights...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elev' -Verb RunAs"
exit /b
:run
powershell -NoProfile -ExecutionPolicy Bypass -Command "if(-not(Get-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -ErrorAction SilentlyContinue)){New-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -Direction Inbound -Protocol TCP -LocalPort 8788 -Action Allow -Profile Any | Out-Null; Write-Host '[OK] port 8788 opened for reverse VNC.'}else{Write-Host '[OK] port 8788 already open.'}"
echo.
echo You can close this window now.
pause
exit /b
