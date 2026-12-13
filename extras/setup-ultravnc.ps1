# PCWatch 遠端控制：自動安裝並強化 UltraVNC（學生端）
# 用法：改好下面兩個設定後，上傳到看板的「派送」，派送到要啟用遠端控制的電腦。
#       以 SYSTEM 身分執行，安裝成服務、不顯示工作列圖示、學生停不掉。
# 注意：這支腳本沒有在實機測過，UltraVNC 安裝參數可能因版本略有不同。
#       建議先在一台電腦跑過、確認遠端控制連得上，再派送到全校。

# ========== 設定（改這裡）==========
# 1) UltraVNC 安裝檔的網址。可以放學校網路芳鄰或內部網站，例如：
#    http://192.168.1.10/UltraVNC_1_4_36_X64_Setup.exe  或  \\server\share\UltraVNC_Setup.exe
#    留空的話，表示你已另外把安裝檔派送裝好，這支只做設定與強化。
$InstallerUrl = ''

# 2) ultravnc.ini 的內容。做法：先在一台電腦用 UltraVNC 介面設定好密碼、
#    勾選「Disable TrayIcon」，然後把它的 ultravnc.ini 內容整段貼進下面的引號之間。
#    （密碼在 ini 裡是加密過的 passwd=，貼現成的最保險，不用自己算。）
$IniContent = @'
[ultravnc]
passwd=
[admin]
DisableTrayIcon=1
'@
# ==================================

$ErrorActionPreference = 'Stop'
$svc = 'uvnc_service'
$dir = Join-Path ${env:ProgramFiles} 'uvnc bvba\UltraVNC'

function Say($m) { Write-Output $m }

# ---------- 安裝（如果還沒裝且有給網址）----------
$installed = Test-Path (Join-Path $dir 'winvnc.exe')
if (-not $installed -and $InstallerUrl) {
    Say "下載安裝檔：$InstallerUrl"
    $exe = Join-Path $env:TEMP 'uvnc_setup.exe'
    Invoke-WebRequest -Uri $InstallerUrl -OutFile $exe -UseBasicParsing -TimeoutSec 600
    Say '安裝中（安靜安裝為服務）…'
    # UltraVNC 是 Inno Setup，安靜安裝參數；元件/工作名稱可能因版本不同
    $p = Start-Process $exe -ArgumentList '/verysilent', '/norestart', '/components=ultravnc_server', '/tasks=installservice,startservice' -Wait -PassThru
    Say "安裝程式結束代碼 $($p.ExitCode)"
    Start-Sleep -Seconds 3
    $installed = Test-Path (Join-Path $dir 'winvnc.exe')
}
if (-not $installed) {
    if (-not (Test-Path (Join-Path $dir 'winvnc.exe'))) {
        # 有些版本裝在別的路徑，找找看
        $found = Get-ChildItem ${env:ProgramFiles}, ${env:ProgramFiles(x86)} -Recurse -Filter 'winvnc.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $dir = $found.DirectoryName } else { throw '找不到 UltraVNC（winvnc.exe）。請設定 $InstallerUrl，或先用派送把安裝檔裝好。' }
    }
}
Say "UltraVNC 路徑：$dir"

# ---------- 寫入設定（密碼、不顯示圖示）----------
if ($IniContent -and $IniContent.Trim()) {
    Stop-Service $svc -ErrorAction SilentlyContinue
    Set-Content -Path (Join-Path $dir 'ultravnc.ini') -Value $IniContent -Encoding ASCII
    Say '已寫入 ultravnc.ini'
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

# 讓一般使用者（學生）停不掉、改不了這個服務：只有 SYSTEM 和系統管理員能管
# D: 一般使用者(IU)只給查詢/啟動；SYSTEM(SY) 與 系統管理員(BA) 完整權限
& sc.exe sdset $svc 'D:(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)' | Out-Null
Say '已限制學生無法停用或刪除服務'

# ---------- 移除捷徑（學生看不到）----------
Get-ChildItem "${env:ProgramData}\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*UltraVNC*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem "$env:PUBLIC\Desktop" -Filter '*UltraVNC*' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Say '已移除捷徑'

# ---------- 啟動服務 ----------
Start-Service $svc -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
$s = Get-Service $svc -ErrorAction SilentlyContinue
Say "完成。服務狀態：$($s.Status)"
if ($s.Status -ne 'Running') { Say '（服務沒有在執行，請檢查 ultravnc.ini 的密碼是否正確、或安裝是否完整）'; exit 1 }
