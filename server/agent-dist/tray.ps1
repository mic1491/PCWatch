# PCWatch 學生端托盤：右下角顯示管理圖示，提供「請求協助」，並顯示管理員傳來的訊息。
# 由排程工作在每個使用者登入時執行（以使用者身分，不是 SYSTEM）。
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

# Win32：前景視窗、閒置時間、列出可見視窗
$pcwinCs = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class PCWin {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUT p);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
    delegate bool EnumProc(IntPtr h, IntPtr p);
    [StructLayout(LayoutKind.Sequential)] struct LASTINPUT { public uint cbSize; public uint dwTime; }

    public static string Foreground() {
        var sb = new StringBuilder(512);
        GetWindowText(GetForegroundWindow(), sb, 512);
        return sb.ToString();
    }
    public static int IdleSeconds() {
        var li = new LASTINPUT(); li.cbSize = (uint)Marshal.SizeOf(li);
        if (!GetLastInputInfo(ref li)) return 0;
        return (int)((Environment.TickCount - li.dwTime) / 1000);
    }
    public static string[] Windows() {
        var list = new List<string>();
        EnumWindows((h, p) => {
            if (IsWindowVisible(h)) {
                var sb = new StringBuilder(512);
                if (GetWindowText(h, sb, 512) > 0) { var t = sb.ToString().Trim(); if (t.Length > 0) list.Add(t); }
            }
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
}
'@
try { Add-Type -TypeDefinition $pcwinCs } catch {}

# 同一個使用者只跑一份
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\PCWatchTray', [ref]$created)
if (-not $created) { exit }

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Inbox = Join-Path $Dir 'inbox'
$Msgs = Join-Path $Dir 'msgs'
$StatusFile = Join-Path $Dir 'status.json'
$Me = "$env:USERDOMAIN\$env:USERNAME"
$Alive = Join-Path $Inbox ('alive-' + ($env:USERNAME -replace '[^\w\-]', '_') + '.txt')
$Start = Get-Date
$script:shown = @{}
$script:busy = $false
$script:lastHelp = [datetime]::MinValue

function New-StatusIcon([System.Drawing.Color]$dot) {
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $dark = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 45, 53, 71))
    $screen = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 220, 228, 240))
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
$IconOff = New-StatusIcon ([System.Drawing.Color]::FromArgb(255, 150, 156, 168))

$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = $IconOff
$Owner1 = '這台電腦由 IT 部門管理'
$ni.Text = $Owner1
$ni.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
# 這幾行只是給人看的。不要設成停用，停用會變成灰色，看不清楚
$miTitle = New-Object System.Windows.Forms.ToolStripMenuItem $Owner1
$miTitle.Font = New-Object System.Drawing.Font $menu.Font, ([System.Drawing.FontStyle]::Bold)
$miStatus = New-Object System.Windows.Forms.ToolStripMenuItem '狀態：檢查中…'
# 版本由電腦端寫在 status.json：學生讀不到 ProgramData\PCWatch 裡的 version.txt
$miVer = New-Object System.Windows.Forms.ToolStripMenuItem 'PCWatch 版本：讀取中…'
$miDev = New-Object System.Windows.Forms.ToolStripMenuItem '開發：Matt@IT診療室'
$miHelp = New-Object System.Windows.Forms.ToolStripMenuItem '請求協助…'
[void]$menu.Items.Add($miTitle)
[void]$menu.Items.Add($miStatus)
[void]$menu.Items.Add($miVer)
[void]$menu.Items.Add($miDev)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($miHelp)
$ni.ContextMenuStrip = $menu

# 隱藏的置頂視窗，讓訊息框蓋在所有視窗上面
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false

function Show-HelpForm {
    if ($script:busy) { return }
    $wait = 60 - ((Get-Date) - $script:lastHelp).TotalSeconds
    if ($wait -gt 0) {
        $ni.ShowBalloonTip(4000, '請稍等', ('剛剛已經送出過了，請 {0} 秒後再試。' -f [math]::Ceiling($wait)), 'Info')
        return
    }
    $script:busy = $true
    $f = New-Object System.Windows.Forms.Form
    $f.Text = '請求協助'
    $f.StartPosition = 'CenterScreen'
    $f.TopMost = $true
    $f.FormBorderStyle = 'FixedDialog'
    $f.MaximizeBox = $false; $f.MinimizeBox = $false
    $f.ClientSize = New-Object System.Drawing.Size 380, 210
    $f.Font = New-Object System.Drawing.Font 'Microsoft JhengHei UI', 10

    $lb = New-Object System.Windows.Forms.Label
    $lb.Text = '遇到什麼問題？送出後管理員會在看板上看到。'
    $lb.SetBounds(14, 12, 352, 24)
    $tb = New-Object System.Windows.Forms.TextBox
    $tb.Multiline = $true
    $tb.MaxLength = 300
    $tb.SetBounds(14, 40, 352, 96)
    $err = New-Object System.Windows.Forms.Label
    $err.ForeColor = [System.Drawing.Color]::FromArgb(255, 200, 50, 50)
    $err.SetBounds(14, 140, 352, 22)
    $ok = New-Object System.Windows.Forms.Button
    $ok.Text = '送出'; $ok.SetBounds(196, 166, 80, 32)
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = '取消'; $cancel.SetBounds(286, 166, 80, 32)
    $cancel.DialogResult = 'Cancel'
    $f.CancelButton = $cancel
    $tb.add_TextChanged({ $err.Text = '' })
    $ok.add_Click({
        if (-not $tb.Text.Trim()) { $err.Text = '請先寫下遇到的問題。'; return }
        $f.DialogResult = 'OK'; $f.Close()
    })
    $f.Controls.AddRange(@($lb, $tb, $err, $ok, $cancel))

    if ($f.ShowDialog() -eq 'OK') {
        try {
            $name = 'help-{0}-{1}.json' -f [DateTime]::UtcNow.Ticks, ($env:USERNAME -replace '[^\w\-]', '_')
            @{ user = $Me; text = $tb.Text.Trim() } | ConvertTo-Json -Compress |
                Set-Content -Path (Join-Path $Inbox $name) -Encoding UTF8 -ErrorAction Stop
            $script:lastHelp = Get-Date
            $ni.ShowBalloonTip(5000, '已送出', '已經通知管理員，請稍候。', 'Info')
        } catch {
            $ni.ShowBalloonTip(5000, '送出失敗', '請直接告訴老師或管理員。', 'Warning')
        }
    }
    $f.Dispose()
    $script:busy = $false
}
$miHelp.add_Click({ Show-HelpForm })
$ni.add_DoubleClick({ Show-HelpForm })

