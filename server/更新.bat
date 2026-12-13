@echo off
chcp 65001 >nul
rem PCWatch 伺服器線上更版：從 GitHub 拉最新版並重啟。需要系統管理員權限與 git。
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0"
where git >nul 2>&1
if %errorlevel% neq 0 (
  echo 找不到 git。請先安裝 Git for Windows ^(https://git-scm.com^) 再執行，或手動下載新版覆蓋。
  pause & exit /b
)
echo 從 GitHub 拉取最新版...
git -C "%~dp0.." pull --ff-only
if %errorlevel% neq 0 (
  echo 拉取失敗（可能有本機修改衝突，或沒設定遠端）。請手動處理。
  pause & exit /b
)
echo 重新啟動伺服器...
powershell -NoProfile -Command "Stop-ScheduledTask -TaskName 'PCWatch Server' -EA SilentlyContinue; Start-Sleep 2; Start-ScheduledTask -TaskName 'PCWatch Server' -EA SilentlyContinue"
echo.
echo 完成。伺服器已更新並重啟；學生電腦會在幾分鐘內自動更新到新版 agent。
pause
