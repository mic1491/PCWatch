# PCWatch 伺服器一鍵安裝（會自動裝 Node.js，設定好開機自動執行、防火牆、托盤）
# 一般用：雙擊「伺服器一鍵安裝.bat」。需要系統管理員權限與網路。
$ErrorActionPreference = 'Stop'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host '請用「以系統管理員身分執行」。' -ForegroundColor Red; exit 1 }
$dir = $PSScriptRoot
$port = 8787

function Find-Node {
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe")) { if (Test-Path $p) { return $p } }
    return $null
}

# ---------- 1. 確保有 Node.js ----------
$node = Find-Node
if (-not $node) {
    Write-Host '找不到 Node.js，嘗試用 winget 自動安裝…' -ForegroundColor Cyan
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        & winget install -e --id OpenJS.NodeJS.LTS --silent --accept-source-agreements --accept-package-agreements
        # 重新整理 PATH 再找一次
        $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
        Start-Sleep -Seconds 3
        $node = Find-Node
    } else {
        Write-Host '這台沒有 winget。請先到 https://nodejs.org 安裝 LTS 版，再重跑一次。' -ForegroundColor Red; exit 1
    }
}
if (-not $node) { Write-Host 'Node 安裝後仍找不到，請重開機或手動安裝 https://nodejs.org 後再試。' -ForegroundColor Red; exit 1 }
Write-Host "Node.js：$node" -ForegroundColor Green

# ---------- 2. 建立設定（第一次會印出管理密碼，請記下來）----------
Write-Host "`n----- 以下是你的登入資訊（管理密碼只會出現這一次，請記下來）-----" -ForegroundColor Yellow
Push-Location $dir
& $node 'server.js' --init
Pop-Location
Write-Host "-----------------------------------------------------------------`n" -ForegroundColor Yellow

# ---------- 3. 防火牆 ----------
if (-not (Get-NetFirewallRule -DisplayName 'PCWatch Server' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'PCWatch Server' -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any | Out-Null
    Write-Host '已開防火牆 8787' -ForegroundColor Green
}

# ---------- 4. 開機自動執行（SYSTEM，無視窗）----------
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$dir\server.js`"" -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'PCWatch Server' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'PCWatch Server'
Write-Host '伺服器已設定為開機自動執行，現在已啟動。' -ForegroundColor Green

# ---------- 5. 右下角托盤（你登入時執行）----------
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$ta = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$dir\tray.ps1`""
$tt = New-ScheduledTaskTrigger -AtLogOn -User $me
$tp = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$ts = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'PCWatch Server Tray' -Action $ta -Trigger $tt -Principal $tp -Settings $ts -Force | Out-Null
Start-ScheduledTask -TaskName 'PCWatch Server Tray'

# ---------- 完成 ----------
Write-Host "`n完成！看板網址：" -ForegroundColor Cyan
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    ForEach-Object { Write-Host "  http://$($_.IPAddress):$port" -ForegroundColor White }
if ($dir -like "$env:USERPROFILE*" -or $dir -like '*\Downloads\*') {
    Write-Host "`n建議：把整個資料夾移到 C:\PCWatch 之類的固定位置（現在在使用者資料夾/下載區，之後若被清掉伺服器會失效），移動後重跑一次本安裝。" -ForegroundColor Yellow
}
