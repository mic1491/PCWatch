# PCWatch 自我檢測（學生電腦端）
# 用法一：在電腦上以系統管理員開 PowerShell 執行
#   powershell -ExecutionPolicy Bypass -File .\selftest.ps1
# 用法二：上傳到看板「派送」，派送到電腦，結果會顯示在該電腦的「紀錄」分頁。
# 會檢查：設定、排程工作、程序、連不連得到伺服器、紀錄是否新、托盤、（有裝的話）UltraVNC。

$dir = Join-Path $env:ProgramData 'PCWatch'
$trayDir = Join-Path $env:ProgramData 'PCWatchTray'
$pass = 0; $fail = 0
function Check($name, $ok, $detail) {
    if ($ok) { Write-Output "[通過] $name"; $script:pass++ }
    else { Write-Output "[失敗] $name — $detail"; $script:fail++ }
}

Write-Output "===== PCWatch 自我檢測 $(Get-Date -Format 'yyyy-MM-dd HH:mm') 於 $env:COMPUTERNAME ====="

# 1. 設定檔
$cfg = $null
try { $cfg = Get-Content (Join-Path $dir 'config.json') -Raw | ConvertFrom-Json } catch {}
Check '設定檔 config.json' ($cfg -and $cfg.server -and $cfg.key) '找不到或缺少 server/key；請重跑安裝'

# 2. 排程工作存在且執行中
$t = Get-ScheduledTask -TaskName 'PCWatch Agent' -ErrorAction SilentlyContinue
$ti = if ($t) { Get-ScheduledTaskInfo -TaskName 'PCWatch Agent' -ErrorAction SilentlyContinue } else { $null }
Check '排程工作 PCWatch Agent' ($t -and $t.State -ne 'Disabled') '不存在或被停用'

# 3. 以 SYSTEM 執行
Check '以 SYSTEM 身分執行' ($t -and $t.Principal.UserId -match 'SYSTEM|S-1-5-18') "目前是 $($t.Principal.UserId)"

# 4. 程序真的在跑
$proc = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -EA SilentlyContinue | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' }
Check 'agent.ps1 程序執行中' ([bool]$proc) '沒看到程序（排程可能沒啟動，或剛好在重啟）'

# 5. 連得到伺服器
$reach = $false
if ($cfg -and $cfg.server) {
    try { Invoke-WebRequest -Uri "$($cfg.server.TrimEnd('/'))/" -UseBasicParsing -TimeoutSec 6 | Out-Null; $reach = $true } catch {}
}
Check "連得到伺服器 $($cfg.server)" $reach '連不上；檢查伺服器是否開著、IP、防火牆、VLAN'

# 6. 紀錄檔有在更新（最近 3 分鐘內）
$log = Join-Path $dir 'agent.log'
$fresh = (Test-Path $log) -and ((Get-Date) - (Get-Item $log).LastWriteTime).TotalMinutes -lt 3
Check 'agent.log 最近有更新' $fresh '紀錄太舊或不存在（程序可能卡住）'

# 7. 托盤工作
$tray = Get-ScheduledTask -TaskName 'PCWatch Tray' -ErrorAction SilentlyContinue
Check '托盤工作 PCWatch Tray' ([bool]$tray) '不存在（學生端圖示/求助/截圖會受影響）'

# 8. 鎖定工作（遠端鎖定要用）
Check '鎖定工作 PCWatch Lock' ([bool](Get-ScheduledTask -TaskName 'PCWatch Lock' -ErrorAction SilentlyContinue)) '不存在（遠端鎖定可能失效）'

# 9. UltraVNC（有裝才檢查）
$uvnc = Get-Service 'uvnc_service' -ErrorAction SilentlyContinue
if ($uvnc) {
    Check 'UltraVNC 服務執行中' ($uvnc.Status -eq 'Running') "目前狀態 $($uvnc.Status)"
    $fw = Get-NetFirewallRule -DisplayName 'PCWatch VNC' -ErrorAction SilentlyContinue
    Check 'VNC 防火牆 5900' ([bool]$fw) '沒有放行規則，遠端控制可能連不到'
} else {
    Write-Output '[略過] UltraVNC 未安裝（要遠端控制才需要，用 setup-ultravnc.ps1 安裝）'
}

# 10. 還原卡提醒
$restore = Get-CimInstance Win32_DiskDrive -EA SilentlyContinue | Where-Object { $_.Model -match 'EWF|restore|還原|Shadow' }
if ($restore) { Write-Output '[提醒] 偵測到疑似還原裝置；若有還原卡，安裝要在還原關閉時做，裝完再開回。' }

Write-Output "===== 結果：通過 $pass 項，失敗 $fail 項 ====="
if ($fail -gt 0) { Write-Output '有項目失敗，請看上面 [失敗] 的說明。' ; exit 1 }
Write-Output '全部通過，這台電腦狀態正常。'
