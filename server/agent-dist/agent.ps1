# PCWatch 電腦端程式
# 由排程工作以 SYSTEM 身分在開機時執行，持續回報資料並接收遠端指令。
param([string]$Job = '')   # 有給 -Job 時只做一件派送工作就結束
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$Base = Split-Path -Parent $MyInvocation.MyCommand.Path
# 版本號讀自本機 version.txt（第一行）；更新時會連同這個檔一起下載，所以不用改程式
$AgentVer = '0'
try { $vf = Join-Path $Base 'version.txt'; if (Test-Path $vf) { $AgentVer = ((Get-Content $vf -TotalCount 1) -join '').Trim() } } catch {}
if (-not $AgentVer) { $AgentVer = '0' }
$cfg = Get-Content (Join-Path $Base 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Server = $cfg.server.TrimEnd('/')
$Key = $cfg.key
$Pin = [string]$cfg.pin   # 伺服器憑證的 SHA256（走 HTTPS 自簽憑證時用來驗證）
$LogFile = Join-Path $Base 'agent.log'
[Net.ServicePointManager]::Expect100Continue = $false
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# HTTPS：伺服器用自簽憑證，所以自訂驗證——有設 pin 就比對憑證指紋，否則接受（校內網路加密用）
if ($Server -like 'https:*') {
    $script:Pin = $Pin
    [Net.ServicePointManager]::ServerCertificateValidationCallback = {
        param($sender, $cert, $chain, $errors)
        if (-not $script:Pin) { return $true }
        try {
            $sha = [Security.Cryptography.SHA256]::Create().ComputeHash($cert.GetRawCertData())
            $hex = ([BitConverter]::ToString($sha) -replace '-', '').ToLower()
            return ($hex -eq $script:Pin.ToLower())
        } catch { return $false }
    }
}

function Write-Log($text) {
    try {
        if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) { Remove-Item $LogFile -Force }
        Add-Content -Path $LogFile -Value ("{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $text) -Encoding UTF8
    } catch {}
}

# ---------- 電腦識別碼：BIOS UUID + 第一張實體網卡 MAC，重灌或還原後不會變 ----------
function Get-MachineId {
    $uuid = ''
    try { $uuid = (Get-CimInstance Win32_ComputerSystemProduct).UUID } catch {}
    $mac = ''
    try { $mac = (Get-NetAdapter -Physical -ErrorAction Stop | Sort-Object MacAddress | Select-Object -First 1).MacAddress } catch {}
    $raw = "$uuid|$mac|"
    if (-not $uuid -and -not $mac) { $raw = $env:COMPUTERNAME }
    $sha = [Security.Cryptography.SHA1]::Create()
    $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($raw))
    return ([BitConverter]::ToString($hash) -replace '-', '').Substring(0, 20).ToLower()
}

# ---------- 可更新的軟體：由「維護」頁的檢查更新寫入，這裡只讀結果，不在主程式跑 winget ----------
function Get-WingetUpgrades {
    try { return (Get-Content -LiteralPath (Join-Path $Base 'maint\winget.json') -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json) }
    catch { return @{ count = $null; items = @() } }
}

# ---------- 硬體與系統盤點 ----------
function Get-Inventory {
    $cs = Get-CimInstance Win32_ComputerSystem
    $os = Get-CimInstance Win32_OperatingSystem
    $bios = Get-CimInstance Win32_BIOS
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
    $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $ver = $cv.DisplayVersion
    if (-not $ver) { $ver = $cv.ReleaseId }

    $disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
        @{ d = $_.DeviceID; size = [math]::Round($_.Size / 1GB, 1); free = [math]::Round($_.FreeSpace / 1GB, 1) }
    })
    $nics = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | ForEach-Object {
        $ia = @(Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue)
        $ips = @($ia | ForEach-Object { $_.IPAddress })
        $gw = [string](Get-NetRoute -InterfaceIndex $_.ifIndex -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object -First 1).NextHop
        $dns = @((Get-DnsClientServerAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).ServerAddresses) -join ' '
        # 閘道的網卡位址：兩台分享器用一樣的網段時，靠它分得出來
        $gm = ''; if ($gw) { $gm = [string](Get-NetNeighbor -InterfaceIndex $_.ifIndex -IPAddress $gw -ErrorAction SilentlyContinue | Where-Object { $_.LinkLayerAddress -notmatch '^(00-?)+$' } | Select-Object -First 1).LinkLayerAddress }
        $wifi = ([int]$_.NdisPhysicalMedium -in 1, 9)
        $dhcp = ([string](Get-NetIPInterface -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).Dhcp -eq 'Enabled')
        @{ name = $_.Name; desc = $_.InterfaceDescription; mac = $_.MacAddress; status = [string]$_.Status; speed = [string]$_.LinkSpeed; ip = ($ips -join ', '); prefix = [int]($ia | Select-Object -First 1).PrefixLength; gw = $gw; dns = $dns; dhcp = $dhcp; gwMac = $gm; wifi = $wifi }
    })
    $gpu = @(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name })

    # 硬碟健康（SMART）
    try {
        $health = @(Get-PhysicalDisk -ErrorAction Stop | ForEach-Object {
            @{ name = [string]$_.FriendlyName; size = [math]::Round($_.Size / 1GB); health = [string]$_.HealthStatus; type = [string]$_.MediaType }
        })
    } catch { $health = @() }

    # 已安裝軟體（從登錄檔的解除安裝清單，比 Win32_Product 快很多）
    try {
        $keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
                'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
        $software = @(Get-ItemProperty $keys -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -and -not $_.SystemComponent -and -not $_.ParentKeyName } |
            ForEach-Object { @{ n = [string]$_.DisplayName; v = [string]$_.DisplayVersion; pub = [string]$_.Publisher } } |
            Sort-Object { $_.n } -Unique)
    } catch { $software = @() }

    # 螢幕（型號、序號、解析度）
    try {
        $monitors = @(Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID -ErrorAction Stop | ForEach-Object {
            $dec = { param($a) if ($a) { (-join ($a | Where-Object { $_ -gt 0 } | ForEach-Object { [char]$_ })).Trim() } else { '' } }
            @{ maker = (& $dec $_.ManufacturerName); model = (& $dec $_.UserFriendlyName); serial = (& $dec $_.SerialNumberID) }
        })
        $res = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Where-Object { $_.CurrentHorizontalResolution } |
            ForEach-Object { "$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)" })
        for ($i = 0; $i -lt $monitors.Count; $i++) { if ($i -lt $res.Count) { $monitors[$i].res = $res[$i] } }
    } catch { $monitors = @() }

    # 印表機
    try {
        $printers = @(Get-CimInstance Win32_Printer -ErrorAction Stop | ForEach-Object {
            @{ name = [string]$_.Name; default = [bool]$_.Default; network = [bool]$_.Network }
        })
    } catch { $printers = @() }

    # 防毒（SecurityCenter2：桌面版才有）
    try {
        $av = @(Get-CimInstance -Namespace root\SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop | ForEach-Object {
            $st = $_.productState
            @{ name = [string]$_.displayName; enabled = (($st -band 0x1000) -ne 0); updated = (($st -band 0x10) -eq 0) }
        })
    } catch { $av = @() }

    # 安全狀態：防火牆、BitLocker、啟用、本機管理員、最近更新
    $sec = @{}
    try { $sec.firewall = @(Get-NetFirewallProfile -ErrorAction Stop | Where-Object { $_.Enabled } | ForEach-Object { [string]$_.Name }) } catch { $sec.firewall = $null }
    try { $sec.bitlocker = [string]((Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop).ProtectionStatus) } catch { $sec.bitlocker = '' }
    try {
        $lic = Get-CimInstance SoftwareLicensingProduct -Filter "ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f' AND PartialProductKey IS NOT NULL" -ErrorAction Stop | Select-Object -First 1
        $sec.activated = ($lic -and $lic.LicenseStatus -eq 1)
    } catch { $sec.activated = $null }
    try { $sec.admins = @((Get-LocalGroupMember -Group 'Administrators' -ErrorAction Stop | ForEach-Object { [string]$_.Name })) } catch { $sec.admins = @() }
    try { $sec.lastUpdate = [string]((Get-HotFix -ErrorAction Stop | Sort-Object InstalledOn -Descending | Select-Object -First 1).InstalledOn.ToString('yyyy-MM-dd')) } catch { $sec.lastUpdate = '' }

    return @{
        name    = $env:COMPUTERNAME
        domain  = [string]$cs.Domain
        maker   = [string]$cs.Manufacturer
        model   = [string]$cs.Model
        laptop  = ([int]$cs.PCSystemType -eq 2 -or [bool](Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue))
        serial  = [string]$bios.SerialNumber
        os      = [string]$os.Caption
        ver     = [string]$ver
        build   = "$($cv.CurrentBuild).$($cv.UBR)"
        arch    = [string]$os.OSArchitecture
        installed = $os.InstallDate.ToString('yyyy-MM-dd')
        cpu     = ([string]$cpu.Name).Trim()
        cores   = [int]$cpu.NumberOfCores
        threads = [int]$cpu.NumberOfLogicalProcessors
        ramGB   = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
        gpu     = $gpu
        disks   = $disks
        health  = $health
        nics    = $nics
        monitors = $monitors
        printers = $printers
        software = $software
        winget  = Get-WingetUpgrades
        av      = $av
        sec     = $sec
        boot    = $os.LastBootUpTime.ToString('yyyy-MM-dd HH:mm:ss')
        agent   = '1.2'
    }
}

