# 模擬測試：看守（guard.ps1）和學生端的更新函式。Windows 專用的指令用假的代替，不會動到真的系統
param([string]$Url, [string]$Key, [string]$Ver)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$script:fail = 0
function Check($n, $ok) { if ($ok) { "ok - $n" } else { $script:fail++; "not ok - $n" } }
$tmp = Join-Path ([IO.Path]::GetTempPath()) "pcw-guard-$PID"
$env:ProgramData = $tmp; $env:COMPUTERNAME = 'TESTPC'
$B = Join-Path $tmp 'PCWatch'; $U = Join-Path $B 'upd'; $TD = Join-Path $tmp 'PCWatchTray'
$global:calls = @(); $global:agentAlive = $true
function global:Stop-ScheduledTask { param($TaskName, $ErrorAction) $global:calls += "stop $TaskName" }
function global:Start-ScheduledTask { param($TaskName, $ErrorAction) $global:calls += "start $TaskName" }
function global:Get-CimInstance { param($ClassName, $Filter, $ErrorAction) if ($global:agentAlive) { [pscustomobject]@{ ProcessId = 999999; CommandLine = 'powershell -File C:\ProgramData\PCWatch\agent.ps1' } } }
function global:Start-Sleep { param($Seconds, $Milliseconds) }
function New-Case([string]$srv = $Url, [string]$k = $Key) {
    if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
    New-Item -ItemType Directory -Force $U, (Join-Path $U 'old'), $TD | Out-Null
    Copy-Item (Join-Path $root 'agent/guard.ps1') $B
    Set-Content (Join-Path $B 'config.json') (@{ server = $srv; key = $k } | ConvertTo-Json) -Encoding UTF8
    'NEW' | Set-Content (Join-Path $B 'agent.ps1'); 'v2' | Set-Content (Join-Path $B 'version.txt'); 'NEWT' | Set-Content (Join-Path $TD 'tray.ps1')
    'OLD' | Set-Content (Join-Path $U 'old/agent.ps1'); 'v1' | Set-Content (Join-Path $U 'old/version.txt'); 'OLDT' | Set-Content (Join-Path $U 'old/tray.ps1')
    '{"ver":"v2","from":"v1","tries":0}' | Set-Content (Join-Path $U 'pending.json')
    $global:calls = @(); $global:agentAlive = $true
}
function Run-Guard($n = 1) { for ($i = 0; $i -lt $n; $i++) { & (Join-Path $B 'guard.ps1') } }
function T($p) { if (Test-Path $p) { (Get-Content $p -Raw).Trim() } else { '' } }

New-Case; Run-Guard 2
Check '更新後 2 次還沒連上：先不退' ((T "$B/agent.ps1") -eq 'NEW')
Run-Guard 1
Check '第 3 次還沒連上：換回舊版（主程式、版本、托盤）' ((T "$B/agent.ps1") -eq 'OLD' -and (T "$B/version.txt") -eq 'v1' -and (T "$TD/tray.ps1") -eq 'OLDT')
Check '記住壞的版本並重新啟動' ((T "$U/bad.json") -match '"ver":"v2"' -and -not (Test-Path "$U/pending.json") -and $calls[-1] -eq 'start PCWatch Agent')
New-Case 'http://127.0.0.1:9'; Run-Guard 10
Check '伺服器關著：不退' ((T "$B/agent.ps1") -eq 'NEW')
New-Case $Url 'wrong-key-wrong-key'; Run-Guard 10
Check '金鑰不對：不退' ((T "$B/agent.ps1") -eq 'NEW')
New-Case; 'v1' | Set-Content "$B/version.txt"; Run-Guard 1
Check '換到一半斷電：第一次先等' ((T "$B/agent.ps1") -eq 'NEW')
Run-Guard 1
Check '換到一半斷電：第二次退回' ((T "$B/agent.ps1") -eq 'OLD' -and (T "$U/bad.json") -match '中斷')
New-Case; Remove-Item "$B/agent.ps1"; Run-Guard 2
Check '主程式不見：退回' ((T "$B/agent.ps1") -eq 'OLD')
New-Case; Remove-Item "$U/old/agent.ps1"; Run-Guard 4
Check '沒有舊版可退：不動檔案' ((T "$B/agent.ps1") -eq 'NEW')

New-Case; Remove-Item "$U/pending.json"; 'aaa' | Set-Content "$U/beat.txt"; Run-Guard 3
Check '沒動靜不到 3 次：不重啟' ($calls.Count -eq 0)
Run-Guard 1
Check '沒動靜第 3 次：重啟' ($calls -contains 'start PCWatch Agent')
$global:calls = @(); Run-Guard 40
Check '一直卡住：6 小時內最多重啟 3 次' (@($calls | Where-Object { $_ -like 'start*' }).Count -eq 2)
New-Case; Remove-Item "$U/pending.json"; $script:n = 0
for ($i = 0; $i -lt 12; $i++) { "beat$i" | Set-Content "$U/beat.txt"; Run-Guard 1 }
Check '正常運作：不重啟' ($calls.Count -eq 0)
'busy 1' | Set-Content "$U/beat.txt"; Run-Guard 7
Check '正在下載安裝檔：放寬' ($calls.Count -eq 0)
New-Case; Remove-Item "$U/pending.json"; 'aaa' | Set-Content "$U/beat.txt"; $global:agentAlive = $false; Run-Guard 6
Check '主程式沒在跑：交給它自己的排程' ($calls.Count -eq 0)

