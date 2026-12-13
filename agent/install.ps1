# 安裝 PCWatch 電腦端程式（需要系統管理員權限）
# 一般用法：雙擊「安裝.bat」。
# 伺服器網址和金鑰的來源，依序是：指令參數 → 同資料夾的 設定.txt → 現場輸入（輸入後會存成 設定.txt，下一台就不用再輸入）
param(
    [string]$Server,
    [string]$Key
)
$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host '需要系統管理員權限。請雙擊「安裝.bat」，跳出視窗時按「是」。' -ForegroundColor Red; exit 1 }

# ---------- 讀取設定 ----------
$cfgFile = Join-Path $PSScriptRoot '設定.txt'
if ((-not $Server -or -not $Key) -and (Test-Path $cfgFile)) {
    foreach ($line in Get-Content $cfgFile -Encoding UTF8) {
        if ($line -match '^\s*server\s*=\s*(.+?)\s*$' -and -not $Server) { $Server = $Matches[1] }
        if ($line -match '^\s*key\s*=\s*(.+?)\s*$' -and -not $Key) { $Key = $Matches[1] }
    }
}
if (-not $Server -or -not $Key) {
    Write-Host '第一次使用，請輸入伺服器資料（看板的「安裝說明」頁裡有）。' -ForegroundColor Cyan
    Write-Host '輸入一次之後會存成 設定.txt，之後其他電腦雙擊就能直接安裝。'
    if (-not $Server) { $Server = (Read-Host '伺服器網址（例：http://192.168.10.5:8787）').Trim() }
    if (-not $Key) { $Key = (Read-Host '電腦端金鑰').Trim() }
    if ($Server -notmatch '^https?://') { $Server = 'http://' + $Server }
    try {
        Set-Content -Path $cfgFile -Value @("server=$Server", "key=$Key") -Encoding UTF8
        Write-Host "已存成 $cfgFile"
    } catch { Write-Host '設定.txt 存不了（資料夾可能是唯讀），這次照樣安裝。' -ForegroundColor Yellow }
}
$Server = $Server.TrimEnd('/')
if ($Server -notmatch '^https?://[^\s/]+') { Write-Host "伺服器網址看起來不對：$Server" -ForegroundColor Red; exit 1 }
if ($Key.Length -lt 16) { Write-Host '金鑰看起來不對（太短）。' -ForegroundColor Red; exit 1 }

# ---------- 先確認連得到伺服器 ----------
$reachable = $true
try { Invoke-WebRequest -Uri "$Server/" -UseBasicParsing -TimeoutSec 5 | Out-Null } catch { $reachable = $false }

$dir = Join-Path $env:ProgramData 'PCWatch'
$task = 'PCWatch Agent'

# ---------- 停掉舊版 ----------
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# ---------- 複製檔案 ----------
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot 'agent.ps1') -Destination $dir -Force
if (Test-Path (Join-Path $PSScriptRoot 'version.txt')) { Copy-Item -Path (Join-Path $PSScriptRoot 'version.txt') -Destination $dir -Force }
@{ server = $Server; key = $Key } | ConvertTo-Json | Set-Content -Path (Join-Path $dir 'config.json') -Encoding UTF8

# 只讓 SYSTEM 和系統管理員讀寫，學生看不到金鑰、也改不了程式
& icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null

# ---------- 建立開機自動執行的排程工作 ----------
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$dir\agent.ps1`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $task

# ---------- 學生端托盤（右下角圖示、請求協助、顯示管理員訊息） ----------
$trayDir = Join-Path $env:ProgramData 'PCWatchTray'
New-Item -ItemType Directory -Force -Path $trayDir, (Join-Path $trayDir 'inbox'), (Join-Path $trayDir 'msgs') | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot 'tray.ps1') -Destination $trayDir -Force
# 一般使用者：整個資料夾只能讀，inbox 可以寫（放求助和心跳）
& icacls.exe $trayDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
& icacls.exe (Join-Path $trayDir 'inbox') /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null

$usersGroup = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
$ta = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$trayDir\tray.ps1`""
$tt = New-ScheduledTaskTrigger -AtLogOn
$tp = New-ScheduledTaskPrincipal -GroupId $usersGroup -RunLevel Limited
$ts = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel
Register-ScheduledTask -TaskName 'PCWatch Tray' -Action $ta -Trigger $tt -Principal $tp -Settings $ts -Force | Out-Null
Start-ScheduledTask -TaskName 'PCWatch Tray'   # 目前登入的人馬上就看得到圖示

Write-Host ''
if ($reachable) {
    Write-Host "安裝完成，已連上 $Server。這台電腦（$env:COMPUTERNAME）幾秒內會出現在看板上。" -ForegroundColor Green
} else {
    Write-Host "安裝完成，但現在連不到 $Server。" -ForegroundColor Yellow
    Write-Host '程式會自己每隔一段時間重試。請檢查：伺服器有沒有開、IP 對不對、防火牆或 VLAN 有沒有擋 8787 埠。' -ForegroundColor Yellow
}