# ---------- 即時狀態：CPU、記憶體、登入者 ----------
# 連到伺服器時實際使用的本機 IP（UDP Connect 只查路由，不會送出封包）
function Get-LanIp {
    $u = $null
    try {
        $u = New-Object Net.Sockets.UdpClient([Net.Sockets.AddressFamily]::InterNetwork)
        $u.Connect(([Uri]$Server).DnsSafeHost, 9)
        return $u.Client.LocalEndPoint.Address.ToString()
    } catch { return '' } finally { if ($u) { $u.Close() } }
}
# 連到伺服器要多久（毫秒），一分鐘量一次
$script:rtt = $null
$script:rttAt = [datetime]::MinValue
function Get-ServerRtt {
    if (((Get-Date) - $script:rttAt).TotalSeconds -lt 60) { return $script:rtt }
    $script:rttAt = Get-Date; $script:rtt = $null
    $c = New-Object Net.Sockets.TcpClient
    try {
        $u = [Uri]$Server; $w = [Diagnostics.Stopwatch]::StartNew()
        $a = $c.BeginConnect($u.DnsSafeHost, $u.Port, $null, $null)
        if ($a.AsyncWaitHandle.WaitOne(1500)) { $c.EndConnect($a); $script:rtt = [math]::Round($w.Elapsed.TotalMilliseconds, 1) }
    } catch {} finally { $c.Close() }
    return $script:rtt
}

# 系統核心和驅動程式用掉的記憶體（MB），程式清單看不到這一塊。每分鐘量一次
$script:poolAt = [datetime]::MinValue; $script:poolMB = 0
function Get-PoolMB {
    if (((Get-Date) - $script:poolAt).TotalSeconds -ge 60) {
        $script:poolAt = Get-Date
        try { $x = Get-CimInstance Win32_PerfRawData_PerfOS_Memory -ErrorAction Stop; $script:poolMB = [math]::Round(([double]$x.PoolNonpagedBytes + [double]$x.PoolPagedResidentBytes) / 1MB) } catch { $script:poolMB = 0 }
    }
    return $script:poolMB
}
function Get-Stat {
    $os = Get-CimInstance Win32_OperatingSystem
    $load = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
    $user = ''
    try { $user = [string](Get-CimInstance Win32_ComputerSystem).UserName } catch {}
    $cs = 0; $cf = 0
    try { $di = New-Object IO.DriveInfo('C'); $cs = [math]::Round($di.TotalSize / 1GB, 1); $cf = [math]::Round($di.TotalFreeSpace / 1GB, 1) } catch {}
    return @{
        cSize    = $cs
        cFree    = $cf
        cpu      = [int]$load
        memTotal = [math]::Round($os.TotalVisibleMemorySize / 1024)
        memUsed  = [math]::Round(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) / 1024)
        pool     = Get-PoolMB
        user     = $user
        lan      = Get-LanIp
        rtt      = Get-ServerRtt
        uptimeH  = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)
    }
}

# ---------- 網路流量：所有已連線的實體網卡加總 ----------
$script:nicNames = @()
$script:nicNamesAt = [datetime]::MinValue
function Get-NetTotals {
    if (((Get-Date) - $script:nicNamesAt).TotalSeconds -gt 60) {
        $script:nicNames = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | ForEach-Object { $_.Name })
        $script:nicNamesAt = Get-Date
    }
    $rx = [double]0; $tx = [double]0
    foreach ($s in @(Get-NetAdapterStatistics -ErrorAction SilentlyContinue)) {
        if ($script:nicNames -contains $s.Name) { $rx += $s.ReceivedBytes; $tx += $s.SentBytes }
    }
    return @{ rx = $rx; tx = $tx; t = Get-Date }
}

# ---------- 執行中的程式 ----------
function Get-Procs {
    $list = Get-Process -IncludeUserName -ErrorAction SilentlyContinue
    return @($list | ForEach-Object {
        @{ n = $_.ProcessName; p = $_.Id; s = $_.SessionId; m = [math]::Round($_.WorkingSet64 / 1MB, 1); v = [math]::Round($_.PrivateMemorySize64 / 1MB, 1); u = [string]$_.UserName; c = [math]::Round([double]$_.CPU, 1) }
    })
}

# ---------- 目前活動：托盤（使用者身分）寫在 inbox\activity.json，這裡讀出來 ----------
function Get-Activity {
    $f = Join-Path $TrayDir 'inbox\activity.json'
    if (-not (Test-Path $f)) { return $null }
    try {
        if ((Get-Item $f).LastWriteTime -lt (Get-Date).AddSeconds(-30)) { return $null }
        $a = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json
        return @{ fg = [string]$a.fg; idle = [int]$a.idle; wins = @($a.wins) }
    } catch { return $null }
}

# ---------- 目前對外網路連線（抓遊戲、下載用），只回外部位址 ----------
function Get-NetConns {
    try {
        $procName = @{}
        $conns = Get-NetTCPConnection -State Established -ErrorAction Stop | Where-Object {
            $_.RemoteAddress -notmatch '^(127\.|::1|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.|fe80|::)' -and $_.RemoteAddress -ne '0.0.0.0'
        }
        $out = foreach ($c in $conns) {
            if (-not $procName.ContainsKey($c.OwningProcess)) {
                $procName[$c.OwningProcess] = try { (Get-Process -Id $c.OwningProcess -ErrorAction Stop).ProcessName } catch { '?' }
            }
            @{ proc = $procName[$c.OwningProcess]; pid = [int]$c.OwningProcess; remote = "$($c.RemoteAddress):$($c.RemotePort)" }
        }
        return @($out | Sort-Object { $_.proc } | Select-Object -First 100)
    } catch { return @() }
}

# ---------- USB 隨身碟偵測 ----------
$script:usbSeen = $null
function Get-UsbChanges {
    try {
        $cur = @{}
        foreach ($d in @(Get-CimInstance Win32_DiskDrive -Filter "InterfaceType='USB'" -ErrorAction Stop)) {
            $cur[[string]$d.PNPDeviceID] = [string]$d.Model
        }
        $events = @()
        if ($null -ne $script:usbSeen) {
            foreach ($k in $cur.Keys) { if (-not $script:usbSeen.ContainsKey($k)) { $events += @{ model = $cur[$k] } } }
        }
        $script:usbSeen = $cur
        return $events
    } catch { return @() }
}

# ---------- 隨身碟使用紀錄（看板有打開才記）：從隨身碟執行的程式、打開過的檔案 ----------
$script:usbOn = $false
$script:usbKey = ''
$script:usbLetters = @()
$script:usbPids = @{}
$script:usbSince = Get-Date
$script:usbAt = [datetime]::MinValue
function Get-UsbUse {
    if (-not $script:usbOn -or -not $script:usbSeen -or -not $script:usbSeen.Count) { $script:usbKey = ''; $script:usbLetters = @(); return @() }
    $out = @()
    try {
        $now = Get-Date
        $key = (@($script:usbSeen.Keys) | Sort-Object) -join '|'
        if ($key -ne $script:usbKey -or -not $script:usbLetters.Count) {
            $script:usbLetters = @(Get-Disk -ErrorAction Stop | Where-Object { [string]$_.BusType -eq 'USB' } | Get-Partition -ErrorAction SilentlyContinue | Where-Object { [int][char]$_.DriveLetter -gt 64 } | ForEach-Object { "$($_.DriveLetter):\" })
            if ($key -ne $script:usbKey) { $script:usbPids = @{}; $script:usbSince = $now }
            $script:usbKey = $key
        }
        if (-not $script:usbLetters.Count) { return @() }
        foreach ($p in @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 -and $_.Path })) {
            if ($script:usbLetters -notcontains $p.Path.Substring(0, 3) -or $script:usbPids["$($p.Id)|$($p.Path)"]) { continue }
            $script:usbPids["$($p.Id)|$($p.Path)"] = 1
            $out += @{ t = 'run'; f = $p.Path }
        }
        if (($now - $script:usbAt).TotalSeconds -ge 10) {
            $script:usbAt = $now
            $sh = $null
            foreach ($d in @(Get-ChildItem -Path "$env:SystemDrive\Users\*\AppData\Roaming\Microsoft\Windows\Recent" -Force -Directory -ErrorAction SilentlyContinue)) {
                foreach ($l in @(Get-ChildItem -LiteralPath $d.FullName -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -gt $script:usbSince -and $_.LastWriteTime -le $now })) {
                    if (-not $sh) { $sh = New-Object -ComObject WScript.Shell }
                    $t = [string]$sh.CreateShortcut($l.FullName).TargetPath
                    if ($t.Length -gt 3 -and $script:usbLetters -contains $t.Substring(0, 3)) { $out += @{ t = 'open'; f = $t } }
                }
            }
            $script:usbSince = $now
        }
        if ($out.Count) {
            $who = ''; try { $who = [string](Get-CimInstance Win32_ComputerSystem).UserName } catch {}
            foreach ($x in $out) { $x.u = $who }
        }
    } catch {}
    return $out
}

# ---------- 派送：下載安裝檔或執行指令，背景跑，完成後回報結果 ----------
$DeployDir = Join-Path $Base 'deploy'
$script:jobs = @{}   # cid -> @{ proc; out; err; cid; name; started; timeout }