# ---------- 學生端的更新函式（從 agent.ps1 取出來執行） ----------
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $root 'agent/agent.ps1'), [ref]$null, [ref]$null)
$want = 'Read-UpdJson', 'Set-Beat', 'Get-FileSha', 'Test-Script', 'Get-UpdFile', 'Get-Manifest', 'Update-Self', 'Confirm-Update', 'Get-UpdReport'
$fn = $ast.FindAll({ param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $want -contains $x.Name }, $true)
Check '找得到更新函式' ($fn.Count -eq $want.Count)
$code = ($fn | ForEach-Object { $_.Extent.Text }) -join "`n"
# 在另一個程序跑，因為成功時會 exit
$child = Join-Path $tmp 'child.ps1'
function Run-Update([string]$ver, [string]$srv, [string]$extra = '') {
    @"
`$Base = '$B'; `$UpdDir = '$U'; `$TrayFile = '$TD/tray.ps1'; `$Server = '$srv'; `$Key = '$Key'; `$AgentVer = 'v1'; `$script:jobs = @{}
`$script:updatedTo = ''; `$script:lastUpdateTry = [datetime]::MinValue; `$script:beatAt = [datetime]::MinValue; `$script:confirmed = `$false; `$script:guardOk = `$true
function Write-Log(`$t) { Write-Output "LOG `$t" }
function Stop-Tray { }
function Start-Process { Write-Output 'RESTART' }
function Start-Sleep { }
$code
$extra
Update-Self '$ver'
"@ | Set-Content $child -Encoding UTF8
    return ((& (Get-Process -Id $PID).Path -NoProfile -File $child) -join "`n")
}
function New-UpdCase { New-Case; Remove-Item "$U/pending.json"; Remove-Item "$U/old" -Recurse; 'v1' | Set-Content "$B/version.txt"; 'OLD' | Set-Content "$B/agent.ps1"; 'OLDT' | Set-Content "$TD/tray.ps1" }
New-Case; New-UpdCase; $o = Run-Update $Ver $Url
Check '正常更新：換上新版、留下舊版、記下待確認' ($o -match 'RESTART' -and (T "$B/version.txt") -like "$Ver*" -and (T "$U/old/agent.ps1") -eq 'OLD' -and (T "$TD/tray.ps1") -match 'PCWatch' -and (T "$U/pending.json") -match [regex]::Escape($Ver))
Check '換上的檔案和伺服器相同' ((Get-FileHash "$B/agent.ps1").Hash -eq (Get-FileHash (Join-Path $root 'agent/agent.ps1')).Hash)
New-UpdCase; $o = Run-Update $Ver $Url '$script:guardOk = $false'
Check '看守還沒準備好：不更新' ($o -notmatch 'RESTART' -and (T "$B/agent.ps1") -eq 'OLD' -and -not (Test-Path "$U/pending.json"))
$bads = @{ 'badsha' = '驗證失敗'; 'badsyntax' = '內容有錯'; 'cut' = '驗證失敗|更新失敗'; 'badver' = '版本' }
foreach ($m in $bads.Keys) {
    New-UpdCase; $o = Run-Update "x-$m" "$Url/__bad"
    Check "壞的更新（$m）：不換，保留舊版" ($o -notmatch 'RESTART' -and $o -match $bads[$m] -and (T "$B/agent.ps1") -eq 'OLD' -and (T "$B/version.txt") -eq 'v1' -and (T "$TD/tray.ps1") -eq 'OLDT' -and -not (Test-Path "$U/pending.json"))
}
New-UpdCase; "{`"ver`":`"$Ver`",`"why`":`"x`"}" | Set-Content "$U/bad.json"; $o = Run-Update $Ver $Url
Check '這台失敗過的版本：不再裝' ($o -notmatch 'RESTART' -and (T "$B/agent.ps1") -eq 'OLD')
New-UpdCase; $o = Run-Update $Ver $Url "function Copy-Item { param(`$LiteralPath, `$Destination, [switch]`$Force, `$ErrorAction) if (`$Destination -like '*version.txt' -and `$LiteralPath -like '*new*') { throw '硬碟滿了' }; Microsoft.PowerShell.Management\Copy-Item -LiteralPath `$LiteralPath -Destination `$Destination -Force }"
Check '換到一半失敗：立刻放回舊版' ((T "$B/agent.ps1") -eq 'OLD' -and (T "$B/version.txt") -eq 'v1' -and -not (Test-Path "$U/pending.json"))

# ---------- 遠端開機：真的送出去，看收到的內容 ----------
$fn = $ast.Find({ param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq 'Send-Wol' }, $true); Invoke-Expression $fn.Extent.Text
$myip = [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object { $_.GetIPProperties().UnicastAddresses } | ForEach-Object { $_.Address.ToString() } | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' -and $_ -notmatch '^(127|169\.254)\.' } | Select-Object -First 1
function Get-NetIPAddress { param($AddressFamily, $ErrorAction) [pscustomobject]@{ IPAddress = $myip; PrefixLength = 32 } }
$rx = $null; try { $rx = New-Object Net.Sockets.UdpClient (New-Object Net.IPEndPoint ([Net.IPAddress]::Parse($myip)), 9); $rx.Client.ReceiveTimeout = 3000 } catch { '略過 - 這台不准使用 9 號埠，沒有測開機訊號' }
if ($rx) {
    $o = Send-Wol @('00-11-22-33-44-55'); $ep = New-Object Net.IPEndPoint ([Net.IPAddress]::Any), 0
    $got = ''; try { $got = [BitConverter]::ToString($rx.Receive([ref]$ep)) -replace '-', '' } catch { $got = $_.Exception.Message }; $rx.Close()
    Check '開機訊號內容正確' ($got -eq ('F' * 12) + ('001122334455' * 16))
}
Remove-Item $tmp -Recurse -Force
if ($script:fail) { "失敗 $($script:fail) 項"; exit 1 }
