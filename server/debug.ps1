# PCWatch 除錯：收集這台電腦的安裝狀況，傳回看板。不修改設定，不傳金鑰；主程式沒在跑時會試著啟動它
& {
    $post = '__POST__'
    $ErrorActionPreference = 'Continue'; $ProgressPreference = 'SilentlyContinue'
    $o = New-Object Collections.ArrayList
    $add = { param($k, $v) $t = "${k}：$v"; [void]$o.Add($t); Write-Host "  $t" }
    $try = { param($k, $f) try { & $add $k (& $f) } catch { & $add $k "讀不到（$($_.Exception.Message)）" } }
    Write-Host 'PCWatch 除錯，檢查中，約需 1 分鐘…' -ForegroundColor Cyan
    $dir = Join-Path $env:ProgramData 'PCWatch'
    & $add '電腦名稱' $env:COMPUTERNAME
    $admin = $false; try { $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch {}
    & $add '用系統管理員執行' $(if ($admin) { '是' } else { '不是（很多項目會讀不到，請用「終端機（系統管理員）」再執行一次）' })
    & $try 'Windows' { $v = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'; "$((Get-CimInstance Win32_OperatingSystem).Caption) $($v.DisplayVersion) $($v.CurrentBuild).$($v.UBR)" }
    & $add 'PowerShell' "$($PSVersionTable.PSVersion)，語言模式 $($ExecutionContext.SessionState.LanguageMode)"
    & $try '現在時間' { Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz' }
    & $try '型號' { $c = Get-CimInstance Win32_ComputerSystem; "$($c.Manufacturer) $($c.Model)" }
    & $try '內網 IP' { (@(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notmatch '^(127|169\.254)\.' } | ForEach-Object { "$($_.IPAddress)（$($_.InterfaceAlias)）" })) -join '、' }
    # 識別碼算法要和 agent.ps1 的 Get-MachineId 一樣
    $uuid = ''; try { $uuid = (Get-CimInstance Win32_ComputerSystemProduct).UUID } catch {}
    $mac = ''; try { $mac = (Get-NetAdapter -Physical -ErrorAction Stop | Sort-Object MacAddress | Select-Object -First 1).MacAddress } catch {}
    & $add '主機板編號' $uuid; & $add '第一張網卡' $mac
    try {
        $raw = "$uuid|$mac|"; if (-not $uuid -and -not $mac) { $raw = $env:COMPUTERNAME }
        $id = ([BitConverter]::ToString([Security.Cryptography.SHA1]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($raw))) -replace '-', '').Substring(0, 20).ToLower()
        & $add '識別碼' $id
    } catch { & $add '識別碼' "算不出來（$($_.Exception.Message)）" }

    & $add '安裝資料夾' $(if (Test-Path $dir) { '有' } else { '沒有（還沒安裝成功）' })
    & $try 'agent 版本' { (Get-Content (Join-Path $dir 'version.txt') -TotalCount 1 -ErrorAction Stop) }
    $cfg = $null; try { $cfg = Get-Content (Join-Path $dir 'config.json') -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json } catch { & $add '設定檔' "讀不到（$($_.Exception.Message)）" }
    if ($cfg) {
        & $add '設定的伺服器' $cfg.server
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; if ($cfg.server -like 'https:*') { [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true } } } catch {}
        try { $r = Invoke-RestMethod -Uri "$(([string]$cfg.server).TrimEnd('/'))/api/agent/seen?name=$env:COMPUTERNAME" -Headers @{ 'X-Agent-Key' = [string]$cfg.key } -UseBasicParsing -TimeoutSec 10 -ErrorAction Stop; & $add '用這個設定連伺服器' "成功，金鑰正確，看板上$(if ($r.seen) { '有' } else { '沒有' })這個名稱" }
        catch { $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch {}; & $add '用這個設定連伺服器' $(if ($code -eq 401) { '金鑰不對，請重新下載安裝包' } else { "失敗（$($_.Exception.Message)）" }) }
    }
    foreach ($t in 'PCWatch Agent', 'PCWatch Tray') { & $try "排程 $t" { $x = Get-ScheduledTask -TaskName $t -ErrorAction Stop; $i = Get-ScheduledTaskInfo -TaskName $t; "$($x.State)，上次執行 $($i.LastRunTime)，結果 0x{0:X}" -f [int64]$i.LastTaskResult } }
    $run = @(); try { $run = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PCWatch\agent.ps1*' }) } catch {}
    & $add 'agent 執行中' $(if ($run.Count) { "是，$($run.Count) 個，從 $($run[0].CreationDate) 開始" } else { '否' })
    & $try '智慧應用程式控制' { (Get-MpComputerStatus -ErrorAction Stop).SmartAppControlState }
    & $try '防毒' { (@(Get-CimInstance -Namespace root\SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop | ForEach-Object { $_.displayName })) -join '、' }
    & $try '防毒最近擋下的 PCWatch 檔案' { $h = @(Get-MpThreatDetection -ErrorAction Stop | Where-Object { "$($_.Resources)" -match 'PCWatch' } | Select-Object -First 3 | ForEach-Object { $d = $_; $n = ''; try { $n = (Get-MpThreat -ErrorAction Stop | Where-Object { $_.ThreatID -eq $d.ThreatID } | Select-Object -First 1).ThreatName } catch {}; "$($d.InitialDetectionTime) $n $($d.Resources)" }); if ($h.Count) { $h -join '；' } else { '沒有' } }
    # 裝了但沒在跑：請 Windows 啟動它，再看有沒有活著
    if ($admin -and -not $run.Count -and (Test-Path (Join-Path $dir 'agent.ps1'))) {
        & $try '重新啟動 agent' {
            Start-ScheduledTask -TaskName 'PCWatch Agent' -ErrorAction Stop; Start-Sleep -Seconds 25
            $s = Get-ScheduledTask -TaskName 'PCWatch Agent'; $i = Get-ScheduledTaskInfo -TaskName 'PCWatch Agent'
            if ([string]$s.State -eq 'Running') { '成功，25 秒後仍在執行' } else { '又停了，結果 0x{0:X}' -f [int64]$i.LastTaskResult }
        }
    }
    & $try '啟動失敗的紀錄' { $e = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1026; StartTime = (Get-Date).AddDays(-2) } -MaxEvents 200 -ErrorAction Stop | Where-Object { $_.Message -match 'powershell' } | Select-Object -First 3 | ForEach-Object { "$($_.TimeCreated) $(($_.Message -replace '\s+', ' ').Substring(0, [math]::Min(300, $_.Message.Length / 2)))" }); if ($e.Count) { $e -join "`n" } else { '沒有' } }
    & $try '上次開機' { $b = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime; "$($b.ToString('yyyy-MM-dd HH:mm'))，已開機 $([math]::Round(((Get-Date) - $b).TotalHours, 1)) 小時" }
    # 0xC0000142：看是只有 PCWatch 這樣，還是這台所有背景工作都這樣
    & $try '其他也以 0xC0000142 失敗的排程' { $f = @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -notlike 'PCWatch*' } | ForEach-Object { $i = $_ | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue; if ($i -and [int64]$i.LastTaskResult -in 3221225794, -1073741502) { "$($_.TaskName)（$($i.LastRunTime.ToString('MM-dd HH:mm'))）" } }); if ($f.Count) { "$($f.Count) 個：$(@($f | Select-Object -First 8) -join '、')" } else { '沒有' } }
    & $try '背景程式最多的' { $p = @(Get-CimInstance Win32_Process -Filter 'SessionId=0'); "共 $($p.Count) 個：" + (@($p | Group-Object Name | Sort-Object Count -Descending | Select-Object -First 6 | ForEach-Object { "$($_.Name)×$($_.Count)" }) -join '、') }
    & $try '背景視窗記憶體設定' { [regex]::Match((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\SubSystems').Windows, 'SharedSection=[\d,]+').Value }
    if ($admin) {
        foreach ($c in @(@('cmd', "$env:SystemRoot\System32\cmd.exe", '/c exit 7'), @('PowerShell', 'powershell.exe', '-NoProfile -Command exit 7'), @('PowerShell 隱藏視窗', 'powershell.exe', '-NoProfile -WindowStyle Hidden -Command exit 7'))) {
            & $try "用系統帳號測試 $($c[0])" {
                $n = 'PCWatch Debug Test'
                try {
                    Register-ScheduledTask -TaskName $n -Force -ErrorAction Stop -Action (New-ScheduledTaskAction -Execute $c[1] -Argument $c[2]) -Principal (New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest) | Out-Null
                    Start-ScheduledTask -TaskName $n -ErrorAction Stop
                    for ($k = 0; $k -lt 12; $k++) { Start-Sleep -Seconds 1; if ([string](Get-ScheduledTask -TaskName $n).State -ne 'Running') { break } }
                    $x = [int64](Get-ScheduledTaskInfo -TaskName $n).LastTaskResult; if ($x -eq 7) { '正常' } else { '失敗，結果 0x{0:X}' -f $x }
                } finally { Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction SilentlyContinue }
            }
        }
    }
    [void]$o.Add('--- agent.log 最後 40 行 ---')
    try { foreach ($l in @(Get-Content (Join-Path $dir 'agent.log') -Tail 40 -Encoding UTF8 -ErrorAction Stop)) { [void]$o.Add($l) } } catch { [void]$o.Add("讀不到（$($_.Exception.Message)）") }
    $txt = $o -join "`n"; if ($cfg -and $cfg.key) { $txt = $txt.Replace([string]$cfg.key, '（金鑰已遮住）') }
    try {
        $b = @{ name = $env:COMPUTERNAME; id = $id; text = $txt } | ConvertTo-Json -Compress
        Invoke-RestMethod -Uri $post -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($b)) -ContentType 'application/json; charset=utf-8' -UseBasicParsing -TimeoutSec 20 -ErrorAction Stop | Out-Null
        Write-Host '已傳回看板，到「除錯」頁就看得到。' -ForegroundColor Green
    } catch {
        Write-Host "傳不回看板（$($_.Exception.Message)）" -ForegroundColor Red
        try { $txt | Set-Clipboard; Write-Host '內容已經複製，請直接貼給管理員。' -ForegroundColor Yellow } catch {}
    }
}