function Start-Deploy($c) {
    $a = $c.args
    $cid = $c.cid
    $name = [string]$a.label
    $log = Join-Path $DeployDir "$cid"
    New-Item -ItemType Directory -Force -Path $DeployDir | Out-Null
    $outF = "$log.out"; $errF = "$log.err"

    try {
        if ($a.cmd) {
            # 內嵌 PowerShell 指令
            $scriptF = "$log.ps1"
            Set-Content -Path $scriptF -Value ([string]$a.cmd) -Encoding UTF8
            $proc = Start-Process powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$scriptF`"" `
                -WindowStyle Hidden -PassThru -RedirectStandardOutput $outF -RedirectStandardError $errF
        } else {
            # 下載安裝檔並比對 SHA256
            $file = Join-Path $DeployDir ([string]$a.fname)
            Invoke-WebRequest -Uri "$Server/api/agent/package?pkg=$($a.pkgId)" -Headers @{ 'X-Agent-Key' = $Key } `
                -OutFile $file -UseBasicParsing -TimeoutSec 600 -ErrorAction Stop
            $got = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLower()
            if ($got -ne ([string]$a.sha).ToLower()) { Remove-Item $file -Force -EA SilentlyContinue; throw '檔案驗證失敗（SHA256 不符），已丟棄' }

            switch ([string]$a.ptype) {
                'msi' {
                    $iargs = if ($a.iargs) { [string]$a.iargs } else { '/qn /norestart' }
                    $proc = Start-Process msiexec.exe -ArgumentList "/i `"$file`" $iargs" -WindowStyle Hidden -PassThru -RedirectStandardOutput $outF -RedirectStandardError $errF
                }
                'exe' {
                    $sp = @{ FilePath = $file; WindowStyle = 'Hidden'; PassThru = $true; RedirectStandardOutput = $outF; RedirectStandardError = $errF }
                    if ([string]$a.iargs) { $sp['ArgumentList'] = [string]$a.iargs }   # 參數留空時不要傳 -ArgumentList（會報「引數為 Null 或空的」）
                    $proc = Start-Process @sp
                }
                'ps1' {
                    $al = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$file`"")
                    if ([string]$a.iargs) { $al += [string]$a.iargs }
                    $proc = Start-Process powershell.exe -ArgumentList $al -WindowStyle Hidden -PassThru -RedirectStandardOutput $outF -RedirectStandardError $errF
                }
                'bat' {
                    $al = @('/c', "`"$file`"")
                    if ([string]$a.iargs) { $al += [string]$a.iargs }
                    $proc = Start-Process cmd.exe -ArgumentList $al -WindowStyle Hidden -PassThru -RedirectStandardOutput $outF -RedirectStandardError $errF
                }
                default { throw "不支援的類型 $($a.ptype)" }
            }
        }
        $script:jobs[$cid] = @{ proc = $proc; out = $outF; err = $errF; cid = $cid; name = $name; started = Get-Date; timeout = 3600 }
        Write-Log "派送開始：$name (cid $cid, pid $($proc.Id))"
    } catch {
        return @{ cid = $cid; ok = $false; msg = "派送失敗：$($_.Exception.Message)" }
    }
    return $null   # 結果稍後回報
}

function Collect-Deploys {
    $done = @()
    foreach ($cid in @($script:jobs.Keys)) {
        $j = $script:jobs[$cid]
        $over = ((Get-Date) - $j.started).TotalSeconds -gt $j.timeout
        if ($j.proc.HasExited -or $over) {
            if ($over -and -not $j.proc.HasExited) { try { $j.proc.Kill() } catch {}; $done += @{ cid = $cid; ok = $false; msg = "派送逾時（超過 $([int]($j.timeout/60)) 分鐘）：$($j.name)" } }
            elseif ($j.res) {
                # 教室傳檔案：結果寫在 .res
                $rr = $null
                try { $rr = Get-Content -LiteralPath $j.res -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json } catch {}
                if ($rr) { $done += @{ cid = $cid; ok = [bool]$rr.ok; msg = [string]$rr.msg; data = [string]$rr.data } } else { $done += @{ cid = $cid; ok = $false; msg = '執行到一半中斷了，請重送' } }
            }
            else {
                # 先等它真正結束，否則 -PassThru 不 -Wait 時 ExitCode 可能讀到空值（會誤判失敗）
                try { $j.proc.WaitForExit(5000) | Out-Null } catch {}
                $code = $null; try { $code = $j.proc.ExitCode } catch {}
                $txt = ''
                foreach ($f in @($j.out, $j.err)) { if (Test-Path $f) { $txt += (Get-Content $f -Raw -EA SilentlyContinue) } }
                $txt = ($txt -replace '\s+', ' ').Trim()
                if ($txt.Length -gt 500) { $txt = $txt.Substring(0, 500) + '…' }
                if ($null -eq $code) {
                    # 讀不到結束代碼：程式已結束、多半成功，不要誤報失敗
                    $ok = $true
                    $msg = '已執行完成（結束代碼未知，通常代表成功）' + $(if ($txt) { "：$txt" } else { '' })
                } else {
                    $ok = ($code -eq 0 -or $code -eq 3010)   # 3010 = 需要重開機
                    $msg = "結束代碼 $code" + $(if ($code -eq 3010) { '（需要重新開機）' } else { '' }) + $(if ($txt) { "：$txt" } else { '' })
                }
                $done += @{ cid = $cid; ok = $ok; msg = $msg }
            }
            Remove-Item "$DeployDir\$cid.*" -Recurse -Force -EA SilentlyContinue
            $script:jobs.Remove($cid)
        }
    }
    return $done
}

