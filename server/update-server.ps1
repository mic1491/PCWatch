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

$lockFile = Join-Path $dataDir 'update.lock'         # 有這個檔案時，看守排程不會來重啟伺服器
$badFile = Join-Path $dataDir 'update-bad.json'

function Test-ServerTask { return $null -ne (Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue) }
function Get-NodeExe {
    try { $e = (Get-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction Stop).Actions[0].Execute.Trim('"'); if ($e -and (Test-Path $e)) { return $e } } catch {}
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    return $null
}
# 執行 node，回傳 @{ ok; text }；超過時間就結束它
function Invoke-Node([string]$node, [string[]]$argv, [int]$sec, [string]$cwd) {
    $o = Join-Path $env:TEMP "pcw-node-$PID.out"; $e = Join-Path $env:TEMP "pcw-node-$PID.err"
    try {
        $p = Start-Process -FilePath $node -ArgumentList $argv -WorkingDirectory $cwd -NoNewWindow -PassThru -RedirectStandardOutput $o -RedirectStandardError $e
        $null = $p.Handle   # 先取一次，結束後才讀得到結束碼
        if (-not $p.WaitForExit($sec * 1000)) { try { $p.Kill() } catch {}; return @{ ok = $false; text = "超過 $sec 秒沒有完成" } }
        $p.WaitForExit()
        $t = ((@(Get-Content $o -Encoding UTF8 -ErrorAction SilentlyContinue) + @(Get-Content $e -Encoding UTF8 -ErrorAction SilentlyContinue) | Where-Object { "$_".Trim() } | Select-Object -Last 2) -join ' ').Trim()
        return @{ ok = ($p.ExitCode -eq 0); text = $t }
    } catch { return @{ ok = $false; text = $_.Exception.Message } }
    finally { Remove-Item $o, $e -Force -ErrorAction SilentlyContinue }
}
# 寫好暫存檔、確定存進硬碟，再一次換掉原檔。中途斷電時，每個檔案只會是完整的舊檔或完整的新檔
function Copy-Safe([string]$src, [string]$dst) {
    $tmp = "$dst.pcwnew"
    $in = [IO.File]::Open($src, 'Open', 'Read', 'ReadWrite')
    try {
        $out = [IO.File]::Open($tmp, 'Create', 'Write', 'None')
        try { $in.CopyTo($out); $out.Flush($true) } finally { $out.Dispose() }
    } finally { $in.Dispose() }
    try {
        if ([IO.File]::Exists($dst)) { [IO.File]::Replace($tmp, $dst, [NullString]::Value) } else { [IO.File]::Move($tmp, $dst) }
    } catch {   # 防毒或別的程式正開著舊檔時不能整個換，改用覆蓋
        Copy-Item -LiteralPath $tmp -Destination $dst -Force -ErrorAction Stop
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
}
# 把整個程式資料夾複製過去（不含 data）。版本檔最後才換
function Copy-Tree([string]$from, [string]$to) {
    $from = (Get-Item -LiteralPath $from -Force).FullName.TrimEnd('\', '/')
    $all = @(Get-ChildItem -LiteralPath $from -Force | Where-Object { $_.Name -ne 'data' -and $_.Name -ne '.ver' } | ForEach-Object {
        if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -File -Force } else { $_ }
    } | Where-Object { $_.Name -notlike '*.pcwnew' } | Sort-Object { $_.Name -eq 'version.txt' })
    foreach ($f in $all) {
        $dst = Join-Path $to $f.FullName.Substring($from.Length + 1)
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
        Copy-Safe $f.FullName $dst
    }
}
function Copy-Over([string]$from) { Copy-Tree $from $serverDir }

# 換檔記號：開始換檔前寫下，確認看板正常後才刪。斷電後記號還在，看守（watch.js）就會把上一版放回去
$journal = Join-Path $dataDir 'update-journal.json'
function Start-Journal([string]$from, [string]$to) {
    $t = @{ from = $from; to = $to; pid = $PID; at = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) } | ConvertTo-Json -Compress
    $b = (New-Object Text.UTF8Encoding $false).GetBytes($t)
    $f = [IO.File]::Open("$journal.tmp", 'Create', 'Write', 'None')
    try { $f.Write($b, 0, $b.Length); $f.Flush($true) } finally { $f.Dispose() }
    Move-Item -LiteralPath "$journal.tmp" -Destination $journal -Force -ErrorAction Stop
}
function Stop-Journal { Remove-Item -LiteralPath $journal -Force -ErrorAction SilentlyContinue }
# 上次換到一半就中斷：先放回上一版。這時絕不能重新備份，不然會把新舊混在一起的檔案當成好的備份
function Repair-Interrupted {
    if (-not (Test-Path $journal)) { return }
    $o = $null; try { $o = Get-Content -LiteralPath $journal -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
    if ($o -and $o.pid -and [int]$o.pid -ne $PID) {
        $p = Get-Process -Id ([int]$o.pid) -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -match '^(powershell|pwsh)$' -and $p.StartTime.ToUniversalTime() -le [DateTimeOffset]::FromUnixTimeMilliseconds([int64]$o.at).UtcDateTime) { throw '另一個更新正在進行，請等它完成' }
    }
    if (-not (Test-Path (Join-Path $backupDir 'server.js'))) { throw '上次更新中斷，而且找不到上一版的備份，請重新下載完整程式覆蓋' }
    Log '上次更新到一半中斷，先放回上一版…'
    Copy-Over $backupDir
    Stop-Journal
    Log '已放回上一版'
}
function Stop-Server {
    Stop-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}