# ---------- 截圖：電腦端在 shotreq 放請求，托盤截圖後存到 inbox ----------
$ShotReq = Join-Path $Dir 'shotreq'
$script:jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }

function Save-Screenshot($path, [int]$quality) {
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try { $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size) }
    catch { $g.Dispose(); $bmp.Dispose(); throw }   # 鎖定或登入畫面時截不到
    $g.Dispose()
    $ep = New-Object System.Drawing.Imaging.EncoderParameters 1
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [int64]$quality)
    $tmp = "$path.tmp"
    $bmp.Save($tmp, $script:jpegCodec, $ep)
    $bmp.Dispose()
    Move-Item -Path $tmp -Destination $path -Force
}

function Process-ShotRequests {
    if (-not (Test-Path $ShotReq)) { return }
    foreach ($r in @(Get-ChildItem $ShotReq -Filter '*.txt' -ErrorAction SilentlyContinue | Sort-Object Name)) {
        if ($r.LastWriteTime -lt (Get-Date).AddSeconds(-30)) { continue }  # 太舊的不理
        $cid = [IO.Path]::GetFileNameWithoutExtension($r.Name)
        $out = Join-Path $Inbox ("shot-$cid.jpg")
        try { Save-Screenshot $out 70 } catch { try { Set-Content -Path (Join-Path $Inbox "shot-$cid.err") -Value $_.Exception.Message -ErrorAction SilentlyContinue } catch {} }
    }
}

function Write-Activity {
    try {
        $fg = [PCWin]::Foreground()
        $idle = [PCWin]::IdleSeconds()
        $wins = @([PCWin]::Windows() | Select-Object -Unique -First 40)
        @{ fg = $fg; idle = $idle; wins = $wins } | ConvertTo-Json -Compress |
            Set-Content -Path (Join-Path $Inbox 'activity.json') -Encoding UTF8
    } catch {}
}

function Update-Tray {
    # 心跳：讓電腦端知道托盤在跑
    try { Set-Content -Path $Alive -Value (Get-Date).ToString('s') -ErrorAction Stop } catch {}
    Write-Activity
    Process-ShotRequests

    # 連線狀態
    $connected = $false
    try {
        $s = Get-Content $StatusFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($s.ver) { $miVer.Text = "PCWatch 版本：$($s.ver)"; $script:ver = [string]$s.ver }
        if ($s.connected -and ((Get-Date) - [datetime]$s.at).TotalSeconds -lt 40) { $connected = $true }
    } catch {}
    if ($connected) { $ni.Icon = $IconOk; $miStatus.Text = '狀態：已連線' }
    else { $ni.Icon = $IconOff; $miStatus.Text = '狀態：未連線' }
    $ni.Text = "$Owner1`n$($miStatus.Text)$(if ($script:ver) { "`nPCWatch $($script:ver)" })"   # 滑鼠移上去看到的，最多 63 個字

    # 管理員訊息
    if ($script:busy) { return }
    foreach ($m in @(Get-ChildItem $Msgs -Filter '*.json' -ErrorAction SilentlyContinue | Sort-Object Name)) {
        if ($script:shown.ContainsKey($m.Name) -or $m.LastWriteTime -lt $Start) { continue }
        $script:shown[$m.Name] = $true
        try { $text = (Get-Content $m.FullName -Raw -Encoding UTF8 | ConvertFrom-Json).text } catch { continue }
        if (-not $text) { continue }
        $script:busy = $true
        [void][System.Windows.Forms.MessageBox]::Show($owner, $text, '管理員訊息', 'OK', 'Information')
        $script:busy = $false
    }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.add_Tick({ Update-Tray })
$timer.Start()
Update-Tray
[System.Windows.Forms.Application]::Run()
$ni.Visible = $false
