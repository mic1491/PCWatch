# PCWatch 伺服器線上更版（免裝 Git，直接從 GitHub 下載最新版並保留 data 設定與紀錄）
# 可由看板自動觸發，或雙擊 server\更新.bat 手動執行。
param(
    [string]$Repo = 'mic1491/PCWatch',
    [string]$ZipUrl = '',
    [switch]$NoRestart,
    [switch]$Rollback,
    [string]$RunId = ''
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$serverDir = $PSScriptRoot
$dataDir = Join-Path $serverDir 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$logFile = Join-Path $dataDir 'update.log'

function Log($m) {
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $m"
    Write-Host $line
    try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch {}
}

$progFile = Join-Path $dataDir 'update-progress.json'
function Progress($phase, $pct, $msg, $ok = $true, $ver = '') {
    try {
        @{ id = $RunId; phase = $phase; pct = $pct; msg = $msg; ok = $ok; ver = $ver; at = (Get-Date).ToString('s') } |
            ConvertTo-Json -Compress | Set-Content -Path $progFile -Encoding UTF8
    } catch {}
}

$backupDir = Join-Path $dataDir 'backup-prev'   # 更新前的「上一版」備份槽（供還原）

function Restart-ServerAndTray {
    if ($NoRestart) { return }
    if (Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue) {
        Start-ScheduledTask -TaskName 'PCWatch Server'
    }
    if (Get-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
        Start-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue
    }
}

# ---------- 還原上一版 ----------
if ($Rollback) {
    try {
        if (-not (Test-Path (Join-Path $backupDir 'server.js'))) { throw '沒有可還原的備份（可能還沒更新過）' }
        $bv = ''
        try { $bv = ((Get-Content (Join-Path $backupDir '.ver') -TotalCount 1) -join '').Trim() } catch {}
        Progress 'apply' 40 '還原上一版中…'
        Log "開始還原上一版$(if ($bv) { "（$bv）" })…"
        $hasTask = $null -ne (Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue)
        if ($hasTask -and -not $NoRestart) { Stop-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2 }
        Get-ChildItem -Path $backupDir -Force | Where-Object { $_.Name -ne '.ver' } | ForEach-Object {
            $dst = Join-Path $serverDir $_.Name
            if ($_.PSIsContainer) {
                New-Item -ItemType Directory -Force -Path $dst | Out-Null
                Copy-Item -Path (Join-Path $_.FullName '*') -Destination $dst -Recurse -Force
            } else {
                Copy-Item -Path $_.FullName -Destination $dst -Force
            }
        }
        if ($hasTask) { Progress 'restart' 85 '重新啟動伺服器…'; Restart-ServerAndTray }
        Progress 'done' 100 "已還原到上一版$(if ($bv) { "（$bv）" })" $true $bv
        Log "還原完成$(if ($bv) { "（$bv）" })。"
    } catch {
        Progress 'error' 0 "還原失敗：$($_.Exception.Message)" $false
        Log "還原失敗：$($_.Exception.Message)"
        if (Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue }
        exit 1
    }
    exit 0
}

if (-not $ZipUrl) { $ZipUrl = "https://github.com/$Repo/archive/refs/heads/main.zip" }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$tmpZip = Join-Path $env:TEMP "pcwatch-update-$stamp.zip"
$tmpDir = Join-Path $env:TEMP "pcwatch-update-$stamp"

try {
    Progress 'download' 10 '下載新版中…'
    Log "開始更新 PCWatch（來源：$ZipUrl）"
    Invoke-WebRequest -Uri $ZipUrl -OutFile $tmpZip -UseBasicParsing -Headers @{ 'User-Agent' = 'PCWatch-Updater' } -TimeoutSec 120

    Progress 'extract' 35 '解壓縮、驗證中…'
    Log '解壓縮更新檔…'
    Expand-Archive -Path $tmpZip -DestinationPath $tmpDir -Force
    $root = Get-ChildItem -Path $tmpDir -Directory | Select-Object -First 1
    if (-not $root) { throw '壓縮檔內容異常：找不到根目錄' }
    $srcServer = Join-Path $root.FullName 'server'
    if (-not (Test-Path (Join-Path $srcServer 'server.js'))) { throw '壓縮檔內容異常：找不到 server\server.js' }
    if (-not (Test-Path (Join-Path $srcServer 'agent-dist\version.txt'))) { throw '壓縮檔內容異常：找不到 agent-dist\version.txt' }

    $newVer = ((Get-Content (Join-Path $srcServer 'agent-dist\version.txt') -TotalCount 1) -join '').Trim()
    Log "驗證通過，準備套用版本：$newVer"

    # 套用前先備份目前版本（供「還原上一版」）
    try {
        $curVerNow = ''
        $curVerFile = Join-Path $serverDir 'agent-dist\version.txt'
        if (Test-Path $curVerFile) { $curVerNow = ((Get-Content $curVerFile -TotalCount 1) -join '').Trim() }
        if (Test-Path $backupDir) { Remove-Item $backupDir -Recurse -Force -ErrorAction SilentlyContinue }
        New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
        Get-ChildItem -Path $serverDir -Force | Where-Object { $_.Name -ne 'data' } | ForEach-Object {
            Copy-Item -Path $_.FullName -Destination (Join-Path $backupDir $_.Name) -Recurse -Force
        }
        Set-Content -Path (Join-Path $backupDir '.ver') -Value $curVerNow -Encoding ASCII
        Log "已備份目前版本（$curVerNow）供還原"
        Progress 'backup' 55 '已備份目前版本，準備套用…'
    } catch { Log "備份目前版本失敗（仍繼續更新）：$($_.Exception.Message)" }

    Progress 'apply' 70 '暫停服務、套用新檔…'
    # 若由排程啟動，先暫停伺服器避免檔案鎖定
    $hasTask = $null -ne (Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue)
    if ($hasTask -and -not $NoRestart) {
        Log '暫停 PCWatch Server 服務…'
        Stop-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
    }

    # 複製 server/*，嚴格保留 data/（設定、紀錄、套件、憑證）
    Get-ChildItem -Path $srcServer -Force | Where-Object { $_.Name -ne 'data' } | ForEach-Object {
        $dst = Join-Path $serverDir $_.Name
        if ($_.PSIsContainer) {
            New-Item -ItemType Directory -Force -Path $dst | Out-Null
            Copy-Item -Path (Join-Path $_.FullName '*') -Destination $dst -Recurse -Force
        } else {
            Copy-Item -Path $_.FullName -Destination $dst -Force
        }
    }

    # 確保反向連線埠（8788）防火牆已開（跨 NAT 遠端控制用）
    try {
        if (-not (Get-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -Direction Inbound -Protocol TCP -LocalPort 8788 -Action Allow -Profile Any | Out-Null
            Log '已開防火牆 8788（反向連線）'
        }
    } catch { Log "開防火牆 8788 失敗（可忽略，可手動開）：$($_.Exception.Message)" }

    # 若上層是完整專案資料夾（有 agent\install.ps1），一併同步 agent、extras 與文件
    $parentDir = Split-Path -Parent $serverDir
    if (Test-Path (Join-Path $parentDir 'agent\install.ps1')) {
        foreach ($sub in @('agent', 'extras')) {
            $srcSub = Join-Path $root.FullName $sub
            if (Test-Path $srcSub) {
                $dstSub = Join-Path $parentDir $sub
                New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
                # 保留 agent\設定.txt（使用者本機設定檔）
                Get-ChildItem -Path $srcSub -Force | Where-Object { $_.Name -ne '設定.txt' } | ForEach-Object {
                    Copy-Item -Path $_.FullName -Destination (Join-Path $dstSub $_.Name) -Recurse -Force
                }
            }
        }
        foreach ($doc in @('README.md', 'ROADMAP.md', 'TESTING.md', 'THIRD-PARTY.md', 'LICENSE', '安裝步驟.txt')) {
            $srcDoc = Join-Path $root.FullName $doc
            if (Test-Path $srcDoc) { Copy-Item -Path $srcDoc -Destination (Join-Path $parentDir $doc) -Force }
        }
    }

    if ($hasTask -and -not $NoRestart) {
        Progress 'restart' 90 '重新啟動伺服器…'
        Log '重新啟動 PCWatch Server 服務…'
        Start-ScheduledTask -TaskName 'PCWatch Server'
        # 一併重啟右下角托盤，否則它的版本號不會刷新（伺服器其實已更新）
        if (Get-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 500
            Start-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue
        }
    }
    Progress 'done' 100 "更新完成，版本 $newVer" $true $newVer
    Log "更新完成（版本：$newVer）。在線學生電腦會在幾分鐘內自動更新到最新版 agent。"
} catch {
    Progress 'error' 0 "更新失敗：$($_.Exception.Message)" $false
    Log "更新失敗：$($_.Exception.Message)"
    if (Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue) {
        Start-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue
    }
    exit 1
} finally {
    Remove-Item -Path $tmpZip -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
