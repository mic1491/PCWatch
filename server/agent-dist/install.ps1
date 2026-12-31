# 安裝 PCWatch 電腦端程式（需要系統管理員權限，並自動安裝 UltraVNC 遠端控制伺服器）
# 一般用法：把看板下載的「設定.txt」放進同資料夾，雙擊「安裝.bat」即可一鍵完成。
# 伺服器網址、金鑰與 VNC 密碼的來源，依序是：指令參數 → 同資料夾的 設定.txt → 現場輸入
param(
    [string]$Server,
    [string]$Key,
    [string]$VncPass,
    [string]$VncInstaller,
    [switch]$SkipVnc
)
$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host '需要系統管理員權限。請雙擊「安裝.bat」，跳出視窗時按「是」。' -ForegroundColor Red; exit 1 }

# ---------- 讀取設定 ----------
$cfgFile = Join-Path $PSScriptRoot '設定.txt'
if (Test-Path $cfgFile) {
    foreach ($line in Get-Content $cfgFile -Encoding UTF8) {
        if ($line -match '^\s*server\s*=\s*(.+?)\s*$' -and -not $Server) { $Server = $Matches[1] }
        if ($line -match '^\s*key\s*=\s*(.+?)\s*$' -and -not $Key) { $Key = $Matches[1] }
        if ($line -match '^\s*vncpass\s*=\s*(.+?)\s*$' -and -not $VncPass) { $VncPass = $Matches[1] }
        if ($line -match '^\s*vncinstaller\s*=\s*(.+?)\s*$' -and -not $VncInstaller) { $VncInstaller = $Matches[1] }
        if ($line -match '^\s*vnc\s*=\s*(0|false|no|off)\s*$') { $SkipVnc = $true }
    }
}
if (-not $Server -or -not $Key) {
    Write-Host '第一次使用，請輸入伺服器資料（看板的「安裝說明」頁裡有）。' -ForegroundColor Cyan
    Write-Host '輸入一次之後會存成 設定.txt，之後其他電腦雙擊就能直接安裝。'
    if (-not $Server) { $Server = (Read-Host '伺服器網址（例：http://192.168.10.5:8787）').Trim() }
    if (-not $Key) { $Key = (Read-Host '電腦端金鑰').Trim() }
    if (-not $VncPass -and -not $SkipVnc) { $VncPass = (Read-Host 'VNC 遠端控制密碼（4～8 字，留空則跳過安裝 UltraVNC）').Trim() }
    if ($Server -notmatch '^https?://') { $Server = 'http://' + $Server }
    try {
        $lines = @("server=$Server", "key=$Key")
        if ($VncPass) { $lines += "vncpass=$VncPass" }
        Set-Content -Path $cfgFile -Value $lines -Encoding UTF8
        Write-Host "已存成 $cfgFile"
    } catch { Write-Host '設定.txt 存不了（資料夾可能是唯讀），這次照樣安裝。' -ForegroundColor Yellow }
}
$Server = $Server.TrimEnd('/')
if ($Server -notmatch '^https?://[^\s/]+') { Write-Host "伺服器網址看起來不對：$Server" -ForegroundColor Red; exit 1 }
if ($Key.Length -lt 16) { Write-Host '金鑰看起來不對（太短）。' -ForegroundColor Red; exit 1 }

# ---------- 先確認連得到伺服器 ----------
# 伺服器用自簽憑證走 https 時也要能連（和 agent 一樣）
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if ($Server -like 'https:*') { [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true } }
$reachable = $true
try { Invoke-WebRequest -Uri "$Server/" -UseBasicParsing -TimeoutSec 5 | Out-Null } catch { $reachable = $false }

$dir = Join-Path $env:ProgramData 'PCWatch'
$task = 'PCWatch Agent'

# ---------- 停掉舊版 ----------
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName 'PCWatch Guard' -ErrorAction SilentlyContinue
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# ---------- 複製檔案 ----------
New-Item -ItemType Directory -Force -Path $dir | Out-Null
# 重新安裝就從頭來：清掉上一次更新留下的紀錄
Remove-Item -LiteralPath (Join-Path $dir 'upd') -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item -Path (Join-Path $PSScriptRoot 'agent.ps1') -Destination $dir -Force
if (Test-Path (Join-Path $PSScriptRoot 'guard.ps1')) { Copy-Item -Path (Join-Path $PSScriptRoot 'guard.ps1') -Destination $dir -Force }
if (Test-Path (Join-Path $PSScriptRoot 'version.txt')) { Copy-Item -Path (Join-Path $PSScriptRoot 'version.txt') -Destination $dir -Force }
@{ server = $Server; key = $Key } | ConvertTo-Json | Set-Content -Path (Join-Path $dir 'config.json') -Encoding UTF8