# ---------- 自動更新：核對雜湊值、檢查語法，都通過才換上。舊版留在 upd\old，連不上時由 guard.ps1 換回來 ----------
$UpdDir = Join-Path $Base 'upd'
$TrayFile = Join-Path $env:ProgramData 'PCWatchTray\tray.ps1'
$script:updatedTo = ''
$script:lastUpdateTry = [datetime]::MinValue
$script:guardTry = [datetime]::MinValue
$script:guardOk = $false
$script:beatAt = [datetime]::MinValue
$script:confirmed = $false
function Read-UpdJson($n) { try { return Get-Content -LiteralPath (Join-Path $UpdDir $n) -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json } catch { return $null } }
# 讓看守知道主程式還活著；busy 表示正在做比較久的事
function Set-Beat([string]$what = '') {
    if (-not $what -and ((Get-Date) - $script:beatAt).TotalSeconds -lt 60) { return }
    $script:beatAt = if ($what) { [datetime]::MinValue } else { Get-Date }
    try { [IO.File]::WriteAllText((Join-Path $UpdDir 'beat.txt'), "$what $([Guid]::NewGuid().ToString('N'))".Trim()) } catch {}
}
function Get-FileSha([string]$f) { return (Get-FileHash -LiteralPath $f -Algorithm SHA256 -ErrorAction Stop).Hash.ToLower() }
function Test-Script([string]$f) {
    $e = $null; [void][Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$e)
    if ($e.Count) { throw "$(Split-Path -Leaf $f) 內容有錯（第 $($e[0].Extent.StartLineNumber) 行）" }
}
# 下載到 $dest 並核對。伺服器是還沒有雜湊值清單的舊版時，只檢查大小和內容
function Get-UpdFile([string]$name, [string]$ver, $mf, [string]$dest) {
    Invoke-WebRequest -Uri "$Server/api/agent/file?name=$name&ver=$ver" -Headers @{ 'X-Agent-Key' = $Key } -OutFile $dest -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop
    if ($mf) { if ((Get-FileSha $dest) -ne ([string]$mf.files.$name).ToLower()) { throw "$name 檔案驗證失敗，已丟棄" } }
    if ($name -like '*.ps1') {
        $txt = Get-Content -LiteralPath $dest -Raw -Encoding UTF8
        if (-not $txt -or $txt.Length -lt 500 -or $txt -notmatch 'PCWatch') { throw "$name 下載內容不正確" }
        Test-Script $dest
    }
}
function Get-Manifest([string]$ver) {
    try { return Invoke-RestMethod -Uri "$Server/api/agent/manifest?ver=$ver" -Headers @{ 'X-Agent-Key' = $Key } -UseBasicParsing -TimeoutSec 20 -ErrorAction Stop }
    catch { $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch {}; if ($code -eq 404 -or $code -eq 401) { return $null }; throw }
}
function Update-Self([string]$ver, [bool]$retry = $false) {
    if (-not $ver -or $ver -eq $AgentVer -or $ver -eq $script:updatedTo) { return }
    if ($ver -notmatch '^[\w.\-]{1,40}$') { return }
    if (Test-Path (Join-Path $UpdDir 'pending.json')) { return }   # 上一次更新還沒確認完
    $bad = Read-UpdJson 'bad.json'
    if ($bad -and [string]$bad.ver -eq $ver -and -not $retry) { return }   # 這一版在這台失敗過
    if (-not $script:guardOk) { return }   # 看守還沒準備好：新版萬一連不上，沒人能換回舊版，所以先不更新
    if ($script:jobs.Count) { return }   # 派送或下載還在跑，等做完再更新，免得結果不見
    if (((Get-Date) - $script:lastUpdateTry).TotalMinutes -lt 5) { return }  # 下載失敗時別每次回報都重試
    $script:lastUpdateTry = Get-Date
    Set-Beat 'busy'
    $new = Join-Path $UpdDir 'new'; $old = Join-Path $UpdDir 'old'
    try {
        foreach ($d in @($new, $old)) { New-Item -ItemType Directory -Force -Path $d -ErrorAction Stop | Out-Null }
        $mf = Get-Manifest $ver
        if ($mf -and [string]$mf.ver -ne $ver) { throw '伺服器的版本又換了，等下一次' }
        foreach ($n in @('agent.ps1', 'tray.ps1', 'version.txt')) { Get-UpdFile $n $ver $mf (Join-Path $new $n) }
        if (((Get-Content -LiteralPath (Join-Path $new 'version.txt') -TotalCount 1) -join '').Trim() -ne $ver) { throw 'version.txt 與通知的版本不符' }
        # 先留好舊版，確定有存到才往下做
        foreach ($n in @('agent.ps1', 'version.txt')) {
            Copy-Item -LiteralPath (Join-Path $Base $n) -Destination (Join-Path $old $n) -Force -ErrorAction Stop
            if ((Get-FileSha (Join-Path $Base $n)) -ne (Get-FileSha (Join-Path $old $n))) { throw '舊版沒有備份成功，先不更新' }
        }
        if (Test-Path $TrayFile) { Copy-Item -LiteralPath $TrayFile -Destination (Join-Path $old 'tray.ps1') -Force -ErrorAction Stop }
        @{ ver = $ver; from = $AgentVer; tries = 0 } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $UpdDir 'pending.json') -Encoding UTF8 -ErrorAction Stop
        # version.txt 最後換：看守用它判斷有沒有換完
        foreach ($n in @('agent.ps1', 'version.txt')) { Copy-Item -LiteralPath (Join-Path $new $n) -Destination (Join-Path $Base $n) -Force -ErrorAction Stop }
        if (Test-Path $TrayFile) { try { Copy-Item -LiteralPath (Join-Path $new 'tray.ps1') -Destination $TrayFile -Force -ErrorAction Stop } catch { Write-Log "更新托盤失敗：$($_.Exception.Message)" } }
        $script:updatedTo = $ver
        Write-Log "已更新到版本 $ver，準備重新啟動"
        Stop-Tray
        # 用一個獨立程序重啟兩個排程工作（本程序隨即結束）
        $restart = "Start-Sleep 2; Stop-ScheduledTask -TaskName 'PCWatch Agent' -EA SilentlyContinue; Start-ScheduledTask -TaskName 'PCWatch Agent' -EA SilentlyContinue; Start-ScheduledTask -TaskName 'PCWatch Tray' -EA SilentlyContinue"
        Start-Process powershell.exe -ArgumentList '-NoProfile', '-WindowStyle', 'Hidden', '-Command', $restart -WindowStyle Hidden
        Start-Sleep -Seconds 1
        exit 0
    } catch {
        Write-Log "自動更新失敗：$($_.Exception.Message)"
        # 換到一半才失敗（例如硬碟滿）：立刻放回舊的，還是不行就交給看守
        if (Test-Path (Join-Path $UpdDir 'pending.json')) {
            try {
                foreach ($n in @('agent.ps1', 'version.txt')) { Copy-Item -LiteralPath (Join-Path $old $n) -Destination (Join-Path $Base $n) -Force -ErrorAction Stop }
                Remove-Item -LiteralPath (Join-Path $UpdDir 'pending.json') -Force
            } catch {}
        }
        Remove-Item "$new\*" -Force -ErrorAction SilentlyContinue
    }
}
# 第一次成功連上看板：新版沒問題，不用退回了
function Confirm-Update {
    if ($script:confirmed) { return }
    $script:confirmed = $true
    $p = Read-UpdJson 'pending.json'
    if (-not $p) { return }
    if ([string]$p.ver -ne $AgentVer) { $script:confirmed = $false; return }
    Remove-Item -LiteralPath (Join-Path $UpdDir 'pending.json'), (Join-Path $UpdDir 'bad.json') -Force -ErrorAction SilentlyContinue
    Write-Log "版本 $AgentVer 連線正常"
}
# 看守程式：和主程式同一版才更新它，不然還沒輪到這台更新時會先拿到新的看守
function Ensure-Guard {
    if (((Get-Date) - $script:guardTry).TotalMinutes -lt $(if ($script:guardOk) { 360 } else { 5 })) { return }
    $script:guardTry = Get-Date
    try {
        $g = Join-Path $Base 'guard.ps1'
        $mf = Get-Manifest $AgentVer
        # 這台還沒有看守：先拿伺服器現有的，不然會一直等不到、也就永遠不能更新
        if ($mf -and ([string]$mf.ver -eq $AgentVer -or -not (Test-Path $g)) -and $mf.files.'guard.ps1' -and (-not (Test-Path $g) -or (Get-FileSha $g) -ne [string]$mf.files.'guard.ps1')) {
            $t = Join-Path $UpdDir 'guard.new.ps1'
            Get-UpdFile 'guard.ps1' $AgentVer $mf $t
            Move-Item -LiteralPath $t -Destination $g -Force -ErrorAction Stop
            Write-Log '已更新看守程式'
        }
        if (-not (Test-Path $g)) { return }
        if (-not (Get-ScheduledTask -TaskName 'PCWatch Guard' -ErrorAction SilentlyContinue)) {
            $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$g`""
            $tr = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 5)
            $p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
            $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 4) -MultipleInstances IgnoreNew
            Register-ScheduledTask -TaskName 'PCWatch Guard' -Action $a -Trigger $tr -Principal $p -Settings $s -Force -ErrorAction Stop | Out-Null
            Write-Log '已建立看守排程'
        }
        if ([string](Get-ScheduledTask -TaskName 'PCWatch Guard' -ErrorAction Stop).State -eq 'Disabled') { $script:guardOk = $false; Write-Log '看守排程被停用，這台先不自動更新'; return }
        $script:guardOk = $true
    } catch { $script:guardOk = $false; Write-Log "建立看守失敗：$($_.Exception.Message)" }
}
function Get-UpdReport {
    $b = Read-UpdJson 'bad.json'
    return @{ wol = $true; guard = $script:guardOk; bad = [string]$b.ver; why = [string]$b.why }
}

# ---------- 鎖定：SYSTEM 不能直接鎖使用者畫面，改用在使用者工作階段執行的排程工作 ----------
function Register-LockTask {
    try {
        $users = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
        $a = New-ScheduledTaskAction -Execute 'rundll32.exe' -Argument 'user32.dll,LockWorkStation'
        $p = New-ScheduledTaskPrincipal -GroupId $users -RunLevel Limited
        $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances Parallel
        Register-ScheduledTask -TaskName 'PCWatch Lock' -Action $a -Principal $p -Settings $s -Force | Out-Null
    } catch { Write-Log "建立鎖定工作失敗：$($_.Exception.Message)" }
}

# ---------- 學生端托盤：透過 C:\ProgramData\PCWatchTray 交換資料 ----------
# status.json  電腦端寫：連線狀態（托盤讀）
# msgs\*.json  電腦端寫：要顯示給學生的訊息（托盤讀）
# inbox\       托盤寫：alive-*.txt 心跳、help-*.json 求助（電腦端讀）
$TrayDir = Join-Path $env:ProgramData 'PCWatchTray'
$script:trayState = $null
$script:trayWriteAt = [datetime]::MinValue
$script:lastHelpAt = [datetime]::MinValue

function Test-TrayAlive {
    $inbox = Join-Path $TrayDir 'inbox'
    if (-not (Test-Path $inbox)) { return $false }
    $limit = (Get-Date).AddSeconds(-20)
    return [bool](Get-ChildItem $inbox -Filter 'alive-*.txt' -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -gt $limit })
}

function Write-TrayStatus([bool]$connected) {
    if (-not (Test-Path $TrayDir)) { return }
    if ($connected -eq $script:trayState -and ((Get-Date) - $script:trayWriteAt).TotalSeconds -lt 15) { return }
    try {
        @{ connected = $connected; at = (Get-Date).ToString('s'); ver = $AgentVer } | ConvertTo-Json -Compress |
            Set-Content -Path (Join-Path $TrayDir 'status.json') -Encoding UTF8
        $script:trayState = $connected; $script:trayWriteAt = Get-Date
        # 清掉 2 分鐘前的舊訊息
        $old = (Get-Date).AddMinutes(-2)
        Get-ChildItem (Join-Path $TrayDir 'msgs') -Filter '*.json' -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -lt $old } | Remove-Item -Force -ErrorAction SilentlyContinue
    } catch {}
}

# 讀取學生送出的求助，同一台電腦 60 秒內只收一則
function Get-HelpRequests {
    $out = @()
    $inbox = Join-Path $TrayDir 'inbox'
    if (-not (Test-Path $inbox)) { return $out }
    foreach ($f in @(Get-ChildItem $inbox -Filter 'help-*.json' -ErrorAction SilentlyContinue | Sort-Object Name)) {
        try {
            $j = Get-Content $f.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
            $text = ([string]$j.text).Trim()
            if ($text.Length -gt 300) { $text = $text.Substring(0, 300) }
            if ($text -and ((Get-Date) - $script:lastHelpAt).TotalSeconds -ge 60) {
                $out += @{ user = [string]$j.user; text = $text }
                $script:lastHelpAt = Get-Date
            }
        } catch {}
        Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue
    }
    return $out
}

# ---------- 托盤看守：學生關掉托盤就重開，並回報 ----------
$script:trayCheckAt = [datetime]::MinValue
$script:trayUser = ''
$script:trayUserSince = Get-Date
$script:traySeenAlive = $false
$script:trayRestartAt = [datetime]::MinValue
$script:traySilentTries = 0
$script:trayDeaths = @()

function Restart-Tray {
    try { Start-ScheduledTask -TaskName 'PCWatch Tray' -ErrorAction Stop } catch { Write-Log "重開托盤失敗：$($_.Exception.Message)" }
    $script:trayRestartAt = Get-Date
}

# ---------- 截圖：請托盤截圖，再把圖片上傳伺服器 ----------
function Get-Screenshot($cid) {
    if (-not (Test-TrayAlive)) {
        Restart-Tray
        throw '托盤沒有在執行（可能在登入畫面，或剛被關掉），已嘗試重開，請幾秒後再截一次'
    }
    $reqDir = Join-Path $TrayDir 'shotreq'
    $inbox = Join-Path $TrayDir 'inbox'
    New-Item -ItemType Directory -Force -Path $reqDir | Out-Null
    $req = Join-Path $reqDir "$cid.txt"
    $jpg = Join-Path $inbox "shot-$cid.jpg"
    $errf = Join-Path $inbox "shot-$cid.err"
    Remove-Item $jpg, $errf -Force -ErrorAction SilentlyContinue
    Set-Content -Path $req -Value (Get-Date).ToString('s') -Encoding UTF8

    $deadline = (Get-Date).AddSeconds(12)
    $bytes = $null
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 400
        if (Test-Path $errf) { $m = Get-Content $errf -Raw -ErrorAction SilentlyContinue; Remove-Item $req, $errf -Force -ErrorAction SilentlyContinue; throw "托盤截圖失敗：$($m.Trim())" }
        if (Test-Path $jpg) {
            try { $bytes = [IO.File]::ReadAllBytes($jpg) } catch { continue }  # 可能還在寫入
            if ($bytes.Length -gt 0) { break }
        }
    }
    Remove-Item $req -Force -ErrorAction SilentlyContinue
    if (-not $bytes) { throw '截圖逾時（托盤沒有回應）' }

    try {
        Invoke-RestMethod -Uri "$Server/api/agent/shot" -Method Post -UseBasicParsing -Body $bytes `
            -ContentType 'image/jpeg' -Headers @{ 'X-Agent-Key' = $Key; 'X-Machine-Id' = $id } -TimeoutSec 30 | Out-Null
    } finally { Remove-Item $jpg -Force -ErrorAction SilentlyContinue }
    return [math]::Round($bytes.Length / 1024)
}

function Watch-Tray($events) {
    if (-not (Test-Path $TrayDir)) { return }
    $now = Get-Date
    if (($now - $script:trayCheckAt).TotalSeconds -lt 10) { return }
    $script:trayCheckAt = $now

    $user = ''
    try { $user = [string](Get-CimInstance Win32_ComputerSystem).UserName } catch {}
    if ($user -ne $script:trayUser) {
        # 換人登入或登出：重新開始追蹤
        $script:trayUser = $user; $script:trayUserSince = $now
        $script:traySeenAlive = $false; $script:traySilentTries = 0
    }
    if (-not $user) { return }

    $short = ($user -split '\\')[-1] -replace '[^\w\-]', '_'
    $f = Join-Path $TrayDir "inbox\alive-$short.txt"
    $alive = $false
    if (Test-Path $f) { $alive = (Get-Item $f).LastWriteTime -gt $now.AddSeconds(-20) }
    if ($alive) { $script:traySeenAlive = $true; return }
    if (($now - $script:trayRestartAt).TotalSeconds -lt 30) { return }

    if ($script:traySeenAlive) {
        # 原本有在跑，現在不見了：被關掉
        [void]$events.Add(@{ kind = 'tray'; user = $user })
        $script:traySeenAlive = $false
        # 一小時內最多重開 3 次。一直被關掉或被防毒擋掉時，不要沒完沒了地重開
        $script:trayDeaths = @($script:trayDeaths | Where-Object { ($now - $_).TotalMinutes -lt 60 }) + $now
        if ($script:trayDeaths.Count -le 3) { Restart-Tray }
        elseif ($script:trayDeaths.Count -eq 4) { Write-Log '托盤一小時內已經不見 4 次，先不重開（可能被防毒擋掉）'; $script:traySilentTries = 3 }
    } elseif (($now - $script:trayUserSince).TotalSeconds -gt 60 -and $script:traySilentTries -lt 3) {
        # 登入超過一分鐘還沒出現：安靜補開
        $script:traySilentTries++
        Restart-Tray
    }
}

# 顯示訊息給學生：托盤有在跑就交給托盤（家用版也能用），不然用 msg.exe
function Send-Msg($text) {
    if (Test-TrayAlive) {
        try {
            $dir = Join-Path $TrayDir 'msgs'
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
            @{ text = $text; at = (Get-Date).ToString('s') } | ConvertTo-Json -Compress |
                Set-Content -Path (Join-Path $dir ('{0}.json' -f [DateTime]::UtcNow.Ticks)) -Encoding UTF8
            return 'tray'
        } catch {}
    }
    $msg = Join-Path $env:SystemRoot 'System32\msg.exe'
    if (-not (Test-Path $msg)) { return $null }
    & $msg '*' '/TIME:120' $text 2>$null
    return 'msg'
}

# ---------- 找 UltraVNC ----------
function Find-WinVnc {
    foreach ($p in @(
        'C:\Program Files\uvnc bvba\UltraVNC\winvnc.exe',
        'C:\Program Files\uvnc\UltraVNC\winvnc.exe',
        'C:\Program Files (x86)\uvnc bvba\UltraVNC\winvnc.exe',
        'C:\Program Files\UltraVNC\winvnc.exe'
    )) { if (Test-Path $p) { return $p } }
    try {
        $svc = Get-CimInstance Win32_Service -Filter "Name='uvnc_service'" -ErrorAction SilentlyContinue
        if ($svc -and $svc.PathName) {
            $pp = ($svc.PathName -replace '"', '').Trim()
            if ($pp -match '(?i)^(.*winvnc\.exe)') { if (Test-Path $matches[1]) { return $matches[1] } }
        }
    } catch {}
    return $null
}
# ---------- 遠端控制中繼（跨 NAT）：agent 主動連回伺服器，轉接本機 UltraVNC ----------
$script:relays = @()
function Connect-Tcp([string]$h, [int]$p, [int]$ms) {
    $t = New-Object Net.Sockets.TcpClient
    try {
        $ar = $t.BeginConnect($h, $p, $null, $null)
        if (-not $ar.AsyncWaitHandle.WaitOne($ms)) { throw '連線逾時' }
        $t.EndConnect($ar); $t.NoDelay = $true
        return $t
    } catch { $t.Close(); throw }
}
function Start-VncRelay([string]$token, [int]$vncPort) {
    $vnc = $null; $srv = $null
    try {
        try { $vnc = Connect-Tcp '127.0.0.1' $vncPort 3000 }
        catch { throw "這台電腦的 UltraVNC 沒有在 $vncPort 埠回應（服務沒跑或沒裝）" }
        $u = [Uri]$Server
        try { $srv = Connect-Tcp $u.DnsSafeHost $u.Port 5000 }
        catch { throw "連不到伺服器 $($u.Host):$($u.Port)" }
        $st = $srv.GetStream()
        if ($u.Scheme -eq 'https') {
            $ssl = New-Object Net.Security.SslStream($st, $false, [Net.Security.RemoteCertificateValidationCallback]{ $true })
            $ssl.AuthenticateAsClient($u.DnsSafeHost, $null, [Security.Authentication.SslProtocols]::Tls12, $false)
            if ($Pin) {
                $sha = [Security.Cryptography.SHA256]::Create().ComputeHash($ssl.RemoteCertificate.GetRawCertData())
                if (([BitConverter]::ToString($sha) -replace '-', '') -ne $Pin) { throw '伺服器憑證不符' }
            }
            $st = $ssl
        }
        $req = "GET /api/agent/vnc-relay?id=$([Uri]::EscapeDataString($id))&token=$token HTTP/1.1`r`nHost: $($u.Authority)`r`nConnection: Upgrade`r`nUpgrade: pcwatch-vnc`r`nX-Agent-Key: $Key`r`n`r`n"
        $b = [Text.Encoding]::ASCII.GetBytes($req)
        $st.Write($b, 0, $b.Length); $st.Flush()
        # 一次讀一個位元組，才不會吃掉標頭後面的 VNC 資料
        $srv.ReceiveTimeout = 8000
        $hd = New-Object Text.StringBuilder
        while (-not $hd.ToString().EndsWith("`r`n`r`n")) {
            $x = $st.ReadByte()
            if ($x -lt 0 -or $hd.Length -gt 4096) { throw '伺服器沒有接受中繼連線' }
            [void]$hd.Append([char]$x)
        }
        if ($hd.ToString() -notmatch '^HTTP/1\.1 101') { throw "伺服器拒絕中繼：$(($hd.ToString() -split "`r`n")[0])" }
        $srv.ReceiveTimeout = 0
        $vs = $vnc.GetStream()
        # 兩個方向各一個 .NET 背景工作，不會卡住主迴圈
        $script:relays += @{ vnc = $vnc; srv = $srv; st = $st; up = $vs.CopyToAsync($st, 65536); down = $st.CopyToAsync($vs, 65536) }
    } catch {
        if ($vnc) { $vnc.Close() }
        if ($srv) { $srv.Close() }
        throw
    }
}
function Clear-VncRelays {
    $script:relays = @(foreach ($r in $script:relays) {
        if ($r.up.IsCompleted -or $r.down.IsCompleted) {
            try { $r.st.Dispose() } catch {}
            $r.srv.Close(); $r.vnc.Close()
        } else { $r }
    })
}

# ---------- UltraVNC 看門狗 + 設定同步 ----------
function Ensure-UvncService {
    try {
        $svc = Get-Service -Name 'uvnc_service' -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -ne 'Running') {
            Start-Service -Name 'uvnc_service' -ErrorAction SilentlyContinue
            Write-Log 'uvnc_service 未在執行，已自動拉起'
        }
    } catch {}
}
# UltraVNC 1.8 起以服務執行時只讀 C:\ProgramData\UltraVNC\ultravnc.ini；
# 舊版讀安裝資料夾。PCWatch 的密碼寫在安裝資料夾那份，這裡同步過去。
function Set-IniValue([string]$text, [string]$section, [string]$key, [string]$value) {
    $out = New-Object Collections.Generic.List[string]
    $in = $false; $done = $false
    foreach ($line in ($text.TrimEnd() -split "`r?`n")) {
        if ($line -match '^\s*\[(.+?)\]\s*$') {
            if ($in -and -not $done) { $out.Add("$key=$value"); $done = $true }
            $in = ($matches[1] -eq $section)
        } elseif ($in -and $line -match ('^\s*' + [regex]::Escape($key) + '\s*=')) {
            if (-not $done) { $out.Add("$key=$value"); $done = $true }
            continue
        }
        $out.Add($line)
    }
    if (-not $done) { if (-not $in) { $out.Add("[$section]") }; $out.Add("$key=$value") }
    return (($out -join "`r`n") + "`r`n")
}
function Ensure-UvncConfig {
    try {
        $w = Find-WinVnc; if (-not $w) { return }
        $enc = [Text.Encoding]::Default
        $local = Join-Path (Split-Path $w) 'ultravnc.ini'
        $shared = Join-Path $env:ProgramData 'UltraVNC\ultravnc.ini'
        $pw = ''
        if ((Test-Path $local) -and ([IO.File]::ReadAllText($local, $enc) -match '(?im)^\s*passwd\s*=\s*([0-9A-F]{18})\s*$')) {
            # 舊版 PCWatch 的檢查碼固定寫 00，Windows 會當成沒有密碼；這裡用正確的檢查碼重寫
            $hex = $matches[1].Substring(0, 16).ToUpper(); $sum = 0
            for ($i = 0; $i -lt 16; $i += 2) { $sum = ($sum + [Convert]::ToInt32($hex.Substring($i, 2), 16)) -band 0xFF }
            $pw = $hex + $sum.ToString('X2')
        }
        $todo = @{}
        foreach ($f in @($local, $shared)) {
            if (-not (Test-Path $f)) { continue }
            $old = [IO.File]::ReadAllText($f, $enc)
            $new = $old
            $want = @(@('admin', 'DisableTrayIcon', '1'), @('admin', 'AllowLoopback', '1'), @('admin', 'Secure', '0'), @('poll', 'TurboMode', '0'))
            if ($pw) { $want += ,@('ultravnc', 'passwd', $pw) }
            foreach ($k in $want) {
                $cur = Set-IniValue $new $k[0] $k[1] $k[2]
                if (($cur -replace '\s', '') -ne ($new -replace '\s', '')) { $new = $cur }
            }
            if ($new -ne $old) { $todo[$f] = $new }
        }
        if (-not $todo.Count) { return }
        Stop-Service -Name 'uvnc_service' -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 800
        Get-Process -Name 'winvnc' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300
        foreach ($f in $todo.Keys) {
            for ($i = 0; $i -lt 5; $i++) {
                try { [IO.File]::WriteAllText($f, $todo[$f], $enc); Write-Log "已更新 UltraVNC 設定：$f"; break } catch { Start-Sleep -Milliseconds 400 }
            }
        }
    } catch { Write-Log "更新 UltraVNC 設定失敗：$($_.Exception.Message)" }
    finally { Start-Service -Name 'uvnc_service' -ErrorAction SilentlyContinue }
}

