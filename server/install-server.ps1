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

# ---------- 2. 建立設定 ----------
Push-Location $dir
& $node 'server.js' --init | Out-Null   # 確保 config 建好
Pop-Location

# ---------- 2b. 設定管理密碼 ----------
Write-Host "`n管理密碼要怎麼設?" -ForegroundColor Cyan
Write-Host '  1) 自己輸入'
Write-Host '  2) 自動產生亂數（可選長度）'
Write-Host '  3) 保持目前的（第一次安裝會是系統亂數）'
$choice = Read-Host '請選 1/2/3（直接 Enter = 2）'
Push-Location $dir
if ($choice -eq '1') {
    $p1 = Read-Host '輸入新密碼（至少 5 個字）'
    & $node 'server.js' --set-password $p1
} elseif ($choice -eq '3') {
    Write-Host '（沿用目前密碼。若忘了,可之後在看板「安裝說明」頁變更,或重跑此安裝選 1/2。）' -ForegroundColor Yellow
} else {
    $len = Read-Host '亂數長度 5 / 8 / 12 / 16 / 20（直接 Enter = 12）'
    if ($len -notmatch '^\d+$') { $len = 12 }
    Write-Host "`n----- 管理密碼（請記下來）-----" -ForegroundColor Yellow
    & $node 'server.js' --set-password "random:$len"
    Write-Host "------------------------------`n" -ForegroundColor Yellow
}
Pop-Location

# ---------- 3. 防火牆 ----------
if (-not (Get-NetFirewallRule -DisplayName 'PCWatch Server' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'PCWatch Server' -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any | Out-Null
    Write-Host '已開防火牆 8787' -ForegroundColor Green
}
if (-not (Get-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -Direction Inbound -Protocol TCP -LocalPort 8788 -Action Allow -Profile Any | Out-Null
    Write-Host '已開防火牆 8788（反向連線）' -ForegroundColor Green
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
