# PCWatch 看守：排程每 5 分鐘以 SYSTEM 執行一次就結束。只做兩件事：
#   1. 換新版後連不上看板，就換回舊版（壞掉的程式救不了自己，所以由這支來做）
#   2. 程式還在跑但很久沒有動靜，就重新啟動
# 時間用「跑過幾次」來算，不看時鐘：電腦關機、睡眠或時間不準都不會誤判。
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Base = Split-Path -Parent $MyInvocation.MyCommand.Path
$Upd = Join-Path $Base 'upd'
$Pending = Join-Path $Upd 'pending.json'
$StateF = Join-Path $Upd 'guard.json'
$Task = 'PCWatch Agent'

function Write-Log($t) { try { Add-Content -Path (Join-Path $Base 'agent.log') -Value ('{0:yyyy-MM-dd HH:mm:ss} [看守] {1}' -f (Get-Date), $t) -Encoding UTF8 } catch {} }
function Read-Json($f) { try { return Get-Content -LiteralPath $f -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null } }
function Save-Json($o, $f) { $o | ConvertTo-Json -Compress -Depth 4 | Set-Content -LiteralPath "$f.tmp" -Encoding UTF8; Move-Item -LiteralPath "$f.tmp" -Destination $f -Force }
function Get-AgentProc { return @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' -and $_.CommandLine -notlike '*-Job*' }) }
function Restart-Agent {
    Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    foreach ($p in Get-AgentProc) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
}
# 伺服器有沒有正常回應。斷網、伺服器關機、金鑰不對都不是新版的錯，不能因此退回
function Test-Server {
    try {
        $c = Read-Json (Join-Path $Base 'config.json')
        $u = ([string]$c.server).TrimEnd('/')
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        if ($u -like 'https:*') { [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true } }
        $r = Invoke-WebRequest -Uri "$u/api/agent/seen?name=$([Uri]::EscapeDataString([string]$env:COMPUTERNAME))" -Headers @{ 'X-Agent-Key' = [string]$c.key } -UseBasicParsing -TimeoutSec 10
        return ([int]$r.StatusCode -eq 200)
    } catch { return $false }
}
function Restore-Old($p, [string]$why) {
    $old = Join-Path $Upd 'old'
    foreach ($n in @('agent.ps1', 'version.txt')) { if (-not (Test-Path (Join-Path $old $n))) { Write-Log "要退回但找不到舊版的 $n，不處理"; return } }
    Write-Log "版本 $($p.ver) $why，換回 $($p.from)"
    Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    foreach ($x in Get-AgentProc) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }
    foreach ($n in @('agent.ps1', 'version.txt')) { Copy-Item -LiteralPath (Join-Path $old $n) -Destination (Join-Path $Base $n) -Force }
    $tray = Join-Path $env:ProgramData 'PCWatchTray\tray.ps1'
    if ((Test-Path (Join-Path $old 'tray.ps1')) -and (Test-Path $tray)) { try { Copy-Item -LiteralPath (Join-Path $old 'tray.ps1') -Destination $tray -Force } catch {} }
    Save-Json @{ ver = [string]$p.ver; why = $why } (Join-Path $Upd 'bad.json')
    Remove-Item -LiteralPath $Pending -Force   # 最後才刪：中途斷電的話，下次會重做一遍
    Start-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
}

try {
    if (-not (Test-Path $Upd)) { exit 0 }
    if (Test-Path $Pending) {
        $p = Read-Json $Pending
        $cur = ''; try { $cur = ((Get-Content -LiteralPath (Join-Path $Base 'version.txt') -TotalCount 1) -join '').Trim() } catch {}
        if (-not $p -or -not $p.ver) { Remove-Item -LiteralPath $Pending -Force; exit 0 }
        $n = [int]$p.tries + 1
        # 換到一半就斷電：檔案新舊混在一起，第二次看到還是這樣就直接退回
        if ($cur -ne [string]$p.ver -or -not (Test-Path (Join-Path $Base 'agent.ps1'))) {
            if ($n -ge 2) { Restore-Old $p '更新到一半中斷' } else { Save-Json @{ ver = [string]$p.ver; from = [string]$p.from; tries = $n } $Pending }
            exit 0
        }
        if (-not (Test-Server)) { exit 0 }
        if ($n -ge 3) { Restore-Old $p '更新後連不上看板' }
        else { Save-Json @{ ver = [string]$p.ver; from = [string]$p.from; tries = $n } $Pending }
        exit 0
    }

    # 卡住：動靜檔連續 3 次（約 10 分鐘以上）都沒變；正在下載安裝檔時放寬到 8 次
    $bf = Join-Path $Upd 'beat.txt'
    if (-not (Test-Path $bf)) { exit 0 }
    $beat = (Get-Content -LiteralPath $bf -Raw -Encoding UTF8).Trim()
    $g = Read-Json $StateF
    $same = if ($g -and [string]$g.beat -eq $beat) { [int]$g.same + 1 } else { 0 }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $rs = @(if ($g) { $g.restarts | Where-Object { $_ -and ($now - [int64]$_) -lt 21600 -and ($now - [int64]$_) -ge 0 } })
    if ($same -ge $(if ($beat -like 'busy*') { 8 } else { 3 }) -and @(Get-AgentProc).Count) {
        if ($rs.Count -lt 3) {
            Write-Log '程式很久沒有動靜，重新啟動'
            Restart-Agent; $rs += $now
        }
        $same = 0
    }
    Save-Json @{ beat = $beat; same = $same; restarts = @($rs) } $StateF
} catch { Write-Log "看守執行失敗：$($_.Exception.Message)" }