# 只讓 SYSTEM 和系統管理員讀寫，學生看不到金鑰、也改不了程式
& icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null

# ---------- 建立開機自動執行的排程工作 ----------
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$dir\agent.ps1`""
# 開機時啟動；另外每 5 分鐘看一次，沒在跑就啟動（MultipleInstances IgnoreNew，不會重複開）
$trigger = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5)))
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
# 用 conhost 開，不要用預設的「終端機」：Windows 11 的終端機不理會 -WindowStyle Hidden，會留下黑色視窗
$noWin = if ([Environment]::OSVersion.Version.Build -ge 17763) { '--headless ' } else { '' }
$ta = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "${noWin}powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$trayDir\tray.ps1`""
$tt = New-ScheduledTaskTrigger -AtLogOn
$tp = New-ScheduledTaskPrincipal -GroupId $usersGroup -RunLevel Limited
$ts = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel
Stop-ScheduledTask -TaskName 'PCWatch Tray' -ErrorAction SilentlyContinue   # 重新安裝時，舊的要先關掉
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*PCWatchTray\tray.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Register-ScheduledTask -TaskName 'PCWatch Tray' -Action $ta -Trigger $tt -Principal $tp -Settings $ts -Force | Out-Null
Start-ScheduledTask -TaskName 'PCWatch Tray'   # 目前登入的人馬上就看得到圖示

# ---------- 自動安裝並強化 UltraVNC 伺服器（遠端控制用） ----------
function ConvertTo-VncPassHex([string]$plain) {
    $buf = New-Object byte[] 8
    $bytes = [System.Text.Encoding]::ASCII.GetBytes($plain)
    $len = [Math]::Min(8, $bytes.Length)
    if ($len -gt 0) { [Array]::Copy($bytes, $buf, $len) }
    $des = [System.Security.Cryptography.DES]::Create()
    $des.Mode = [System.Security.Cryptography.CipherMode]::ECB
    $des.Padding = [System.Security.Cryptography.PaddingMode]::None
    $des.Key = [byte[]](0xE8, 0x4A, 0xD6, 0x60, 0xC4, 0x72, 0x1A, 0xE0)
    $enc = $des.CreateEncryptor().TransformFinalBlock($buf, 0, 8)
    $des.Dispose()
    # 最後一個位元組是檢查碼（前 8 個位元組相加取低 8 位），不對的話 Windows 會當成沒有密碼
    $sum = 0; foreach ($x in $enc) { $sum = ($sum + $x) -band 0xFF }
    return (([BitConverter]::ToString($enc) -replace '-', '') + $sum.ToString('X2'))
}
function Find-WinVnc {
    foreach ($p in @("$env:ProgramFiles\uvnc bvba\UltraVNC\winvnc.exe", "${env:ProgramFiles(x86)}\uvnc bvba\UltraVNC\winvnc.exe")) {
        if (Test-Path $p) { return (Split-Path -Parent $p) }
    }
    $found = Get-ChildItem $env:ProgramFiles, ${env:ProgramFiles(x86)} -Recurse -Filter 'winvnc.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.DirectoryName }
    return $null
}
function Find-Winget {
    $c = Get-Command winget -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $w = Get-ChildItem "$env:ProgramFiles\WindowsApps\Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe\winget.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1
    if ($w) { return $w.FullName }
    return $null
}