# ---------- 教室：傳檔案、打開／關閉軟體 ----------
# 找出要打開的東西：網址、完整路徑、或只給名稱（例如 winword）
function Resolve-OpenTarget([string]$t, [string]$a) {
    $t = $t.Trim().Trim('"')
    if ($t -match '^https?://') {
        return @{ exe = "$env:SystemRoot\System32\rundll32.exe"; arg = "url.dll,FileProtocolHandler $(([Uri]$t).AbsoluteUri)"; dir = '' }
    }
    $t = [Environment]::ExpandEnvironmentVariables($t)
    $full = ''
    if ([IO.Path]::IsPathRooted($t)) {
        if (-not (Test-Path -LiteralPath $t)) { throw "這台找不到 $t" }
        $full = $t
    } else {
        if ($t -match '[\\/]') { throw '請填完整路徑，或只填程式名稱' }
        $n = $t -replace '\.exe$', ''
        foreach ($k in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths')) {
            $v = ''
            try { $v = [string](Get-Item -LiteralPath "$k\$n.exe" -ErrorAction Stop).GetValue('') } catch {}
            $v = [Environment]::ExpandEnvironmentVariables($v.Trim('"'))
            if ($v -and (Test-Path -LiteralPath $v)) { $full = $v; break }
        }
        if (-not $full) {
            foreach ($d in @("$env:SystemRoot\System32", $env:SystemRoot)) {
                if (Test-Path -LiteralPath "$d\$n.exe") { $full = "$d\$n.exe"; break }
            }
        }
        if (-not $full) {
            $lnk = @(Get-StartMenuLinks | Where-Object { $_.n -eq $n }) | Select-Object -First 1
            if ($lnk) { $full = $lnk.p }
        }
        if (-not $full) { throw "這台沒有安裝 $t" }
    }
    if ($full -match '\.exe$') { return @{ exe = $full; arg = $a; dir = (Split-Path -Parent $full) } }
    # 文件、網頁、捷徑、資料夾：交給檔案總管用預設程式打開
    return @{ exe = "$env:SystemRoot\explorer.exe"; arg = "`"$full`""; dir = '' }
}

function Get-StartMenuLinks {
    foreach ($d in @([Environment]::GetFolderPath('CommonPrograms'), [Environment]::GetFolderPath('CommonDesktopDirectory'))) {
        if (-not $d) { continue }
        Get-ChildItem -LiteralPath $d -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue |
            Where-Object { $_.BaseName -notmatch '(?i)uninstall|解除安裝|移除' } | ForEach-Object { @{ n = $_.BaseName; p = $_.FullName } }
    }
}

# 在學生的畫面上執行：SYSTEM 沒有畫面，所以用「登入中的使用者」身分的排程工作（和鎖定同一種作法）
function Start-OnScreen($x) {
    if (-not (Get-Process -Name 'explorer' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })) { throw '目前沒有人登入，無法打開' }
    $users = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
    $o = @{ Execute = $x.exe }
    if ($x.arg) { $o.Argument = $x.arg }
    if ($x.dir) { $o.WorkingDirectory = $x.dir }
    $a = New-ScheduledTaskAction @o
    $p = New-ScheduledTaskPrincipal -GroupId $users -RunLevel Limited
    $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances Parallel -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName 'PCWatch Open' -Action $a -Principal $p -Settings $s -Force -ErrorAction Stop | Out-Null
    $t0 = (Get-Date).AddSeconds(-2)
    Start-ScheduledTask -TaskName 'PCWatch Open' -ErrorAction Stop
    # 等它真的跑起來；找不到檔案、權限不足會是 0x8 開頭的代碼
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 300
        $code = 267011
        try {
            $ti = Get-ScheduledTaskInfo -TaskName 'PCWatch Open' -ErrorAction Stop
            if ($ti.LastRunTime -ge $t0) { $code = [int64]$ti.LastTaskResult }   # 不要讀到上一次的結果
        } catch {}
        if ($code -lt 0) { $code += 4294967296 }
        if ($code -ge 2147483648) { throw ('Windows 無法啟動（代碼 0x{0:X8}）' -f $code) }
        if ($code -ne 267011) { return }
    }
    throw 'Windows 沒有啟動這個工作'
}

function Close-App([string]$name) {
    $name = $name.Trim() -replace '\.exe$', ''
    if ($name -match '[*?]' -or @('explorer', 'powershell', 'winlogon', 'csrss', 'dwm', 'sihost', 'svchost', 'winvnc', 'lsass', 'services') -contains $name) { throw "$name 不能關閉" }
    $ps = @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
    if (-not $ps.Count) { return "$name 沒有在執行" }
    $ps | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
    if (@($ps | Where-Object { -not $_.HasExited }).Count) { throw "$name 關不掉" }
    return "已關閉 $name"
}

# 下載在另一個程序裡跑，大檔案才不會讓監控停住
function Start-ClassFiles($c) {
    New-Item -ItemType Directory -Force -Path $DeployDir | Out-Null
    $jobF = Join-Path $DeployDir "$($c.cid).job"
    @{ cid = $c.cid; files = @($c.args.files | ForEach-Object { @{ fid = [string]$_.fid; rel = [string]$_.rel; size = [int64]$_.size; sha = [string]$_.sha } }); dest = [string]$c.args.dest; open = [bool]$c.args.open } | ConvertTo-Json -Depth 5 | Set-Content -Path $jobF -Encoding UTF8
    $proc = Start-Process powershell.exe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$Base\agent.ps1`"", '-Job', "`"$jobF`"" -WindowStyle Hidden -PassThru
    $script:jobs[$c.cid] = @{ proc = $proc; out = ''; err = ''; res = (Join-Path $DeployDir "$($c.cid).res"); cid = $c.cid; name = [string]$c.args.label; started = Get-Date; timeout = 3500 }
}

# 維護工作：參數由伺服器給 JSON 字串，原樣寫進檔案，讓另一個程序去跑
function Start-Maint($c) {
    New-Item -ItemType Directory -Force -Path $DeployDir | Out-Null
    $jobF = Join-Path $DeployDir "$($c.cid).job"
    Set-Content -LiteralPath $jobF -Value ([string]$c.args.json) -Encoding UTF8
    $proc = Start-Process powershell.exe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$Base\agent.ps1`"", '-Job', "`"$jobF`"" -WindowStyle Hidden -PassThru
    $script:jobs[$c.cid] = @{ proc = $proc; out = ''; err = ''; res = (Join-Path $DeployDir "$($c.cid).res"); cid = $c.cid; name = [string]$c.args.label; started = Get-Date; timeout = [math]::Max(60, [int]$c.args.timeout) }
}

function Get-ClassFile([string]$fid, [string]$dest, [string]$sha) {
    $until = (Get-Date).AddMinutes(50)
    while ($true) {
        $wc = New-Object Net.WebClient
        $wc.Headers.Add('X-Agent-Key', $Key)
        try { $wc.DownloadFile("$Server/api/agent/classfile?fid=$fid", $dest); break }
        catch {
            # 503 = 太多台同時下載，隔幾秒再試；斷線最多也等到期限
            $e = $_.Exception; while ($e -and -not ($e -is [Net.WebException])) { $e = $e.InnerException }
            $code = 0; if ($e -and $e.Response) { $code = [int]$e.Response.StatusCode }
            if ($code -and $code -ne 503) { throw "伺服器上找不到檔案（$code）" }
            $script:dlFail = if ($code) { 0 } else { $script:dlFail + 1 }
            if ($script:dlFail -ge 5 -or (Get-Date) -gt $until) { throw '下載失敗，連線中斷' }
            Start-Sleep -Milliseconds (Get-Random -Minimum 1500 -Maximum 4000)
        } finally { $wc.Dispose() }
    }
    if ((Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.ToLower() -ne $sha.ToLower()) { throw '檔案驗證失敗，已丟棄' }
}

function Invoke-ClassFiles($j) {
    $script:dlFail = 0
    $work = Join-Path $DeployDir "$($j.cid).d"
    try {
        $public = -not $j.dest
        $root = if ($public) { Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) '老師派送' } else { $j.dest }
        if (Test-Path -LiteralPath $root) {
            if ((Get-Item -LiteralPath $root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$root 是捷徑資料夾，為了安全不放進去" }
        } else {
            New-Item -ItemType Directory -Force -Path $root -ErrorAction Stop | Out-Null
            if ($public) { & icacls.exe $root /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null }   # 讓學生能修改、存檔
        }
        $root = (Get-Item -LiteralPath $root -Force).FullName
        $files = @($j.files)
        $need = 0; foreach ($f in $files) { $need += [int64]$f.size }
        try { $free = (New-Object IO.DriveInfo([IO.Path]::GetPathRoot($root))).AvailableFreeSpace } catch { $free = [int64]::MaxValue }
        if ($free -lt $need * 2 + 200MB) { throw '硬碟空間不足' }

        # 同一個資料夾的檔案要一起改名，網頁裡的圖片連結才不會斷
        $groups = [ordered]@{}
        foreach ($f in $files) {
            $parts = @(([string]$f.rel) -split '[\\/]')
            if ($parts -contains '..' -or $parts -contains '' -or $f.rel -match '[:*?"<>|]') { throw "檔名不能用：$($f.rel)" }
            if (-not $groups.Contains($parts[0])) { $groups[$parts[0]] = New-Object Collections.ArrayList }
            [void]$groups[$parts[0]].Add(@{ f = $f; sub = ($parts[1..($parts.Count)] -join [IO.Path]::DirectorySeparatorChar) })
        }
        New-Item -ItemType Directory -Force -Path $work | Out-Null
        $placed = @(); $same = 0; $n = 0
        foreach ($top in @($groups.Keys)) {
            $items = $groups[$top]
            $target = Join-Path $root $top
            # 已經有一模一樣的就沿用，重送才不會越送越多份
            $all = Test-Path -LiteralPath $target
            foreach ($i in $items) {
                if (-not $all) { break }
                $fp = if ($i.sub) { Join-Path $target $i.sub } else { $target }
                $all = (Test-Path -LiteralPath $fp -PathType Leaf) -and (Get-FileHash -LiteralPath $fp -Algorithm SHA256).Hash.ToLower() -eq ([string]$i.f.sha).ToLower()
            }
            if ($all) { $same++; $placed += $target; continue }
            foreach ($i in $items) { $i.tmp = Join-Path $work ([string]$n); $n++; Get-ClassFile $i.f.fid $i.tmp $i.f.sha }
            # 同名但內容不同：不覆蓋，自動加編號
            $k = 2
            while (Test-Path -LiteralPath $target) {
                $isDir = [bool]$items[0].sub
                $base = if ($isDir) { $top } else { [IO.Path]::GetFileNameWithoutExtension($top) }
                $ext = if ($isDir) { '' } else { [IO.Path]::GetExtension($top) }
                $target = Join-Path $root "$base ($k)$ext"; $k++
            }
            foreach ($i in $items) {
                $fp = if ($i.sub) { Join-Path $target $i.sub } else { $target }
                $dir = Split-Path -Parent $fp
                if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null }
                Copy-Item -LiteralPath $i.tmp -Destination $fp -ErrorAction Stop
                Remove-Item -LiteralPath $i.tmp -Force -ErrorAction SilentlyContinue
            }
            if (-not $public) { & icacls.exe $target /grant '*S-1-5-32-545:(OI)(CI)M' /T /C /Q | Out-Null }
            $placed += $target
        }
        $msg = if ($same -eq $placed.Count) { '這台已經有相同的檔案' } else { '已放到 ' + $(if ($public) { '桌面的「老師派送」' } else { $root }) }
        if ($j.open) {
            $o = $root
            if ($placed.Count -eq 1) {
                $o = $placed[0]
                if (Test-Path -LiteralPath $o -PathType Container) {
                    $h = @(Get-ChildItem -LiteralPath $o -File | Where-Object { $_.Extension -match '^\.html?$' })
                    $ix = $h | Where-Object { $_.BaseName -eq 'index' } | Select-Object -First 1
                    if ($ix) { $o = $ix.FullName } elseif ($h.Count -eq 1) { $o = $h[0].FullName }
                }
            }
            # 有加參數的 .exe 不會走到這裡；直接打開檔案
            try { Start-OnScreen (Resolve-OpenTarget $o ''); $msg += '，並已打開' }
            catch { return @{ ok = $false; msg = "$msg，但沒有打開：$($_.Exception.Message)" } }
        }
        return @{ ok = $true; msg = $msg }
    } catch { return @{ ok = $false; msg = $_.Exception.Message } }
    finally { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---------- 執行遠端指令 ----------
# 幫同網段關著的電腦送開機訊號（FF x6 + MAC x16），從每一張網卡廣播
function Send-Wol($macs) {
    $n = 0
    $ads = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' })
    $list = @($macs | ForEach-Object { ([string]$_) -replace '[^0-9A-Fa-f]', '' } | Where-Object { $_.Length -eq 12 })
    foreach ($a in $ads) {
        $u = $null
        try {
            $u = New-Object Net.Sockets.UdpClient (New-Object Net.IPEndPoint ([Net.IPAddress]::Parse($a.IPAddress)), 0)
            $u.EnableBroadcast = $true
            # 這個網段的廣播位址
            $b = [Net.IPAddress]::Parse($a.IPAddress).GetAddressBytes(); $left = [int]$a.PrefixLength
            for ($i = 0; $i -lt 4; $i++) { $k = [Math]::Max(0, [Math]::Min(8, $left - 8 * $i)); $b[$i] = $b[$i] -bor ([int][Math]::Pow(2, 8 - $k) - 1) }
            foreach ($t in 1..3) {
                foreach ($h in $list) {
                    $mac = [byte[]]@(0..5 | ForEach-Object { [Convert]::ToByte($h.Substring($_ * 2, 2), 16) })
                    $p = [byte[]]((, 0xFF * 6) + ($mac * 16))
                    foreach ($d in @([Net.IPAddress]::Broadcast, (New-Object Net.IPAddress (, [byte[]]$b)))) { foreach ($port in 9, 7) { try { [void]$u.Send($p, $p.Length, (New-Object Net.IPEndPoint $d, $port)); $n++ } catch {} } }
                }
                Start-Sleep -Milliseconds 200
            }
        } catch { } finally { if ($u) { $u.Close() } }
    }
    if (-not $n) { throw '開機訊號送不出去' }
    return "已代送 $($list.Count) 個開機訊號"
}

function Invoke-Command2($c) {
    $ok = $true; $out = '完成'
    try {
        switch ($c.type) {
            'lock' {
                Start-ScheduledTask -TaskName 'PCWatch Lock' -ErrorAction Stop
                $out = '已鎖定'
                if (-not (Get-CimInstance Win32_ComputerSystem).UserName) { $out = '目前沒有人登入' }
            }
            'message' {
                $how = Send-Msg $c.args.text
                if ($how -eq 'tray') { $out = '訊息已顯示（托盤）' }
                elseif ($how -eq 'msg') { $out = '訊息已顯示' }
                else { $ok = $false; $out = '無法顯示：托盤沒有在執行，這台電腦也沒有 msg.exe（家用版 Windows）' }
            }
            'shutdown' {
                $t = "管理員將於 $($c.args.delay) 秒後關機。請儲存檔案。 $($c.args.text)"
                & shutdown.exe /s /f /t $c.args.delay /c $t
                $out = "將於 $($c.args.delay) 秒後關機"
            }
            'restart' {
                $t = "管理員將於 $($c.args.delay) 秒後重新開機。請儲存檔案。 $($c.args.text)"
                & shutdown.exe /r /f /t $c.args.delay /c $t
                $out = "將於 $($c.args.delay) 秒後重新開機"
            }
            'cancel' {
                & shutdown.exe /a 2>$null
                $out = '已取消關機或重新開機'
            }
            'kill' {
                if ($c.args.pid) {
                    $p = Get-Process -Id $c.args.pid -ErrorAction Stop
                    if ($c.args.name -and $p.ProcessName -ne $c.args.name) { throw "PID $($c.args.pid) 已經不是 $($c.args.name)" }
                    Stop-Process -Id $p.Id -Force -ErrorAction Stop
                    $out = "已結束 $($p.ProcessName) ($($p.Id))"
                } else {
                    $ps = @(Get-Process -Name $c.args.name -ErrorAction Stop)
                    $ps | Stop-Process -Force -ErrorAction Stop
                    $out = "已結束 $($ps.Count) 個 $($c.args.name)"
                }
            }
            'inventory' { $script:needInv = $true; $out = '下次回報會附上最新盤點' }
            'screenshot' { $kb = Get-Screenshot $c.cid; $out = "已擷取畫面（${kb} KB）" }
            'vncrelay' {
                Start-VncRelay ([string]$c.args.token) ([int]$c.args.port)
                $out = '已連回伺服器，畫面中繼中'
            }
            'classopen' {
                Start-OnScreen (Resolve-OpenTarget ([string]$c.args.target) ([string]$c.args.args))
                $out = '已在畫面上打開'
            }
            'classclose' { $out = Close-App ([string]$c.args.target) }
            'wol' { $out = Send-Wol @($c.args.macs) }
            'startmenu' {
                $apps = @(Get-StartMenuLinks | Sort-Object { $_.n } | Select-Object -First 600)
                return @{ cid = $c.cid; ok = $true; msg = "讀到 $($apps.Count) 個項目"; apps = $apps }
            }
            default { $ok = $false; $out = "不認識的指令 $($c.type)" }
        }
    } catch { $ok = $false; $out = $_.Exception.Message }
    return @{ cid = $c.cid; ok = $ok; msg = $out }
}

# ---------- 單次工作（由主程式另外開的程序） ----------
if ($Job) {
    $jj = Get-Content -LiteralPath $Job -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($jj.op) {
        # 維護功能較少用，需要時才向伺服器拿，也就永遠是最新版
        try {
            $mf = Join-Path $Base 'maint.ps1'
            Invoke-WebRequest -Uri "$Server/api/agent/file?name=maint.ps1" -Headers @{ 'X-Agent-Key' = $Key } -OutFile $mf -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop
            . $mf
            $rs = Invoke-Maint $jj
        } catch { $rs = @{ ok = $false; msg = "無法載入維護功能：$($_.Exception.Message)" } }
    } else { $rs = Invoke-ClassFiles $jj }
    $rd = if ($rs.data) { $rs.data | ConvertTo-Json -Depth 6 -Compress } else { '' }
    @{ ok = [bool]$rs.ok; msg = [string]$rs.msg; data = $rd } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $DeployDir "$($jj.cid).res") -Encoding UTF8
    exit 0
}

# 舊的安裝只在開機時啟動一次，那次失敗就整天不見。補上「每 5 分鐘看一次，沒在跑就啟動」；已經在跑時不會重複開
function Ensure-AgentTask {
    try {
        $t = Get-ScheduledTask -TaskName 'PCWatch Agent' -ErrorAction Stop
        if (@($t.Triggers | Where-Object { $_.Repetition -and $_.Repetition.Interval }).Count) { return }
        Set-ScheduledTask -TaskName 'PCWatch Agent' -Trigger @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5))) -ErrorAction Stop | Out-Null
        Write-Log '已加上每 5 分鐘自動檢查啟動'
    } catch { Write-Log "加上自動檢查啟動失敗：$($_.Exception.Message)" }
}

# 停止排程只會結束 conhost，裡面的托盤程式要另外結束，不然新的開不起來
function Stop-Tray {
    Stop-ScheduledTask -TaskName 'PCWatch Tray' -ErrorAction SilentlyContinue
    foreach ($x in @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*PCWatchTray\tray.ps1*' })) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }
}
# 舊的安裝用 powershell.exe 直接開托盤，在 Windows 11 會留下黑色視窗。改由 conhost 開，不顯示視窗
function Ensure-TrayTask {
    try {
        $t = Get-ScheduledTask -TaskName 'PCWatch Tray' -ErrorAction Stop
        if ([string]$t.Actions[0].Execute -like '*conhost*') { return }
        $b = if ([Environment]::OSVersion.Version.Build -ge 17763) { '--headless ' } else { '' }
        $a = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "${b}powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$TrayFile`""
        Set-ScheduledTask -TaskName 'PCWatch Tray' -Action $a -ErrorAction Stop | Out-Null
        Stop-Tray
        Start-ScheduledTask -TaskName 'PCWatch Tray' -ErrorAction SilentlyContinue
        Write-Log '托盤改為不顯示視窗'
    } catch { Write-Log "調整托盤排程失敗：$($_.Exception.Message)" }
}

