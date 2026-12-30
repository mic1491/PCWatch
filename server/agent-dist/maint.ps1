# PCWatch 維護功能：標準設定、桌面、清潔、更新、Office
# 由 agent.ps1 的單次工作程序在需要時向伺服器下載並載入，不常駐。
$MaintDir = Join-Path $Base 'maint'
$BackupFile = Join-Path $MaintDir 'profile-backup.json'
$SysDrive = if ($env:SystemDrive) { $env:SystemDrive } else { 'C:' }

# ---------- 登錄檔、電源（包一層，方便測試） ----------
function Reg-Get($path, $name) {
    $p = "Registry::$path"
    if (-not (Test-Path -LiteralPath $p)) { return @{ had = $false } }
    $k = Get-Item -LiteralPath $p
    if (@($k.GetValueNames()) -notcontains $name) { return @{ had = $false } }
    return @{ had = $true; val = $k.GetValue($name, $null, 'DoNotExpandEnvironmentNames'); type = [string]$k.GetValueKind($name) }
}
function Reg-Set($path, $name, $val, $type) {
    $p = "Registry::$path"
    # 已存在的機碼不能再用 New-Item -Force，會把裡面清空
    if (-not (Test-Path -LiteralPath $p)) { New-Item -Path $p -Force -ErrorAction Stop | Out-Null }
    New-ItemProperty -LiteralPath $p -Name $name -Value $val -PropertyType $type -Force -ErrorAction Stop | Out-Null
}
function Reg-Del($path, $name) {
    $p = "Registry::$path"
    if ((Reg-Get $path $name).had) { Remove-ItemProperty -LiteralPath $p -Name $name -Force -ErrorAction Stop }
}
function Reg-Names($path) {
    $p = "Registry::$path"
    if (-not (Test-Path -LiteralPath $p)) { return @() }
    return @((Get-Item -LiteralPath $p).GetValueNames() | Where-Object { $_ })
}
# 電源設定：只看插電時的值。輸出是中文或英文都一樣，所以只抓最後兩個十六進位數字（插電、電池）
function Pwr-Get($sub, $set) {
    $t = (& powercfg.exe /query SCHEME_CURRENT $sub $set 2>$null) -join "`n"
    $h = [regex]::Matches($t, '0x([0-9a-fA-F]{8})')
    if ($h.Count -lt 2) { return @{ had = $false } }
    return @{ had = $true; val = [Convert]::ToInt64($h[$h.Count - 2].Groups[1].Value, 16) }
}
function Pwr-Set($sub, $set, $val) {
    & powercfg.exe /setacvalueindex SCHEME_CURRENT $sub $set $val | Out-Null
    if ($LASTEXITCODE) { throw "電源設定失敗（$LASTEXITCODE）" }
    & powercfg.exe /setactive SCHEME_CURRENT | Out-Null
}

