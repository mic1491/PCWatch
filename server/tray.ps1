# PCWatch 伺服器托盤：右下角顯示伺服器狀態與在線台數，有新警示或伺服器停止時跳通知。
# 由 setup-server.ps1 設成你登入時自動執行。
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\PCWatchServerTray', [ref]$created)
if (-not $created) { exit }

$Base = Split-Path -Parent $MyInvocation.MyCommand.Path
$Port = 8787
try { $Port = [int](Get-Content (Join-Path $Base 'data\config.json') -Raw | ConvertFrom-Json).port } catch {}
if (-not $Port) { $Port = 8787 }
$script:url = "http://127.0.0.1:$Port"
$script:lanUrl = $script:url
$script:up = $null
$script:lastAt = $null

function New-StatusIcon([System.Drawing.Color]$dot) {
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $dark = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 36, 87, 214))
    $screen = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 225, 233, 250))
    $g.FillRectangle($dark, 1, 3, 28, 19)
    $g.FillRectangle($screen, 4, 6, 22, 13)
    $g.FillRectangle($dark, 12, 22, 6, 4)
    $g.FillRectangle($dark, 8, 26, 14, 3)
    $g.FillEllipse([System.Drawing.Brushes]::White, 17, 15, 15, 15)
    $g.FillEllipse((New-Object System.Drawing.SolidBrush $dot), 19, 17, 11, 11)
    $g.Dispose()
    return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}
$IconOk = New-StatusIcon ([System.Drawing.Color]::FromArgb(255, 31, 157, 85))
$IconWarn = New-StatusIcon ([System.Drawing.Color]::FromArgb(255, 217, 119, 6))
$IconBad = New-StatusIcon ([System.Drawing.Color]::FromArgb(255, 214, 69, 69))

$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = $IconBad
$ni.Text = 'PCWatch：檢查中…'
$ni.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miStatus = New-Object System.Windows.Forms.ToolStripMenuItem 'PCWatch：檢查中…'
$miStatus.Enabled = $false
$miOpen = New-Object System.Windows.Forms.ToolStripMenuItem '開啟看板'
$miOpen.Font = New-Object System.Drawing.Font $miOpen.Font, ([System.Drawing.FontStyle]::Bold)
$miCopy = New-Object System.Windows.Forms.ToolStripMenuItem '複製看板網址（給其他電腦用）'
$miRestart = New-Object System.Windows.Forms.ToolStripMenuItem '重新啟動伺服器'
$miExit = New-Object System.Windows.Forms.ToolStripMenuItem '關閉這個圖示（伺服器照常執行）'
$pcwVer = '—'
try { $vf = Join-Path $Base 'agent-dist\version.txt'; if (Test-Path $vf) { $pcwVer = ((Get-Content $vf -TotalCount 1) -join '').Trim() } } catch {}
$miVer = New-Object System.Windows.Forms.ToolStripMenuItem "PCWatch v$pcwVer · Matt@IT診療室"
$miVer.Enabled = $false
foreach ($i in @($miStatus, (New-Object System.Windows.Forms.ToolStripSeparator), $miOpen, $miCopy, $miRestart,
                 (New-Object System.Windows.Forms.ToolStripSeparator), $miVer, $miExit)) { [void]$menu.Items.Add($i) }
$ni.ContextMenuStrip = $menu

$miOpen.add_Click({ Start-Process $script:url })
$ni.add_DoubleClick({ Start-Process $script:url })
$ni.add_BalloonTipClicked({ Start-Process $script:url })
$miCopy.add_Click({
    [System.Windows.Forms.Clipboard]::SetText($script:lanUrl)
    $ni.ShowBalloonTip(3000, '已複製', $script:lanUrl, 'Info')
})
$miRestart.add_Click({
    # 伺服器以 SYSTEM 執行，重新啟動需要系統管理員權限（會跳 UAC）
    $cmd = "Stop-ScheduledTask -TaskName 'PCWatch Server'; Start-Sleep -Seconds 2; Start-ScheduledTask -TaskName 'PCWatch Server'"
    try {
        Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cmd -ErrorAction Stop
        $ni.ShowBalloonTip(3000, 'PCWatch', '正在重新啟動伺服器…', 'Info')
    } catch {}
})
$miExit.add_Click({ $ni.Visible = $false; [System.Windows.Forms.Application]::Exit() })

function Set-TipText($t) {
    if ($t.Length -gt 63) { $t = $t.Substring(0, 62) + '…' }   # 托盤提示最多 63 字
    $ni.Text = $t
}

function Update-Status {
    try {
        $s = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/local/status" -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
        if ($script:up -eq $false) { $ni.ShowBalloonTip(5000, 'PCWatch', '伺服器恢復正常。', 'Info') }
        $script:up = $true
        if ($s.urls -and @($s.urls).Count) { $script:lanUrl = @($s.urls)[0] }

        $text = "PCWatch：在線 $($s.online) / $($s.total) 台"
        if ($s.unacked) { $text += "，未讀警示 $($s.unacked)" }
        $miStatus.Text = $text
        Set-TipText $text
        $ni.Icon = $(if ($s.unacked) { $IconWarn } else { $IconOk })

        # 新警示跳通知（第一次啟動時不跳舊的）
        if ($s.latest) {
            if ($null -ne $script:lastAt -and $s.latest.at -gt $script:lastAt -and -not $s.latest.acked) {
                $title = switch ($s.latest.kind) { 'help' { '學生請求協助' } 'blacklist' { '黑名單程式' } 'tray' { '學生關閉了托盤' } default { 'PCWatch' } }
                $ni.ShowBalloonTip(8000, $title, [string]$s.latest.text, 'Warning')
            }
            $script:lastAt = $s.latest.at
        } elseif ($null -eq $script:lastAt) { $script:lastAt = 0 }
    } catch {
        if ($script:up -eq $true) { $ni.ShowBalloonTip(8000, 'PCWatch 伺服器沒有回應', '學生電腦現在無法回報。可以按右鍵「重新啟動伺服器」。', 'Error') }
        $script:up = $false
        $ni.Icon = $IconBad
        $miStatus.Text = 'PCWatch：伺服器沒有回應'
        Set-TipText 'PCWatch：伺服器沒有回應'
    }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({ Update-Status })
$timer.Start()
Update-Status
[System.Windows.Forms.Application]::Run()
$ni.Visible = $false
