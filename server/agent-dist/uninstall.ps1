# 移除 PCWatch 電腦端程式（請用系統管理員身分執行）
$ErrorActionPreference = 'SilentlyContinue'
Stop-ScheduledTask -TaskName 'PCWatch Agent'
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Unregister-ScheduledTask -TaskName 'PCWatch Agent' -Confirm:$false
Unregister-ScheduledTask -TaskName 'PCWatch Lock' -Confirm:$false
Unregister-ScheduledTask -TaskName 'PCWatch Open' -Confirm:$false
Unregister-ScheduledTask -TaskName 'PCWatch Tray' -Confirm:$false
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PCWatchTray\tray.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item -Recurse -Force (Join-Path $env:ProgramData 'PCWatchTray')
Remove-Item -Recurse -Force (Join-Path $env:ProgramData 'PCWatch')
Write-Host '已移除 PCWatch。' -ForegroundColor Green
