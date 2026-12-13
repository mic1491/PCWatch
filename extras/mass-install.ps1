# PCWatch 大量遠端安裝（工作群組用）
# 從你（管理員）的電腦執行，逐台把 agent 裝到清單上的電腦。
# 需要：目標電腦在「還原關閉/維護模式」、開著檔案分享、有共同的本機管理員帳密，
#       且已設 LocalAccountTokenFilterPolicy=1（見 README）。
#
# 用法：
#   1. 先把 agent 資料夾（含你下載好的「設定.txt」）放在這支腳本旁邊。
#   2. 準備一份電腦清單 computers.txt，一行一台（電腦名或 IP）。
#   3. 以系統管理員開 PowerShell，執行：
#      powershell -ExecutionPolicy Bypass -File .\mass-install.ps1 -ListFile .\computers.txt -User Administrator
#
# 注意：這支腳本沒有在實機環境測過，請先拿一兩台試，確認看板上出現，再整批跑。

param(
    [string]$ListFile = '.\computers.txt',
    [string]$User = 'Administrator',
    [string]$AgentDir = ''
)
$ErrorActionPreference = 'Stop'

if (-not $AgentDir) { $AgentDir = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) '..\agent' }
$AgentDir = (Resolve-Path $AgentDir).Path
if (-not (Test-Path (Join-Path $AgentDir 'install.ps1'))) { Write-Host "找不到 agent 資料夾（$AgentDir）" -ForegroundColor Red; exit 1 }
if (-not (Test-Path (Join-Path $AgentDir '設定.txt'))) { Write-Host '警告：agent 資料夾裡沒有「設定.txt」，裝上去的電腦會不知道伺服器位址。請先從看板下載設定.txt 放進去。' -ForegroundColor Yellow }
if (-not (Test-Path $ListFile)) { Write-Host "找不到電腦清單 $ListFile" -ForegroundColor Red; exit 1 }

$targets = Get-Content $ListFile | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') }
Write-Host "共 $($targets.Count) 台。請輸入目標電腦的管理員（$User）密碼：" -ForegroundColor Cyan
$sec = Read-Host -AsSecureString
$pass = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))

$ok = 0; $fail = 0
foreach ($t in $targets) {
    Write-Host "`n=== $t ===" -ForegroundColor White
    try {
        if (-not (Test-Connection -ComputerName $t -Count 1 -Quiet)) { throw 'ping 不到（關機或離線）' }
        $acct = "$t\$User"
        # 連上系統磁碟分享並複製檔案
        & net use "\\$t\C`$" /user:$acct $pass 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '連不上 C$ 分享（檢查帳密、檔案分享、LocalAccountTokenFilterPolicy）' }
        $dest = "\\$t\C`$\Windows\Temp\PCWatchSetup"
        if (Test-Path $dest) { Remove-Item $dest -Recurse -Force -ErrorAction SilentlyContinue }
        New-Item -ItemType Directory -Force -Path $dest | Out-Null
        Copy-Item (Join-Path $AgentDir '*') -Destination $dest -Recurse -Force
        # 遠端建立一次性排程，以 SYSTEM 執行安裝，然後馬上跑、跑完刪掉
        $tr = 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\Windows\Temp\PCWatchSetup\install.ps1'
        & schtasks /S $t /U $acct /P $pass /Create /TN PCWatchSetup /SC ONCE /ST 23:59 /RU SYSTEM /RL HIGHEST /TR $tr /F 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '建立遠端排程失敗' }
        & schtasks /S $t /U $acct /P $pass /Run /TN PCWatchSetup 2>&1 | Out-Null
        Start-Sleep -Seconds 8
        & schtasks /S $t /U $acct /P $pass /Delete /TN PCWatchSetup /F 2>&1 | Out-Null
        & net use "\\$t\C`$" /delete 2>&1 | Out-Null
        Write-Host '  已送出安裝，幾秒後看看板有沒有出現這台。' -ForegroundColor Green
        $ok++
    } catch {
        Write-Host "  失敗：$($_.Exception.Message)" -ForegroundColor Red
        & net use "\\$t\C`$" /delete 2>&1 | Out-Null
        $fail++
    }
}
Write-Host "`n完成：成功送出 $ok 台，失敗 $fail 台。" -ForegroundColor Cyan
Write-Host '提醒：有還原卡的電腦，確認看板上都出現後，記得把還原開回去。' -ForegroundColor Yellow