$vncOk = $false
if (-not $SkipVnc -and $VncPass) {
    Write-Host ''
    Write-Host '正在自動安裝與設定 UltraVNC 遠端控制伺服器…' -ForegroundColor Cyan
    try {
        $vncDir = Find-WinVnc
        if (-not $vncDir) {
            # 1) 優先用指定安裝檔或同資料夾內的 UltraVNC*.exe（離線／區網最快）
            $exePath = $null
            if ($VncInstaller) {
                if ($VncInstaller -match '^https?://') {
                    $exePath = Join-Path $env:TEMP 'uvnc_setup.exe'
                    Write-Host "  下載 UltraVNC 安裝檔：$VncInstaller"
                    Invoke-WebRequest -Uri $VncInstaller -OutFile $exePath -UseBasicParsing -TimeoutSec 600
                } elseif (Test-Path $VncInstaller) {
                    $exePath = $VncInstaller
                }
            }
            if (-not $exePath) {
                $localExe = Get-ChildItem -Path $PSScriptRoot -Filter 'UltraVNC*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($localExe) { $exePath = $localExe.FullName }
            }
            if ($exePath) {
                Write-Host "  使用安裝檔靜默安裝：$exePath"
                Start-Process $exePath -ArgumentList '/verysilent', '/norestart', '/components=ultravnc_server', '/tasks=installservice,startservice' -Wait | Out-Null
            } else {
                # 2) 自動透過 winget 安裝
                $wg = Find-Winget
                if ($wg) {
                    Write-Host '  透過 winget 自動下載並靜默安裝 UltraVNC Server…'
                    & $wg install --id uvncbvba.UltraVnc --exact --silent --accept-package-agreements --accept-source-agreements --override '/VERYSILENT /NORESTART /COMPONENTS=ultravnc_server /TASKS=installservice,startservice' | Out-Null
                } else {
                    throw '找不到 winget，且資料夾內也沒有 UltraVNC*.exe 安裝檔。'
                }
            }
            Start-Sleep -Seconds 3
            $vncDir = Find-WinVnc
        }
        if (-not $vncDir) { throw 'UltraVNC 安裝後找不到 winvnc.exe（請檢查網路或手動放入 UltraVNC*.exe）。' }

        # 確保 uvnc_service 服務已註冊
        $svc = 'uvnc_service'
        if (-not (Get-Service $svc -ErrorAction SilentlyContinue)) {
            Start-Process (Join-Path $vncDir 'winvnc.exe') -ArgumentList '-install' -Wait -NoNewWindow -ErrorAction SilentlyContinue | Out-Null
            Start-Sleep -Seconds 2
        }

        # 寫入 ultravnc.ini（自動加密密碼、隱藏工作列圖示、固定 5900 埠）
        Stop-Service $svc -ErrorAction SilentlyContinue
        $hexPw = ConvertTo-VncPassHex $VncPass
        $ini = "[ultravnc]`r`npasswd=$hexPw`r`n[admin]`r`nDisableTrayIcon=1`r`nAllowLoopback=1`r`nPortNumber=5900`r`nAutoPortSelect=0`r`n[poll]`r`nTurboMode=0`r`n"
        Set-Content -Path (Join-Path $vncDir 'ultravnc.ini') -Value $ini -Encoding ASCII
        # UltraVNC 1.8 起以服務執行時只讀 ProgramData 這份；沒有的話它會自己從安裝資料夾複製過去
        $shared = Join-Path $env:ProgramData 'UltraVNC\ultravnc.ini'
        if (Test-Path $shared) { Set-Content -Path $shared -Value $ini -Encoding ASCII }

        # 防火牆放行 5900
        if (-not (Get-NetFirewallRule -DisplayName 'PCWatch VNC' -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -DisplayName 'PCWatch VNC' -Direction Inbound -Protocol TCP -LocalPort 5900 -Action Allow -Profile Any | Out-Null
        }

        # 服務開機自啟＋失敗自動重啟
        & sc.exe config $svc start= auto | Out-Null
        & sc.exe failure $svc reset= 86400 actions= restart/60000/restart/60000/restart/60000 | Out-Null

        # 移除捷徑避免學生看到或誤動
        Get-ChildItem "$env:ProgramData\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*UltraVNC*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Get-ChildItem "$env:PUBLIC\Desktop" -Filter '*UltraVNC*' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

        Start-Service $svc -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
        $st = Get-Service $svc -ErrorAction SilentlyContinue
        if ($st -and $st.Status -eq 'Running') {
            $vncOk = $true
            Write-Host 'UltraVNC 遠端控制伺服器已自動安裝並啟動。' -ForegroundColor Green
        } else {
            Write-Host 'UltraVNC 已安裝，但服務尚未啟動，請稍後檢查 uvnc_service。' -ForegroundColor Yellow
        }
    } catch {
        Write-Host "UltraVNC 自動安裝未完成（PCWatch Agent 仍已正常安裝）：$($_.Exception.Message)" -ForegroundColor Yellow
    }
} elseif (-not $SkipVnc -and -not $VncPass) {
    Write-Host '（設定.txt 未包含 vncpass，已跳過 UltraVNC 安裝。請從看板重新下載 設定.txt 以啟用一鍵安裝 UltraVNC。）' -ForegroundColor Yellow
}

# ---------- 確認真的出現在看板上（不是只看檔案有沒有裝好） ----------
Write-Host ''
$extra = if ($vncOk) { '（含 UltraVNC 遠端控制）' } else { '' }
$seen = $null
if ($reachable) {
    Write-Host '正在確認這台有沒有出現在看板上，最多等 60 秒…' -ForegroundColor Cyan
    for ($i = 0; $i -lt 20 -and -not ($seen -and $seen.seen); $i++) {
        Start-Sleep -Seconds 3
        # 第一次啟動失敗就再試，不要乾等
        if ($i % 4 -eq 3 -and [string](Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue).State -ne 'Running') { Start-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
        try { $seen = Invoke-RestMethod -Uri "$Server/api/agent/seen?name=$([Uri]::EscapeDataString($env:COMPUTERNAME))" -Headers @{ 'X-Agent-Key' = $Key } -UseBasicParsing -TimeoutSec 5 }
        catch { $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch {}; if ($code -eq 401) { $seen = [pscustomobject]@{ bad = $true }; break }; if ($code -eq 404) { $seen = [pscustomobject]@{ old = $true }; break } }
    }
}
if ($seen -and $seen.seen) {
    Write-Host "安裝完成$extra，這台已經出現在看板上。" -ForegroundColor Green
    Write-Host "  名稱：$env:COMPUTERNAME　群組：$(if ($seen.group) { $seen.group } else { '未分組' })"
    Write-Host '  看板上找不到的話：群組要選「全部」，「只顯示在線」不要勾。'
    if ($seen.dup) { Write-Host "  注意：$($seen.dup)" -ForegroundColor Yellow }
} elseif ($seen -and $seen.old) {
    Write-Host "安裝完成$extra，但伺服器版本較舊，沒辦法確認這台有沒有出現，請到看板看。" -ForegroundColor Yellow
} else {
    Write-Host '檔案已經裝好，但這台還沒出現在看板上。' -ForegroundColor Red
    $rep = @("PCWatch 安裝檢查 $(Get-Date -Format 'yyyy-MM-dd HH:mm')", "電腦：$env:COMPUTERNAME", "伺服器：$Server")
    if (-not $reachable) { $rep += '原因：連不到伺服器。請檢查伺服器有沒有開、IP 對不對、防火牆或 VLAN 有沒有擋。' }
    elseif ($seen -and $seen.bad) { $rep += '原因：金鑰不對。請從看板重新下載學生安裝包。' }
    else {
        $p = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' }
        $ti = Get-ScheduledTaskInfo -TaskName $task -ErrorAction SilentlyContinue
        $rep += "程式執行中：$([bool]$p)", "排程狀態：$((Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue).State)，結果代碼：$(if ($ti) { '0x{0:X}' -f [int64]$ti.LastTaskResult })"
        try { $rep += "智慧應用程式控制：$((Get-MpComputerStatus -ErrorAction Stop).SmartAppControlState)" } catch {}
        try { $rep += "防毒：$((@(Get-CimInstance -Namespace root\SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop | ForEach-Object { $_.displayName })) -join '、')" } catch {}
        $rep += '紀錄最後幾行：'
        try { $rep += @(Get-Content -LiteralPath (Join-Path $dir 'agent.log') -Tail 12 -Encoding UTF8 -ErrorAction Stop) } catch { $rep += '（沒有紀錄檔，程式可能一啟動就被擋下）' }
    }
    $rep | ForEach-Object { Write-Host "  $_" }
    try { $rep -join "`r`n" | Set-Clipboard; Write-Host '以上內容已經複製，可以直接貼給管理員（不含金鑰）。' -ForegroundColor Yellow } catch {}
    Write-Host '程式仍會每隔一段時間自己重試。'
}
