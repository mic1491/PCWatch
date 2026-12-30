# PCWatch 遠端控制：全自動安裝並強化 UltraVNC（學生端派送用）
# 用法：填好下方的 $VncPassword（與看板「安裝說明」頁的 VNC 密碼一致）後，
#       上傳到看板的「派送」，派送到已安裝 Agent 的學生電腦即可。
#       以 SYSTEM 身分自動透過 winget（或指定安裝檔）靜默安裝成服務、自動加密寫入密碼、
#       隱藏工作列圖示、開防火牆 5900、設定開機自啟與自動重啟。
#       （全新電腦直接用 agent\安裝.bat 即可一併自動安裝，不需另外跑這支。）

# ========== 設定（通常只需填這一行）==========
# 1) VNC 密碼（4～8 個半形英數字，請與看板「安裝說明」頁的 VNC 密碼一致）
#    腳本會自動用 VNC DES 加密寫入 ultravnc.ini，不需手動複製 ini。
$VncPassword = ''

# 2) （選填）UltraVNC 安裝檔網址或本機／網路芳鄰路徑。
#    留空時會自動透過 winget 下載並靜默安裝 UltraVNC Server（建議留空）。
#    若學生電腦沒連外網，可填內網網址或共享路徑，例如：
#    http://192.168.1.10/UltraVNC_1_4_36_X64_Setup.exe  或  \\server\share\UltraVNC_Setup.exe
$InstallerUrl = ''

# 3) （選填）進階自訂 ultravnc.ini。留空時由上方 $VncPassword 自動產生。
$IniContent = ''
# ============================================

$ErrorActionPreference = 'Stop'
$svc = 'uvnc_service'

function Say($m) { Write-Output $m }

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

# ---------- 安裝（如果還沒裝）----------
$dir = Find-WinVnc
if (-not $dir) {
    if ($InstallerUrl) {
        $exe = $InstallerUrl
        if ($InstallerUrl -match '^https?://') {
            Say "下載安裝檔：$InstallerUrl"
            $exe = Join-Path $env:TEMP 'uvnc_setup.exe'
            Invoke-WebRequest -Uri $InstallerUrl -OutFile $exe -UseBasicParsing -TimeoutSec 600
        }
        Say '安裝中（靜默安裝為服務）…'
        $p = Start-Process $exe -ArgumentList '/verysilent', '/norestart', '/components=ultravnc_server', '/tasks=installservice,startservice' -Wait -PassThru
        Say "安裝程式結束代碼 $($p.ExitCode)"
    } else {
        $wg = Find-Winget
        if (-not $wg) { throw '找不到 winget，且未設定 $InstallerUrl。請填入 $InstallerUrl 或先確認 Windows 已安裝 App Installer (winget)。' }
        Say '透過 winget 自動下載並靜默安裝 UltraVNC Server…'
        & $wg install --id uvncbvba.UltraVnc --exact --silent --accept-package-agreements --accept-source-agreements --override '/VERYSILENT /NORESTART /COMPONENTS=ultravnc_server /TASKS=installservice,startservice'
        Say "winget 結束代碼 $LASTEXITCODE"
    }
    Start-Sleep -Seconds 3
    $dir = Find-WinVnc
}
if (-not $dir) { throw '找不到 UltraVNC（winvnc.exe）。請檢查網路連線或設定 $InstallerUrl。' }
Say "UltraVNC 路徑：$dir"

# ---------- 確保 uvnc_service 已註冊 ----------
if (-not (Get-Service $svc -ErrorAction SilentlyContinue)) {
    Say '註冊 uvnc_service 服務…'
    Start-Process (Join-Path $dir 'winvnc.exe') -ArgumentList '-install' -Wait -NoNewWindow -ErrorAction SilentlyContinue | Out-Null
    Start-Sleep -Seconds 2
}

# ---------- 寫入設定（密碼、隱藏圖示、固定 5900 埠）----------
if (-not ($IniContent -and $IniContent.Trim()) -and $VncPassword) {
    $hexPw = ConvertTo-VncPassHex $VncPassword
    $IniContent = "[ultravnc]`r`npasswd=$hexPw`r`n[admin]`r`nDisableTrayIcon=1`r`nAllowLoopback=1`r`nPortNumber=5900`r`nAutoPortSelect=0`r`n[poll]`r`nTurboMode=0`r`n"
}
if ($IniContent -and $IniContent.Trim()) {
    Stop-Service $svc -ErrorAction SilentlyContinue
    Set-Content -Path (Join-Path $dir 'ultravnc.ini') -Value $IniContent -Encoding ASCII
    # UltraVNC 1.8 起以服務執行時只讀 ProgramData 這份；沒有的話它會自己從安裝資料夾複製過去
    $shared = Join-Path $env:ProgramData 'UltraVNC\ultravnc.ini'
    if (Test-Path $shared) { Set-Content -Path $shared -Value $IniContent -Encoding ASCII }
    Say '已寫入 ultravnc.ini（密碼已加密、隱藏工作列圖示）'
} else {
    Say '（未設定 $VncPassword 或 $IniContent，沿用既有 ultravnc.ini）'
}

# ---------- 防火牆放行 5900 ----------
if (-not (Get-NetFirewallRule -DisplayName 'PCWatch VNC' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'PCWatch VNC' -Direction Inbound -Protocol TCP -LocalPort 5900 -Action Allow -Profile Any | Out-Null
    Say '已開防火牆 5900'
}

# ---------- 服務強化：開機自動啟動、被停自動重開 ----------
& sc.exe config $svc start= auto | Out-Null
& sc.exe failure $svc reset= 86400 actions= restart/60000/restart/60000/restart/60000 | Out-Null
Say '已設定服務自動啟動與自動重啟'
Say '服務權限沿用系統預設（一般使用者無法停用/刪除服務）'

# ---------- 移除捷徑（學生看不到）----------
Get-ChildItem "$env:ProgramData\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*UltraVNC*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem "$env:PUBLIC\Desktop" -Filter '*UltraVNC*' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Say '已移除捷徑'

# ---------- 啟動服務 ----------
Start-Service $svc -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
$s = Get-Service $svc -ErrorAction SilentlyContinue
Say "完成。服務狀態：$($s.Status)"
if (-not $s -or $s.Status -ne 'Running') { Say '（服務沒有在執行，請檢查 ultravnc.ini 密碼或安裝是否完整）'; exit 1 }