# ---------- 使用者 ----------
function Test-Hive($sid) { return (Test-Path -LiteralPath "Registry::HKEY_USERS\$sid\Software") }   # 有登入才會載入
function Get-Profiles {
    foreach ($k in @(Get-ChildItem -LiteralPath 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList' -ErrorAction SilentlyContinue)) {
        $sid = $k.PSChildName
        if ($sid -notmatch '^S-1-(5-21|12-1)-[\d-]+$') { continue }
        $dir = [Environment]::ExpandEnvironmentVariables([string]$k.GetValue('ProfileImagePath'))
        if ($dir -and (Test-Path -LiteralPath $dir)) { @{ sid = $sid; dir = $dir; user = (Split-Path -Leaf $dir); loaded = (Test-Hive $sid) } }
    }
}
function Get-DesktopDir($u) {
    $v = Reg-Get "HKEY_USERS\$($u.sid)\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders" 'Desktop'
    $d = if ($v.had) { ([string]$v.val) -replace '(?i)%USERPROFILE%', $u.dir.Replace('$', '$$') } else { Join-Path $u.dir 'Desktop' }
    return $d
}
function Get-PublicDesktop { return [Environment]::GetFolderPath('CommonDesktopDirectory') }

# 路徑上任何一層是捷徑資料夾就不碰，避免被引到別的地方
function Test-SafeDir([string]$p) {
    if (-not $p -or -not (Test-Path -LiteralPath $p -PathType Container)) { return $false }
    $d = New-Object IO.DirectoryInfo $p
    while ($d) {
        if ($d.Parent -and ($d.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        $d = $d.Parent
    }
    return $true
}

# ---------- 標準設定 ----------
function Get-StartupItems {
    $sa = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved'
    $run = 'Software\Microsoft\Windows\CurrentVersion\Run'
    $src = @(
        @{ run = "HKEY_LOCAL_MACHINE\$run"; ap = "HKEY_LOCAL_MACHINE\$sa\Run" },
        @{ run = 'HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'; ap = "HKEY_LOCAL_MACHINE\$sa\Run32" }
    )
    foreach ($u in @(Get-Profiles | Where-Object { $_.loaded })) { $src += @{ run = "HKEY_USERS\$($u.sid)\$run"; ap = "HKEY_USERS\$($u.sid)\$sa\Run" } }
    foreach ($s in $src) { foreach ($n in @(Reg-Names $s.run)) { @{ n = $n; ap = $s.ap; key = $n } } }
    $dirs = @(@{ d = [Environment]::GetFolderPath('CommonStartup'); ap = "HKEY_LOCAL_MACHINE\$sa\StartupFolder" })
    foreach ($u in @(Get-Profiles | Where-Object { $_.loaded })) { $dirs += @{ d = (Join-Path $u.dir 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup'); ap = "HKEY_USERS\$($u.sid)\$sa\StartupFolder" } }
    foreach ($s in $dirs) {
        if (-not $s.d) { continue }
        foreach ($f in @(Get-ChildItem -LiteralPath $s.d -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' })) { @{ n = $f.BaseName; ap = $s.ap; key = $f.Name } }
    }
}
function Test-Joined {
    try { if ((Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).PartOfDomain) { return $true } } catch {}
    return @(Get-ChildItem -LiteralPath 'Registry::HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\CloudDomainJoin\JoinInfo' -ErrorAction SilentlyContinue).Count -gt 0
}

# 把一份標準設定展開成一筆一筆的項目。k = 屬於哪個大項；note = 這台無法套用的原因
function Get-Wanted($set) {
    $out = New-Object Collections.ArrayList
    $R = { param($k, $path, $name, $val, $type) [void]$out.Add(@{ k = $k; t = 'reg'; path = $path; name = $name; val = $val; type = $type }) }
    $hives = @(Get-Profiles | Where-Object { $_.loaded })
    if ($set.noSleep) {
        foreach ($x in @(@('SUB_SLEEP', 'STANDBYIDLE'), @('SUB_SLEEP', 'HIBERNATEIDLE'), @('SUB_VIDEO', 'VIDEOIDLE'))) { [void]$out.Add(@{ k = 'noSleep'; t = 'pwr'; path = $x[0]; name = $x[1]; val = 0 }) }
    }
    if ($set.fastBoot) { & $R 'fastBoot' 'HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Session Manager\Power' 'HiberbootEnabled' 0 'DWord' }
    if ($set.ads) {
        & $R 'ads' 'HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Microsoft\Windows\CloudContent' 'DisableWindowsConsumerFeatures' 1 'DWord'
        foreach ($u in $hives) {
            $c = "HKEY_USERS\$($u.sid)\Software\Microsoft\Windows\CurrentVersion"
            foreach ($n in 'SilentInstalledAppsEnabled', 'SystemPaneSuggestionsEnabled', 'SoftLandingEnabled', 'SubscribedContent-310093Enabled', 'SubscribedContent-338388Enabled', 'SubscribedContent-338389Enabled', 'SubscribedContent-338393Enabled', 'SubscribedContent-353694Enabled', 'SubscribedContent-353696Enabled') { & $R 'ads' "$c\ContentDeliveryManager" $n 0 'DWord' }
            & $R 'ads' "$c\AdvertisingInfo" 'Enabled' 0 'DWord'
        }
    }
    if ($set.wallpaper) {
        $w = $set.wallpaper
        $file = Join-Path $env:SystemRoot ('Web\PCWatch\' + ([string]$w.sha).Substring(0, 12) + '.' + $w.ext)
        [void]$out.Add(@{ k = 'wallpaper'; t = 'file'; path = $file; name = ''; val = [string]$w.sha; fid = [string]$w.fid })
        if (-not $hives.Count) { [void]$out.Add(@{ k = 'wallpaper'; t = 'na'; soft = $true; note = '要等學生登入後才會套用' }) }
        foreach ($u in $hives) {
            $c = "HKEY_USERS\$($u.sid)\Software\Microsoft\Windows\CurrentVersion\Policies\System"
            & $R 'wallpaper' $c 'Wallpaper' $file 'String'
            & $R 'wallpaper' $c 'WallpaperStyle' '10' 'String'
        }
    }
    if ($set.home) {
        if (Test-Joined) {
            foreach ($b in 'Google\Chrome', 'Microsoft\Edge') {
                $c = "HKEY_LOCAL_MACHINE\SOFTWARE\Policies\$b"
                & $R 'home' $c 'HomepageLocation' ([string]$set.home) 'String'
                & $R 'home' $c 'HomepageIsNewTabPage' 0 'DWord'
                & $R 'home' $c 'ShowHomeButton' 1 'DWord'
                & $R 'home' $c 'RestoreOnStartup' 4 'DWord'
                & $R 'home' "$c\RestoreOnStartupURLs" '1' ([string]$set.home) 'String'
            }
        } else { [void]$out.Add(@{ k = 'home'; t = 'na'; note = '這台沒有加入網域，Chrome 和 Edge 會忽略這項，請改用桌面捷徑' }) }
    }
    $pats = @($set.startup | Where-Object { $_ })
    if ($pats.Count) {
        foreach ($i in @(Get-StartupItems)) {
            foreach ($p in $pats) {
                if ($i.n -like $p) { [void]$out.Add(@{ k = 'startup'; t = 'reg'; path = $i.ap; name = $i.key; val = [byte[]](3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0); type = 'Binary'; sa = $true }); break }
            }
        }
    }
    foreach ($i in @($set.icons | Where-Object { $_ })) {
        $ext = if ($i.target -match '^https?://') { '.url' } else { '.lnk' }
        $n = ([string]$i.name) -replace '[\\/:*?"<>|]', '_'
        [void]$out.Add(@{ k = 'icons'; t = 'lnk'; path = (Join-Path (Get-PublicDesktop) "$n$ext"); name = $n; val = [string]$i.target })
    }
    return $out
}

function Test-Entry($e) {
    switch ($e.t) {
        'reg' {
            $c = Reg-Get $e.path $e.name
            if (-not $c.had) { return $false }
            if ($e.sa) { return ([int]@($c.val)[0] % 2) -eq 1 }   # 第一個位元組是奇數 = 已停用
            return ([string]$c.val) -eq ([string]$e.val)
        }
        'pwr' { $c = Pwr-Get $e.path $e.name; return (-not $c.had) -or $c.val -eq $e.val }
        'file' { return (Test-Path -LiteralPath $e.path) -and (Get-FileHash -LiteralPath $e.path -Algorithm SHA256).Hash -eq $e.val }
        'lnk' { return Test-Path -LiteralPath $e.path }
        default { return $false }
    }
}
function Get-Backup {
    $b = [ordered]@{}
    if (Test-Path -LiteralPath $BackupFile) {
        try { foreach ($x in @((Get-Content -LiteralPath $BackupFile -Raw -Encoding UTF8 | ConvertFrom-Json).list)) { if ($x) { $b[[string]$x.id] = $x } } }
        catch { throw '還原紀錄讀不出來，為了安全先停止' }
    }
    return $b
}
function Save-Backup($b) {
    New-Item -ItemType Directory -Force -Path $MaintDir | Out-Null
    @{ list = @($b.Values) } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$BackupFile.new" -Encoding UTF8
    Move-Item -LiteralPath "$BackupFile.new" -Destination $BackupFile -Force
}
function Entry-Id($e) { return "$($e.t)|$($e.path)|$($e.name)" }
function Set-Entry($e, $bk) {
    $id = Entry-Id $e
    if (-not $bk.Contains($id)) {
        # 先記原本的值，寫進檔案後才動手改
        $o = switch ($e.t) { 'reg' { Reg-Get $e.path $e.name } 'pwr' { Pwr-Get $e.path $e.name } default { @{ had = [bool](Test-Path -LiteralPath $e.path) } } }
        $v = $o.val; if ($v -is [byte[]]) { $v = @($v | ForEach-Object { [int]$_ }) }
        $bk[$id] = [pscustomobject]@{ id = $id; t = $e.t; path = $e.path; name = $e.name; had = [bool]$o.had; val = $v; type = [string]$o.type }
        Save-Backup $bk
    }
    switch ($e.t) {
        'reg' { Reg-Set $e.path $e.name $e.val $e.type }
        'pwr' { Pwr-Set $e.path $e.name $e.val }
        'file' {
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $e.path) | Out-Null
            Get-ClassFile $e.fid $e.path $e.val
        }
        'lnk' {
            if ($e.path -like '*.url') { [IO.File]::WriteAllText($e.path, "[InternetShortcut]`r`nURL=$(([Uri]$e.val).AbsoluteUri)`r`n", [Text.Encoding]::ASCII) }
            else {
                $x = Resolve-OpenTarget $e.val ''
                $tg = if ($x.arg) { $x.arg.Trim('"') } else { $x.exe }
                if ($tg -like '*.lnk') { Copy-Item -LiteralPath $tg -Destination $e.path -ErrorAction Stop }
                else { New-Shortcut $e.path $tg }
            }
        }
    }
}
function New-Shortcut($path, $target) {
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
    $s.TargetPath = $target; $s.WorkingDirectory = (Split-Path -Parent $target); $s.Save()
}
# 還原一筆。使用者沒登入時他的登錄檔沒載入，先留著，回傳 $false
function Restore-Entry($o) {
    if ($o.path -match '^HKEY_USERS\\(S-[\d-]+)\\' -and -not (Test-Hive $Matches[1])) { return $false }
    switch ($o.t) {
        'reg' {
            if ($o.had) { $v = $o.val; if ($o.type -eq 'Binary') { $v = [byte[]]@($v) } elseif ($o.type -eq 'MultiString') { $v = [string[]]@($v) }; Reg-Set $o.path $o.name $v $o.type }
            else { Reg-Del $o.path $o.name }
        }
        'pwr' { if ($o.had) { Pwr-Set $o.path $o.name $o.val } }
        default { if (-not $o.had -and (Test-Path -LiteralPath $o.path)) { Remove-Item -LiteralPath $o.path -Force -ErrorAction Stop } }
    }
    return $true
}

function Invoke-Profile($a, [bool]$apply) {
    $want = @(Get-Wanted $a.set)
    $errs = @{}
    $changed = 0; $left = 0
    if ($apply) {
        $bk = Get-Backup
        # 之前套過、這次不要的，先還原
        $ids = @($want | ForEach-Object { Entry-Id $_ })
        foreach ($id in @($bk.Keys)) {
            if ($ids -contains $id) { continue }
            try { if (Restore-Entry $bk[$id]) { $bk.Remove($id); $changed++ } else { $left++ } } catch { $left++ }
        }
        Save-Backup $bk
        foreach ($e in $want) {
            if ($e.t -eq 'na' -or (Test-Entry $e)) { continue }
            try { Set-Entry $e $bk; $changed++ } catch { $errs[$e.k] = $_.Exception.Message }
        }
    }
    $items = @()
    foreach ($k in @($want | ForEach-Object { $_.k } | Select-Object -Unique)) {
        $es = @($want | Where-Object { $_.k -eq $k })
        $bad = @($es | Where-Object { -not $_.soft -and -not (Test-Entry $_) })
        $note = if ($errs[$k]) { $errs[$k] } else { (@($es | Where-Object { $_.note }) | Select-Object -First 1).note }
        if (-not $note -and $k -eq 'icons' -and $bad.Count) { $note = '缺：' + (@($bad | ForEach-Object { $_.name }) -join '、') }
        $items += @{ k = $k; ok = ($bad.Count -eq 0); note = [string]$note }
    }
    $no = @($items | Where-Object { -not $_.ok }).Count
    $startup = @(Get-StartupItems | ForEach-Object { $s = Reg-Get $_.ap $_.key; @{ n = $_.n; off = [bool]($s.had -and ([int]@($s.val)[0] % 2) -eq 1) } })
    $data = @{ profile = @{ pid = [string]$a.pid; items = $items; startup = $startup } }
    if ($a.undo) {
        $data.profile = $null
        if ($left) { return @{ ok = $false; msg = "已還原 $changed 項，還有 $left 項要等原本的使用者登入後再按一次還原"; data = $data } }
        return @{ ok = $true; msg = $(if ($changed) { "已還原 $changed 項" } else { '沒有需要還原的項目' }); data = $data }
    }
    $msg = if ($apply) { if ($changed) { "調整了 $changed 個設定" } else { '本來就符合' } } else { '檢查完成' }
    if ($no) { return @{ ok = $false; msg = "$msg，還有 $no 項不符合：" + (@($items | Where-Object { -not $_.ok } | ForEach-Object { "$(Get-ItemName $_.k)$(if ($_.note) { "（$($_.note)）" })" }) -join '、'); data = $data } }
    return @{ ok = $true; msg = "$msg，全部符合"; data = $data }
}
function Get-ItemName($k) { return @{ noSleep = '不睡眠'; fastBoot = '關閉快速啟動'; ads = '關閉廣告與建議'; wallpaper = '桌布'; home = '瀏覽器首頁'; startup = '開機程式'; icons = '桌面捷徑' }[$k] }

# ---------- 桌面 ----------
function Get-Desktops {
    @{ dir = (Get-PublicDesktop); who = '所有人' }
    foreach ($u in @(Get-Profiles | Where-Object { $_.loaded })) { @{ dir = (Get-DesktopDir $u); who = $u.user } }
}
function Get-DesktopItems {
    foreach ($d in @(Get-Desktops)) {
        if (-not (Test-SafeDir $d.dir)) { continue }
        foreach ($f in @(Get-ChildItem -LiteralPath $d.dir -ErrorAction SilentlyContinue)) {
            $isDir = $f.PSIsContainer
            @{ n = $f.Name; w = $d.who; d = [bool]$isDir; s = $(if ($isDir) { 0 } else { [int64]$f.Length }); dir = $d.dir; full = $f.FullName }
        }
    }
}
function Get-DesktopData { return @{ desktop = @(Get-DesktopItems | Select-Object -First 300 | ForEach-Object { @{ n = $_.n; w = $_.w; d = $_.d; s = $_.s } }) } }
function Invoke-DeskTidy($a) {
    $keep = @($a.keep | Where-Object { $_ })
    $n = 0; $fail = 0; $made = @{}
    foreach ($i in @(Get-DesktopItems)) {
        $base = if ($i.d) { $i.n } else { [IO.Path]::GetFileNameWithoutExtension($i.n) }
        if ($i.n -eq '老師派送' -or $i.n -like '桌面整理_*') { continue }
        if (@($keep | Where-Object { $base -like $_ -or $i.n -like $_ }).Count) { continue }
        if (-not $made[$i.dir]) {
            $t = Join-Path $i.dir ('桌面整理_' + (Get-Date -Format 'yyyyMMdd')); $k = 2; $t0 = $t
            while (Test-Path -LiteralPath $t) { $t = "$t0 ($k)"; $k++ }
            New-Item -ItemType Directory -Path $t -ErrorAction Stop | Out-Null
            $made[$i.dir] = $t
        }
        if (-not (Test-SafeDir $made[$i.dir])) { throw '整理資料夾被換成捷徑，為了安全停止' }
        try { Move-Item -LiteralPath $i.full -Destination (Join-Path $made[$i.dir] $i.n) -ErrorAction Stop; $n++ } catch { $fail++ }
    }
    $m = if ($n) { "已把 $n 個項目移到桌面上的「桌面整理」資料夾" } else { '桌面沒有多出來的東西' }
    if ($fail) { $m += "，$fail 個正在使用中沒有移動" }
    return @{ ok = $true; msg = $m; data = (Get-DesktopData) }
}

# ---------- 清潔 ----------
# 不用 Remove-Item -Recurse：舊版 PowerShell 會跟著捷徑資料夾刪到別的地方
function Clear-Tree([string]$dir, [datetime]$cut, [bool]$dry, $sum, [string]$filter = '*') {
    $di = New-Object IO.DirectoryInfo $dir
    $list = @(); try { $list = @($di.EnumerateFileSystemInfos()) } catch { return }
    foreach ($f in $list) {
        try {
            if ($f.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            if ($f -is [IO.DirectoryInfo]) {
                if ($filter -ne '*') { continue }
                $old = $f.CreationTime -lt $cut   # 子項目刪掉後資料夾時間會變，先記下來
                Clear-Tree $f.FullName $cut $dry $sum
                if (-not $dry -and $old -and -not @($f.EnumerateFileSystemInfos()).Count) { $f.Delete() }
                continue
            }
            if ($f.Name -eq 'desktop.ini' -or $f.Name -notlike $filter) { continue }
            # 修改時間和放進來的時間都要夠舊，剛下載的舊檔案才不會被清掉
            if ($f.LastWriteTime -ge $cut -or $f.CreationTime -ge $cut) { continue }
            $len = $f.Length
            if (-not $dry) { if ($f.IsReadOnly) { $f.IsReadOnly = $false }; $f.Delete() }
            $sum.bytes += $len; $sum.files++
        } catch { $sum.skip++ }
    }
}
function Invoke-Clean($a) {
    $o = $a.opts; $dry = [bool]$a.dry
    $now = Get-Date; $week = $now.AddDays(-7); $old = $now.AddDays(-[math]::Max(1, [int]$o.days)); $any = $now.AddMinutes(1)
    $users = @(Get-Profiles)
    $plan = New-Object Collections.ArrayList
    $P = { param($k, $dir, $cut, $filter) [void]$plan.Add(@{ k = $k; dir = $dir; cut = $cut; filter = $(if ($filter) { $filter } else { '*' }) }) }
    if ($o.temp) { & $P '暫存檔' (Join-Path $env:SystemRoot 'Temp') $week; foreach ($u in $users) { & $P '暫存檔' (Join-Path $u.dir 'AppData\Local\Temp') $week } }
    if ($o.wu) { & $P '更新下載暫存' (Join-Path $env:SystemRoot 'SoftwareDistribution\Download') $week }
    if ($o.thumbs) { foreach ($u in $users) { & $P '縮圖快取' (Join-Path $u.dir 'AppData\Local\Microsoft\Windows\Explorer') $any 'thumbcache_*.db' } }
    if ($o.wer) {
        foreach ($x in 'ReportArchive', 'ReportQueue') { & $P '錯誤報告' (Join-Path $env:ProgramData "Microsoft\Windows\WER\$x") $week }
        foreach ($u in $users) { & $P '錯誤報告' (Join-Path $u.dir 'AppData\Local\CrashDumps') $week }
    }
    $note = @()
    if ($o.browser) {
        if (Get-Process -Name 'chrome', 'msedge' -ErrorAction SilentlyContinue) { $note += '瀏覽器開著，快取沒清' }
        else {
            foreach ($u in $users) { foreach ($b in 'Google\Chrome\User Data', 'Microsoft\Edge\User Data') {
                $ud = Join-Path $u.dir "AppData\Local\$b"
                foreach ($pf in @(Get-ChildItem -LiteralPath $ud -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'Default' -or $_.Name -like 'Profile *' })) { foreach ($c in 'Cache', 'Code Cache', 'GPUCache') { & $P '瀏覽器快取' (Join-Path $pf.FullName $c) $any } }
            } }
        }
    }
    if ($o.recycle) { & $P '資源回收筒' (Join-Path "$SysDrive\" '$Recycle.Bin') $any }
    if ($o.class) { & $P '老師派送' (Join-Path (Get-PublicDesktop) '老師派送') $old }
    if ($o.downloads) { foreach ($u in $users) { & $P '下載資料夾' (Join-Path $u.dir 'Downloads') $old } }

    $parts = [ordered]@{}; $tot = @{ bytes = [int64]0; files = 0; skip = 0 }
    foreach ($x in $plan) {
        if (-not (Test-SafeDir $x.dir)) { continue }
        $s = @{ bytes = [int64]0; files = 0; skip = 0 }
        Clear-Tree $x.dir $x.cut $dry $s $x.filter
        if (-not $parts.Contains($x.k)) { $parts[$x.k] = @{ k = $x.k; bytes = [int64]0; files = 0 } }
        $parts[$x.k].bytes += $s.bytes; $parts[$x.k].files += $s.files
        $tot.bytes += $s.bytes; $tot.files += $s.files; $tot.skip += $s.skip
    }
    $size = if ($tot.bytes -ge 1GB) { '{0:N1} GB' -f ($tot.bytes / 1GB) } else { '{0:N0} MB' -f ($tot.bytes / 1MB) }
    $msg = if ($dry) { "可以清出 $size（$($tot.files) 個檔案）" } else { "清出 $size（$($tot.files) 個檔案）" }
    if ($tot.skip) { $msg += "，$($tot.skip) 個使用中略過" }
    if ($note.Count) { $msg += '；' + ($note -join '；') }
    return @{ ok = $true; msg = $msg; data = @{ clean = @{ dry = $dry; bytes = $tot.bytes; files = $tot.files; parts = @($parts.Values) } } }
}

# ---------- 軟體更新（winget） ----------
# SYSTEM 帳號沒有 winget 這個指令，要直接找安裝位置；缺執行階段程式庫時把它的資料夾加進 PATH
function Find-Winget {
    $wa = Join-Path $env:ProgramFiles 'WindowsApps'
    $byVer = { try { [version](($_.Name -split '_')[1]) } catch { [version]'0.0' } }
    $d = @(Get-ChildItem -Path "$wa\Microsoft.DesktopAppInstaller_*__8wekyb3d8bbwe" -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'winget.exe') } | Sort-Object $byVer) | Select-Object -Last 1
    if (-not $d) { throw '這台沒有 winget（Windows 的「應用程式安裝程式」），無法檢查' }
    $vc = @(Get-ChildItem -Path "$wa\Microsoft.VCLibs.140.00.UWPDesktop_*_x64__8wekyb3d8bbwe" -Directory -ErrorAction SilentlyContinue | Sort-Object $byVer) | Select-Object -Last 1
    if ($vc) { $env:PATH = "$($vc.FullName);$env:PATH" }
    return (Join-Path $d.FullName 'winget.exe')
}
function ConvertFrom-WingetTable([string]$raw) {
    $seen = @{}; $on = $false
    foreach ($ln in ($raw -split "`r?`n")) {
        $ln = ($ln -split "`r")[-1]
        if ($ln -match '^\s*-{10,}\s*$') { $on = $true; continue }
        if (-not $on -or -not $ln.Trim()) { continue }
        # 從右邊往左認：來源、新版、目前版本、識別碼，剩下的是名稱（名稱可能有空白和中文）
        if ($ln -match '^(?<n>.+?)\s+(?<id>[^\s]+[.…][^\s]*|XP[A-Z0-9]{10,}|9[A-Z0-9]{11})\s+(?<cur>(?:[<>] )?[^\s]+)\s+(?<av>[^\s]*\d[^\s]*)(?:\s+(?<src>winget|msstore))?\s*$') {
            if ($seen[$Matches.id]) { continue }
            $seen[$Matches.id] = 1
            @{ n = $Matches.n.Trim(); id = $Matches.id; cur = $Matches.cur; av = $Matches.av }
        }
    }
}
function Invoke-Winget($exe, $al) {
    try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
    $t = & $exe @al 2>&1 | Out-String
    return @{ code = $LASTEXITCODE; out = $t }
}
function Get-SwItems($wg) {
    $r = Invoke-Winget $wg @('upgrade', '--include-unknown', '--accept-source-agreements', '--disable-interactivity')
    $items = @(ConvertFrom-WingetTable $r.out)
    # 沒有可更新時 winget 也會用非 0 結束，所以只有完全讀不到內容才算失敗
    if (-not $items.Count -and $r.code -and $r.code -ne -1978335189 -and $r.code -ne -1978335212) { throw ('winget 無法執行（代碼 0x{0:X8}）' -f $r.code) }
    $items = @($items | Select-Object -First 100)
    try { New-Item -ItemType Directory -Force -Path $MaintDir | Out-Null; @{ count = $items.Count; items = @($items | ForEach-Object { @{ n = $_.n; cur = $_.cur; avail = $_.av } }) } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $MaintDir 'winget.json') -Encoding UTF8 } catch {}
    return $items
}
function Invoke-SwScan { $i = @(Get-SwItems (Find-Winget)); return @{ ok = $true; msg = $(if ($i.Count) { "有 $($i.Count) 個軟體可以更新" } else { '軟體都是最新的' }); data = @{ sw = $i } } }
function Invoke-SwUpdate($a) {
    $wg = Find-Winget; $ok = 0; $bad = @(); $reboot = $false
    foreach ($id in @($a.ids)) {
        if ($id -notmatch '^[\w.+…-]{2,150}$') { continue }
        # 名稱太長時 winget 會截斷成「…」，只好用前半段找
        $al = if ($id -match '…') { @('upgrade', '--id', ($id -replace '….*$', '')) } else { @('upgrade', '--id', $id, '--exact') }
        $r = Invoke-Winget $wg ($al + @('--silent', '--include-unknown', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'))
        if ($r.code -eq 0 -or $r.code -eq -1978335189) { $ok++ }
        elseif ($r.code -eq -1978334967 -or $r.code -eq -1978334966) { $ok++; $reboot = $true }
        else { $bad += ('{0}（0x{1:X8}）' -f $id, $r.code) }
    }
    $msg = "更新成功 $ok 個"; if ($bad.Count) { $msg += "，失敗：$($bad -join '、')" }; if ($reboot) { $msg += '，需要重新開機' }
    $d = @{ reboot = $reboot }
    try { $d.sw = @(Get-SwItems $wg) } catch {}
    return @{ ok = ($bad.Count -eq 0); msg = $msg; data = $d }
}

# ---------- Windows 更新 ----------
function New-WuSession { return New-Object -ComObject Microsoft.Update.Session }
function New-WuCollection { return New-Object -ComObject Microsoft.Update.UpdateColl }
function Get-WuUpdates($ses) { return @((($ses.CreateUpdateSearcher()).Search("IsInstalled=0 and IsHidden=0 and Type='Software'")).Updates | ForEach-Object { $_ }) }
function ConvertTo-WuItem($u) { return @{ id = [string]$u.Identity.UpdateID; t = [string]$u.Title; mb = [math]::Round([double]$u.MaxDownloadSize / 1MB); sev = [string]$u.MsrcSeverity; cve = (@($u.CveIDs | Where-Object { $_ } | Select-Object -First 200) -join ' ') } }
function Test-WuReboot { return (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') }
function Get-WuError($e) { $h = $e.Exception.HResult; if ($e.Exception.InnerException) { $h = $e.Exception.InnerException.HResult }; return ('Windows 更新回報錯誤（0x{0:X8}）' -f $h) }
function Invoke-WuScan {
    try { $l = @(Get-WuUpdates (New-WuSession) | ForEach-Object { ConvertTo-WuItem $_ }) } catch { throw (Get-WuError $_) }
    $rb = Test-WuReboot
    $m = if ($l.Count) { "缺 $($l.Count) 個更新" } else { 'Windows 已是最新' }
    if ($rb) { $m += '，有更新在等重新開機' }
    return @{ ok = $true; msg = $m; data = @{ wu = $l; reboot = $rb } }
}
function Invoke-WuInstall($a) {
    $ids = @($a.ids)
    try {
        $ses = New-WuSession
        $c = New-WuCollection
        foreach ($u in @(Get-WuUpdates $ses)) { if ($ids -contains [string]$u.Identity.UpdateID) { if (-not $u.EulaAccepted) { $u.AcceptEula() }; [void]$c.Add($u) } }
        if (-not $c.Count) { return @{ ok = $true; msg = '這些更新已經裝好了'; data = (Invoke-WuScan).data } }
        $d = $ses.CreateUpdateDownloader(); $d.Updates = $c
        $dr = $d.Download()
        if ($dr.ResultCode -ne 2 -and $dr.ResultCode -ne 3) { throw '更新下載失敗' }
        $i = $ses.CreateUpdateInstaller(); $i.Updates = $c
        $r = $i.Install()
    } catch { if ($_.Exception.Message -eq '更新下載失敗') { throw }; throw (Get-WuError $_) }
    $good = 0; for ($n = 0; $n -lt $c.Count; $n++) { if ($r.GetUpdateResult($n).ResultCode -in 2, 3) { $good++ } }
    $msg = "裝好 $good 個，共 $($c.Count) 個"; if ($r.RebootRequired) { $msg += '，需要重新開機才會生效' }
    $data = @{ reboot = [bool]$r.RebootRequired }
    try { $data = (Invoke-WuScan).data; if ($r.RebootRequired) { $data.reboot = $true } } catch {}
    return @{ ok = ($good -eq $c.Count); msg = $msg; data = $data }
}

# ---------- Office ----------
function Get-OfficeInfo {
    $c = 'HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Office\ClickToRun\Configuration'
    $p = Reg-Get $c 'ProductReleaseIds'
    if (-not $p.had -or -not $p.val) { return '' }
    return "$($p.val) $((Reg-Get $c 'VersionToReport').val)".Trim()
}
function Start-Odt($exe, $xml, $dir) {
    $f = Join-Path $dir 'configuration.xml'
    [IO.File]::WriteAllText($f, $xml, (New-Object Text.UTF8Encoding $false))
    $p = Start-Process -FilePath $exe -ArgumentList '/configure', "`"$f`"" -WorkingDirectory $dir -PassThru -Wait
    if ($p.ExitCode -and $p.ExitCode -ne 3010) { throw "Office 部署工具回報失敗（代碼 $($p.ExitCode)）" }
}
function Invoke-Office($a) {
    $dir = Join-Path $DeployDir ("$($a.cid).office")
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    try {
        $exe = Join-Path $dir 'odt.exe'
        Get-ClassFile $a.odt.fid $exe $a.odt.sha
        $sig = Get-AuthenticodeSignature -LiteralPath $exe
        if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw '上傳的部署工具沒有微軟簽章，為了安全不執行' }
        # 從微軟下載的是自解壓縮檔，裡面才是 setup.exe
        if ($a.odt.pack) {
            Start-Process -FilePath $exe -ArgumentList '/quiet', "/extract:`"$dir\x`"" -Wait
            $exe = Join-Path $dir 'x\setup.exe'
            if (-not (Test-Path -LiteralPath $exe)) { throw '部署工具解不開，請改上傳裡面的 setup.exe' }
        }
        $before = Get-OfficeInfo
        if ($a.remove -and $before) { Start-Odt $exe '<Configuration><Remove All="TRUE" /><Property Name="FORCEAPPSHUTDOWN" Value="TRUE" /><Display Level="None" AcceptEULA="TRUE" /></Configuration>' $dir }
        if ($a.xml) { Start-Odt $exe ([string]$a.xml) $dir }
        $after = Get-OfficeInfo
        $d = @{ office = $after }
        if ($a.xml) { if ($after) { return @{ ok = $true; msg = "已安裝 $after"; data = $d } }; return @{ ok = $false; msg = '安裝程式結束了，但找不到 Office'; data = $d } }
        if ($after) { return @{ ok = $false; msg = "還留著 $after"; data = $d } }
        return @{ ok = $true; msg = $(if ($before) { "已移除 $before" } else { '這台沒有這一類的 Office（舊的 MSI 版要在安裝新版時一起移除）' }); data = $d }
    } finally { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---------- 電腦名稱與 IP ----------
function Test-ServerReach([int]$secs) {
    $end = (Get-Date).AddSeconds($secs)
    while ($true) {
        try { Invoke-WebRequest -Uri "$Server/api/agent/file?name=version.txt" -Headers @{ 'X-Agent-Key' = $Key } -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop | Out-Null; return $true } catch {}
        if ((Get-Date) -gt $end) { return $false }
        Start-Sleep -Seconds 2
    }
}
# 連伺服器實際用到的那個本機 IP，就是要改的那張網卡
function Get-ServerLocalIp {
    $u = [Uri]$Server
    $s = New-Object Net.Sockets.TcpClient
    try {
        $s.Connect($u.Host, $u.Port)
        $l = $s.Client.LocalEndPoint.Address.MapToIPv4().ToString()
        # 自己連自己 = 這台就是伺服器，改了 IP 全部電腦都會斷線
        if ($l -like '127.*' -or $l -eq $s.Client.RemoteEndPoint.Address.MapToIPv4().ToString()) { throw '這台就是伺服器，請直接在 Windows 設定裡改 IP' }
        return $l
    } finally { $s.Close() }
}
function Get-NetNow {
    $ip = Get-ServerLocalIp
    $a = Get-NetIPAddress -IPAddress $ip -AddressFamily IPv4 -ErrorAction Stop | Select-Object -First 1
    $if = [int]$a.InterfaceIndex
    return @{
        if = $if; dhcp = ([string](Get-NetIPInterface -InterfaceIndex $if -AddressFamily IPv4).Dhcp -eq 'Enabled')
        ip = $ip; prefix = [int]$a.PrefixLength
        gw = [string](Get-NetRoute -InterfaceIndex $if -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object -First 1).NextHop
        dns = @((Get-DnsClientServerAddress -InterfaceIndex $if -AddressFamily IPv4).ServerAddresses)
    }
}
function Set-Net($if, $n) {
    Get-NetRoute -InterfaceIndex $if -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue
    if ($n.dhcp) {
        Get-NetIPAddress -InterfaceIndex $if -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { [string]$_.PrefixOrigin -eq 'Manual' } | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue
        Set-NetIPInterface -InterfaceIndex $if -AddressFamily IPv4 -Dhcp Enabled -ErrorAction Stop
        if (@($n.dns | Where-Object { $_ }).Count -and -not $n.dnsAuto) { Set-DnsClientServerAddress -InterfaceIndex $if -ServerAddresses @($n.dns) } else { Set-DnsClientServerAddress -InterfaceIndex $if -ResetServerAddresses }
        & ipconfig.exe /renew | Out-Null
        return
    }
    Set-NetIPInterface -InterfaceIndex $if -AddressFamily IPv4 -Dhcp Disabled -ErrorAction Stop
    Get-NetIPAddress -InterfaceIndex $if -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue
    $x = @{ InterfaceIndex = $if; IPAddress = $n.ip; PrefixLength = $n.prefix; ErrorAction = 'Stop' }
    if ($n.gw) { $x.DefaultGateway = $n.gw }
    New-NetIPAddress @x | Out-Null
    if (@($n.dns | Where-Object { $_ }).Count) { Set-DnsClientServerAddress -InterfaceIndex $if -ServerAddresses @($n.dns) -ErrorAction Stop }
}
function Test-IpUsed($ip, $if) {
    if (Test-Connection -ComputerName $ip -Count 2 -Quiet -ErrorAction SilentlyContinue) { return $true }
    # 有些電腦不回 ping，但會留下網卡位址
    return @(Get-NetNeighbor -IPAddress $ip -InterfaceIndex $if -ErrorAction SilentlyContinue | Where-Object { [string]$_.State -in 'Reachable', 'Stale', 'Delay', 'Probe' -and $_.LinkLayerAddress -and $_.LinkLayerAddress -notmatch '^(00-?)+$' }).Count -gt 0
}
function Invoke-NetSet($a) {
    $done = @(); $reboot = $false
    if ($a.dhcp -or $a.ip) {
        $old = Get-NetNow
        # 自動取得時，DNS 也多半是自動來的；還原時要一起恢復成自動
        if ($old.dhcp) { $old.dnsAuto = $true }
        $new = @{ dhcp = [bool]$a.dhcp; dnsAuto = [bool]$a.dhcp; ip = [string]$a.ip; prefix = [int]$a.prefix; gw = [string]$a.gw; dns = @($a.dns | Where-Object { $_ }) }
        $same = if ($new.dhcp) { $old.dhcp } else { -not $old.dhcp -and $old.ip -eq $new.ip -and $old.prefix -eq $new.prefix -and $old.gw -eq $new.gw -and (@($old.dns) -join ',') -eq (@($new.dns) -join ',') }
        if ($same) { $done += 'IP 本來就是這樣' }
        else {
            if (-not $new.dhcp -and $new.ip -ne $old.ip -and (Test-IpUsed $new.ip $old.if)) { throw "$($new.ip) 已經有別台在用，沒有更改" }
            $why = ''
            try { Set-Net $old.if $new } catch { $why = $_.Exception.Message }
            if (-not $why -and -not (Test-ServerReach 45)) { $why = '改完後連不到伺服器' }
            if ($why) {
                try { Set-Net $old.if $old } catch { Write-Log "IP 還原失敗：$($_.Exception.Message)" }
                Test-ServerReach 60 | Out-Null
                throw "$why，已改回原本的 $($old.ip)"
            }
            $done += $(if ($new.dhcp) { 'IP 改成自動取得' } else { "IP 改成 $($new.ip)" })
        }
    }
    if ($a.name) {
        if ($env:COMPUTERNAME -eq $a.name) { $done += '名稱本來就是這樣' }
        else {
            $in = $false; try { $in = [bool](Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).PartOfDomain } catch {}
            if ($in) { return @{ ok = $false; msg = ((@($done) + '這台已加入網域，名稱要用網域帳號改') -join '；') } }
            try { Rename-Computer -NewName $a.name -Force -ErrorAction Stop -WarningAction SilentlyContinue | Out-Null } catch { return @{ ok = $false; msg = ((@($done) + "改名失敗：$($_.Exception.Message)") -join '；') } }
            $done += "名稱改成 $($a.name)，重新開機後生效"; $reboot = $true
        }
    }
    $d = @{ named = [string]$a.name }; if ($reboot) { $d.reboot = $true }
    return @{ ok = $true; msg = ($done -join '；'); data = $d }
}

function Invoke-Maint($a) {
    try {
        switch ([string]$a.op) {
            'profile-check' { return Invoke-Profile $a $false }
            'profile-apply' { return Invoke-Profile $a $true }
            'profile-undo' { return Invoke-Profile ([pscustomobject]@{ set = [pscustomobject]@{}; pid = ''; undo = $true }) $true }
            'desk-list' { $d = Get-DesktopData; return @{ ok = $true; msg = "桌面有 $($d.desktop.Count) 個項目"; data = $d } }
            'desk-tidy' { return Invoke-DeskTidy $a }
            'clean' { return Invoke-Clean $a }
            'sw-scan' { return Invoke-SwScan }
            'sw-update' { return Invoke-SwUpdate $a }
            'wu-scan' { return Invoke-WuScan }
            'wu-install' { return Invoke-WuInstall $a }
            'office' { return Invoke-Office $a }
            'net' { return Invoke-NetSet $a }
            default { return @{ ok = $false; msg = "不認識的維護動作：$($a.op)" } }
        }
    } catch { return @{ ok = $false; msg = $_.Exception.Message } }
}
