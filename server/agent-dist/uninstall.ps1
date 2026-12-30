# 移除 PCWatch 電腦端程式（請用系統管理員身分執行）
$ErrorActionPreference = 'SilentlyContinue'
Unregister-ScheduledTask -TaskName 'PCWatch Guard' -Confirm:$false   # 要先停，不然會把主程式再叫起來
Stop-ScheduledTask -TaskName 'PCWatch Agent'
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Unregister-ScheduledTask -TaskName 'PCWatch Agent' -Confirm:$false
Unregister-ScheduledTask -TaskName 'PCWatch Lock' -Confirm:$false
Unregister-ScheduledTask -TaskName 'PCWatch Open' -Confirm:$false
# 還在限制軟體的話先解除，不然移除後會一直鎖著
$lk = Join-Path $env:ProgramData 'PCWatch\maint\applocker-backup.xml'
if (Test-Path $lk) { Set-AppLockerPolicy -XmlPolicy $lk; Start-Sleep -Seconds 3 }
Unregister-ScheduledTask -TaskName 'PCWatch Unlock' -Confirm:$false
Unregister-ScheduledTask -TaskName 'PCWatch Tray' -Confirm:$false
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PCWatchTray\tray.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item -Recurse -Force (Join-Path $env:ProgramData 'PCWatchTray')
Remove-Item -Recurse -Force (Join-Path $env:ProgramData 'PCWatch')
Write-Host '已移除 PCWatch。' -ForegroundColor Green
