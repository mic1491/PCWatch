# 設定伺服器電腦：開防火牆，並讓伺服器開機就自動執行（不用登入）。請用系統管理員身分執行。
# 加上 -Https 會產生自簽憑證並改走 HTTPS（連線加密）。
param([switch]$Https)
$ErrorActionPreference = 'Stop'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host '請用「以系統管理員身分執行」開啟 PowerShell。' -ForegroundColor Red; exit 1 }

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Write-Host '找不到 Node.js，請先到 https://nodejs.org 安裝 LTS 版。' -ForegroundColor Red; exit 1 }
$dir = $PSScriptRoot
$cfgPath = Join-Path $dir 'data\config.json'
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
$port = if ($cfg.port) { [int]$cfg.port } else { 8787 }

if (-not (Get-NetFirewallRule -DisplayName 'PCWatch Server' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'PCWatch Server' -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any | Out-Null
}

$rport = if ($cfg.vncReversePort) { [int]$cfg.vncReversePort } else { 8788 }
if (-not (Get-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'PCWatch Reverse VNC' -Direction Inbound -Protocol TCP -LocalPort $rport -Action Allow -Profile Any | Out-Null
}

# ---------- HTTPS：產生自簽憑證 ----------
if ($Https) {
    $ips = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object { $_.IPAddress })
    $names = @($env:COMPUTERNAME) + $ips | Select-Object -Unique
    $cert = New-SelfSignedCertificate -DnsName $names -CertStoreLocation 'Cert:\LocalMachine\My' `
        -FriendlyName 'PCWatch' -NotAfter (Get-Date).AddYears(10) -KeyExportPolicy Exportable
    $pass = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
    $pfx = Join-Path $dir 'data\server.pfx'
    Export-PfxCertificate -Cert $cert -FilePath $pfx -Password (ConvertTo-SecureString $pass -AsPlainText -Force) | Out-Null
    $pin = ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($cert.RawData)) -replace '-', '').ToLower()
    # 寫回 config.json（保留原本的欄位）
    $cfg | Add-Member -NotePropertyName pfxPass -NotePropertyValue $pass -Force
    $cfg | Add-Member -NotePropertyName pin -NotePropertyValue $pin -Force
    $cfg | ConvertTo-Json | Set-Content $cfgPath -Encoding UTF8
    Remove-Item "Cert:\LocalMachine\My\$($cert.Thumbprint)" -Force -ErrorAction SilentlyContinue
    Write-Host '已產生自簽憑證，伺服器將以 HTTPS 執行。' -ForegroundColor Green
    Write-Host '注意：瀏覽器第一次會出現「不安全」警告，按「進階→繼續前往」即可（自簽憑證的正常現象）。' -ForegroundColor Yellow
    Write-Host '　　　學生電腦請用看板「安裝說明」重新下載 設定.txt（內含憑證指紋）後再安裝或升級。' -ForegroundColor Yellow
}

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$dir\server.js`"" -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'PCWatch Server' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Stop-ScheduledTask -TaskName 'PCWatch Server' -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName 'PCWatch Server'
Start-Sleep -Seconds 2

# 右下角托盤圖示：你登入時自動執行
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$ta = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$dir\tray.ps1`""
$tt = New-ScheduledTaskTrigger -AtLogOn -User $me
$tp = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$ts = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'PCWatch Server Tray' -Action $ta -Trigger $tt -Principal $tp -Settings $ts -Force | Out-Null
Start-ScheduledTask -TaskName 'PCWatch Server Tray'

$scheme = if ($Https) { 'https' } else { 'http' }
Write-Host '伺服器已設定為開機自動執行（沒有視窗），右下角會出現 PCWatch 圖示。' -ForegroundColor Green
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    ForEach-Object { Write-Host "  看板網址：${scheme}://$($_.IPAddress):$port" }
Write-Host '  忘記管理密碼：可用看板「安裝說明 → 變更密碼」，或刪掉 data\config.json 重新產生。'