# ---------- 主迴圈 ----------
Write-Log "啟動，伺服器 $Server"
New-Item -ItemType Directory -Force -Path $UpdDir -ErrorAction SilentlyContinue | Out-Null
Remove-Item (Join-Path $Base 'tray.ps1') -Force -ErrorAction SilentlyContinue   # 0.9.33 以前更新時放錯位置的
Ensure-AgentTask
Ensure-TrayTask
Register-LockTask
Ensure-UvncConfig
$id = Get-MachineId
$script:needInv = $true
$lastInv = [datetime]::MinValue
$lastStat = [datetime]::MinValue
$lastProcs = [datetime]::MinValue
$lastUvnc = [datetime]::MinValue
$wantProcs = $false
$bl = @(); $blv = -1
$results = New-Object System.Collections.ArrayList
$hits = New-Object System.Collections.ArrayList
$helps = New-Object System.Collections.ArrayList
$events = New-Object System.Collections.ArrayList
$usbUse = New-Object System.Collections.ArrayList
$reported = @{}
$prev = Get-NetTotals
$fails = 0

while ($true) {
    $now = Get-Date

    # 流量
    $cur = Get-NetTotals
    $dt = ($cur.t - $prev.t).TotalSeconds
    $net = @{ rx = 0; tx = 0 }
    if ($dt -gt 0.5) {
        $net.rx = [math]::Max(0, [math]::Round(($cur.rx - $prev.rx) / $dt))
        $net.tx = [math]::Max(0, [math]::Round(($cur.tx - $prev.tx) / $dt))
    }
    $prev = $cur

    # 黑名單：每一輪（約 5 秒）檢查使用者工作階段裡的程式
    if ($bl.Count -gt 0) {
        $seen = @{}
        foreach ($p in @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })) {
            foreach ($r in $bl) {
                if ($p.ProcessName -like $r.pattern) {
                    $seen[$p.Id] = $true
                    if (-not $reported.ContainsKey($p.Id)) {
                        $killed = $false
                        if ($r.action -eq 'kill') {
                            try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; $killed = $true } catch {}
                            if ($killed) { Send-Msg "這台電腦不允許使用 $($p.ProcessName)，已被關閉。" | Out-Null }
                        }
                        [void]$hits.Add(@{ name = $p.ProcessName; pid = $p.Id; pattern = $r.pattern; action = $r.action; killed = $killed })
                    }
                    break
                }
            }
        }
        $reported = $seen
    }

    # USB 隨身碟插入
    foreach ($u in @(Get-UsbChanges)) { [void]$events.Add(@{ kind = 'usb'; model = $u.model }) }
    foreach ($u in @(Get-UsbUse)) { [void]$usbUse.Add($u) }

    Clear-VncRelays
    if (($now - $lastUvnc).TotalSeconds -ge 20) { Ensure-UvncService; $lastUvnc = $now }
    $body = @{ id = $id; name = $env:COMPUTERNAME; net = $net; blv = $blv; av = $AgentVer; upd = (Get-UpdReport) }
    Set-Beat
    try {
        if ($script:needInv -or ($now - $lastInv).TotalHours -ge 6) { $body.inv = Get-Inventory }
        if (($now - $lastStat).TotalSeconds -ge 10) { $body.stat = Get-Stat }
        $act = Get-Activity; if ($act) { $body.act = $act }
        if ($wantProcs -or ($now - $lastProcs).TotalSeconds -ge 60) { $body.procs = @(Get-Procs); $body.conns = @(Get-NetConns) }
    } catch { Write-Log "收集資料失敗：$($_.Exception.Message)" }
    foreach ($r in @(Collect-Deploys)) { [void]$results.Add($r) }
    if ($results.Count) { $body.results = @($results) }
    if ($hits.Count) { $body.hits = @($hits) }
    foreach ($h in @(Get-HelpRequests)) { [void]$helps.Add($h) }
    if ($helps.Count) { $body.helps = @($helps) }
    Watch-Tray $events
    if ($events.Count) { $body.events = @($events) }
    if ($usbUse.Count) { $body.usbUse = @($usbUse) }

    try {
        $json = $body | ConvertTo-Json -Depth 6 -Compress
        $resp = Invoke-RestMethod -Uri "$Server/api/agent/sync" -Method Post -UseBasicParsing `
            -Body ([Text.Encoding]::UTF8.GetBytes($json)) -ContentType 'application/json; charset=utf-8' `
            -Headers @{ 'X-Agent-Key' = $Key } -TimeoutSec 20

        # 送出成功才清掉
        if ($body.inv) { $lastInv = $now; $script:needInv = $false }
        if ($body.stat) {
            $lastStat = $now
            # 換網路（筆電換地方、改 IP）就重新盤點，拓樸圖才會跟著變
            if ($script:lastLan -and [string]$body.stat.lan -and [string]$body.stat.lan -ne $script:lastLan) { $script:needInv = $true }
            if ([string]$body.stat.lan) { $script:lastLan = [string]$body.stat.lan }
        }
        if ($body.procs) { $lastProcs = $now }
        $results.Clear(); $hits.Clear(); $helps.Clear(); $events.Clear(); $usbUse.Clear()
        $script:usbOn = [bool]$resp.usb
        Write-TrayStatus $true
        if ($fails -gt 0) { Write-Log '重新連上伺服器' }
        $fails = 0

        if ($resp.bl) {
            $blv = $resp.bl.version
            $bl = @($resp.bl.items | Where-Object { $_.pattern })
        }
        Confirm-Update
        Ensure-Guard
        if ($resp.av) { Update-Self ([string]$resp.av) ([bool]$resp.avRetry) }
        if ($resp.needInv) { $script:needInv = $true }
        $wantProcs = [bool]$resp.procs
        foreach ($c in @($resp.cmds)) {
            if (-not ($c -and $c.cid)) { continue }
            if ($c.type -eq 'deploy') { Set-Beat 'busy'; $r = Start-Deploy $c; if ($r) { [void]$results.Add($r) } }
            elseif ($c.type -eq 'maint') {
                try { Start-Maint $c } catch { [void]$results.Add(@{ cid = $c.cid; ok = $false; msg = "無法開始：$($_.Exception.Message)" }) }
            }
            elseif ($c.type -eq 'classfile') {
                try { Start-ClassFiles $c } catch { [void]$results.Add(@{ cid = $c.cid; ok = $false; msg = "無法開始下載：$($_.Exception.Message)" }) }
            }
            else { [void]$results.Add((Invoke-Command2 $c)) }
        }
        if ($results.Count) { continue }  # 指令結果馬上回報
    } catch {
        $fails++
        if ($fails -eq 1 -or $fails % 60 -eq 0) { Write-Log "連不到伺服器：$($_.Exception.Message)" }
        if ($hits.Count -gt 100) { $hits.Clear() }
        if ($helps.Count -gt 10) { $helps.Clear() }
        if ($events.Count -gt 20) { $events.Clear() }
        if ($usbUse.Count -gt 500) { $usbUse.Clear() }
        Write-TrayStatus $false
        Start-Sleep -Seconds ([math]::Min(30, 5 * $fails))
    }
    Start-Sleep -Milliseconds 200
}