function Start-Server { Start-ScheduledTask -TaskName 'PCWatch Server' }
function Restart-Tray {
    if (Get-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue
        foreach ($x in @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { ([string]$_.CommandLine).Contains("$serverDir\tray.ps1") })) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 500
        # 舊的安裝會在 Windows 11 留下黑色視窗，換成 conhost
        try {
            $b = if ([Environment]::OSVersion.Version.Build -ge 17763) { '--headless ' } else { '' }
            if ((Get-ScheduledTask -TaskName 'PCWatch Server Tray').Actions[0].Execute -notlike '*conhost*') { Set-ScheduledTask -TaskName 'PCWatch Server Tray' -Action (New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "${b}powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$serverDir\tray.ps1`"") | Out-Null }
        } catch { Log "調整托盤排程失敗：$($_.Exception.Message)" }
        Start-ScheduledTask -TaskName 'PCWatch Server Tray' -ErrorAction SilentlyContinue
    }
}
# 看板真的打得開、版本也對才算數。health.js 不依賴 server.js，新版壞掉時也能跑
function Test-Server([int]$sec, [string]$ver) {
    $h = Join-Path $serverDir 'health.js'
    if (-not $script:node -or -not (Test-Path $h)) { return @{ ok = $true; text = '（舊版沒有檢查功能，略過）' } }
    $a = @("`"$h`"", "$sec"); if ($ver) { $a += $ver }
    return Invoke-Node $script:node $a ($sec + 20) $serverDir
}
function Get-BackupVer { try { return ((Get-Content (Join-Path $backupDir '.ver') -TotalCount 1 -ErrorAction Stop) -join '').Trim() } catch { return '' } }

$script:node = Get-NodeExe
if (-not $Rollback) {
    try { Repair-Interrupted } catch { Progress 'error' 0 "更新失敗：$($_.Exception.Message)" $false; Log "更新失敗：$($_.Exception.Message)"; exit 1 }
}
try { Set-Content -Path $lockFile -Value (Get-Date).ToString('s') -Encoding ASCII } catch {}

# ---------- 還原上一版（手動） ----------
if ($Rollback) {
    $code = 0
    try {
        if (-not (Test-Path (Join-Path $backupDir 'server.js'))) { throw '沒有可還原的備份（可能還沒更新過）' }
        $bv = Get-BackupVer
        Progress 'apply' 40 '還原上一版中…'
        Log "開始還原上一版$(if ($bv) { "（$bv）" })…"
        $hasTask = (Test-ServerTask) -and -not $NoRestart
        Start-Journal '' $bv
        if ($hasTask) { Stop-Server }
        Copy-Over $backupDir
        Stop-Journal
        if ($hasTask) {
            Progress 'restart' 85 '重新啟動伺服器…'; Start-Server; Restart-Tray
            $t = Test-Server 90 ''
            if (-not $t.ok) { throw "已換回上一版，但看板還是打不開：$($t.text)" }
        }
        Progress 'done' 100 "已還原到上一版$(if ($bv) { "（$bv）" })" $true $bv
        Log "還原完成$(if ($bv) { "（$bv）" })。"
    } catch {
        $code = 1
        Progress 'error' 0 "還原失敗：$($_.Exception.Message)" $false
        Log "還原失敗：$($_.Exception.Message)"
        if (Test-ServerTask) { Start-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue }
    } finally { Remove-Item $lockFile -Force -ErrorAction SilentlyContinue }
    exit $code
}

if (-not $ZipUrl) { $ZipUrl = "https://github.com/$Repo/archive/refs/heads/main.zip" }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$tmpZip = Join-Path $env:TEMP "pcwatch-update-$stamp.zip"
$tmpDir = Join-Path $env:TEMP "pcwatch-update-$stamp"

$exitCode = 0; $script:applied = $false; $script:badWhy = ''; $newVer = ''; $curVerNow = ''; $hasTask = $false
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

    # 先在暫存資料夾用目前的設定試開一次，開不起來就不換（不會動到正在執行的伺服器）
    if ($script:node -and (Select-String -Path (Join-Path $srcServer 'server.js') -Pattern "'--smoke'" -SimpleMatch -Quiet)) {
        Progress 'extract' 45 '試開新版中…'
        New-Item -ItemType Directory -Force -Path (Join-Path $srcServer 'data') | Out-Null
        foreach ($n in @('config.json', 'state.json')) { if (Test-Path (Join-Path $dataDir $n)) { Copy-Item (Join-Path $dataDir $n) (Join-Path $srcServer 'data') -Force } }
        $t = Invoke-Node $script:node @("`"$(Join-Path $srcServer 'server.js')`"", '--smoke') 40 $srcServer
        Remove-Item (Join-Path $srcServer 'data') -Recurse -Force -ErrorAction SilentlyContinue
        if (-not $t.ok) { $script:badWhy = "試開失敗：$($t.text)"; throw "新版 $newVer 試開失敗，沒有套用：$($t.text)" }
        Log '新版試開正常'
    }

    # 套用前先備份目前版本。備份沒成功就不更新，不然壞了回不來
    $curVerNow = ''
    $curVerFile = Join-Path $serverDir 'agent-dist\version.txt'
    if (Test-Path $curVerFile) { $curVerNow = ((Get-Content $curVerFile -TotalCount 1) -join '').Trim() }
    # 先備份到旁邊，全部核對過才取代舊的備份
    $bk = Join-Path $dataDir 'backup-new'
    if (Test-Path $bk) { Remove-Item $bk -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $bk | Out-Null
    Copy-Tree $serverDir $bk
    $n0 = (Get-Item -LiteralPath $bk).FullName.Length + 1
    $saved = @(Get-ChildItem -LiteralPath $bk -Recurse -File -Force | ForEach-Object { $_.FullName.Substring($n0) })
    foreach ($n in @('server.js', 'agent-dist\agent.ps1', 'public\index.html')) { if (-not (Test-Path (Join-Path $bk $n))) { throw "備份目前版本失敗（缺少 $n），先不更新" } }
    foreach ($n in $saved) {
        if ((Get-FileHash -LiteralPath (Join-Path $serverDir $n)).Hash -ne (Get-FileHash -LiteralPath (Join-Path $bk $n)).Hash) { throw "備份目前版本失敗（$n），先不更新" }
    }
    Set-Content -Path (Join-Path $bk '.ver') -Value $curVerNow -Encoding ASCII
    if (Test-Path $backupDir) { Remove-Item $backupDir -Recurse -Force }
    Move-Item -LiteralPath $bk -Destination $backupDir -ErrorAction Stop
    Log "已備份目前版本（$curVerNow）供還原"
    Progress 'backup' 55 '已備份目前版本，準備套用…'

    Progress 'apply' 70 '暫停服務、套用新檔…'
    $hasTask = (Test-ServerTask) -and -not $NoRestart
    Start-Journal $curVerNow $newVer
    $script:applied = $true   # 從這裡開始出錯就要還原
    if ($hasTask) { Log '暫停 PCWatch Server 服務…'; Stop-Server }
    Copy-Over $srcServer   # 不會動到 data/（設定、紀錄、套件、憑證）

    if ($hasTask) {
        Progress 'restart' 90 '重新啟動伺服器，確認看板打得開…'
        Log '重新啟動 PCWatch Server 服務…'
        Start-Server
        $t = Test-Server 90 $newVer
        if (-not $t.ok) { $script:badWhy = $t.text; throw "看板打不開：$($t.text)" }
        Log "看板確認正常 $($t.text)"
    }
    $script:applied = $false
    Stop-Journal

    # 0.9.7～0.9.11 用過的 8788 埠已改走看板埠，把當時開的防火牆規則和 .bat 收掉
    Remove-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $serverDir '開啟反向連線埠.bat') -Force -ErrorAction SilentlyContinue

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

    if ($hasTask) { Restart-Tray }   # 托盤也要重開，版本號才會刷新
    Remove-Item $badFile -Force -ErrorAction SilentlyContinue
    Progress 'done' 100 "更新完成，版本 $newVer" $true $newVer
    Log "更新完成（版本：$newVer）。學生端會先更新試用電腦，請到看板「安裝說明」查看。"
} catch {
    $msg = $_.Exception.Message
    Log "更新失敗：$msg"
    if ($script:badWhy) {   # 記住壞的版本，自動更新不會一直重試
        try { @{ ver = $newVer; why = $script:badWhy; at = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) } | ConvertTo-Json -Compress | Set-Content -Path $badFile -Encoding UTF8 } catch {}
    }
    if ($script:applied) {
        try {
            Progress 'restart' 92 '新版有問題，自動還原上一版中…'
            Log '自動還原上一版…'
            if ($hasTask) { Stop-Server }
            Copy-Over $backupDir
            Stop-Journal
            if ($hasTask) { Start-Server; Restart-Tray; $t = Test-Server 90 ''; if (-not $t.ok) { throw "看板還是打不開：$($t.text)" } }
            $msg = "$msg。已自動還原到 $curVerNow，伺服器照常運作"
            Log "已自動還原到 $curVerNow"
        } catch { $msg = "$msg。自動還原也失敗：$($_.Exception.Message)"; Log "自動還原失敗：$($_.Exception.Message)" }
    }
    Progress 'error' 0 "更新失敗：$msg" $false
    if (Test-ServerTask) { Start-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue }
    $exitCode = 1
} finally {
    Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $tmpZip -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
exit $exitCode
