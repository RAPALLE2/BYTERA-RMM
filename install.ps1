<#
============================================================================
 install.ps1 - guided installation of the BYTERA RMM SERVER (Windows)
----------------------------------------------------------------------------
 Run in an ADMIN PowerShell inside the extracted project folder:

     powershell -ExecutionPolicy Bypass -File .\install.ps1
     .\install.ps1 -Mode docker -Port 4000 -Yes
     .\install.ps1 -Mode native -AdminPassword 'MySecret!'

 1. asks: Docker (Docker Desktop, docker compose) or native (Python venv +
    scheduled task "BYTERA RMM" that starts with Windows)
 2. asks for port, address and optionally your own admin password
    (otherwise a RANDOM one is created - never "admin/admin")
 3. installs / starts everything and shows address, user and first password

 AGENT_TOKEN and JWT_SECRET are created randomly by the backend itself on the
 first start (src\backend\data\.env).
============================================================================
#>
param(
    [ValidateSet("", "docker", "native")] [string]$Mode = "",
    [int]$Port = 0,
    [string]$HostAddr = "",
    [string]$AdminPassword = "",
    [switch]$Yes
)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root
$Backend = Join-Path $Root "src\backend"
$Data = Join-Path $Backend "data"

function Ask($q, $d) {
    if ($Yes) { return $d }
    $r = Read-Host "$q [$d]"
    if ([string]::IsNullOrWhiteSpace($r)) { return $d } else { return $r }
}
function Step($t) { Write-Host ""; Write-Host "==> $t" -ForegroundColor Cyan }
function Wait-Ready($p) {
    for ($i = 0; $i -lt 120; $i++) {
        try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:$p/" | Out-Null; return $true } catch { Start-Sleep 2 }
    }
    return $false
}

if (-not (Test-Path (Join-Path $Backend "main.py"))) { throw "Please run install.ps1 inside the extracted BYTERA RMM folder." }
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw "Please start PowerShell as administrator." }

Write-Host "BYTERA RMM - server installation" -ForegroundColor White
$existing = Test-Path (Join-Path $Data "data.sqlite")
if ($existing) { Write-Host "[!] Existing installation found - admin password and secrets stay unchanged." -ForegroundColor Yellow }

if (-not $Mode) {
    $hasDocker = [bool](Get-Command docker -ErrorAction SilentlyContinue)
    Write-Host ""
    Write-Host "How should BYTERA RMM run?"
    Write-Host "  1) Docker  (Docker Desktop / docker compose)  [docker found: $hasDocker]"
    Write-Host "  2) Native  (Python venv + autostart task)"
    $c = Ask "Choice" ($(if ($hasDocker) { "1" } else { "2" }))
    $Mode = $(if ($c -in @("1", "d", "docker")) { "docker" } else { "native" })
}
if (-not $Port) { $Port = [int](Ask "Port of the dashboard" "4000") }
if (-not $HostAddr) {
    $ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254*" } | Select-Object -First 1).IPAddress
    $HostAddr = Ask "Address under which agents reach this server (IP or domain)" ($(if ($ip) { $ip } else { "127.0.0.1" }))
}
if (-not $AdminPassword -and -not $existing -and -not $Yes) {
    $sec = Read-Host "Own admin password (empty = create a random one)" -AsSecureString
    $AdminPassword = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
New-Item -ItemType Directory -Force -Path $Data | Out-Null

if ($Mode -eq "docker") {
    Step "Docker installation"
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw "Docker Desktop is not installed: https://www.docker.com/products/docker-desktop/" }
    if (-not (Test-Path ".env")) { Copy-Item ".env.example" ".env" }
    $envText = Get-Content ".env" -Raw
    $envText = $envText -replace "(?m)^RMM_PORT=.*$", "RMM_PORT=$Port"
    if ($envText -notmatch "(?m)^RMM_ADMIN_PASSWORD=") { $envText += "`r`nRMM_ADMIN_PASSWORD=" }
    $envText = $envText -replace "(?m)^RMM_ADMIN_PASSWORD=.*$", ("RMM_ADMIN_PASSWORD=" + $AdminPassword)
    Set-Content ".env" $envText -NoNewline
    $g = Ask "Also start guacd (RDP/VNC/SSH in the browser)? (y/n)" "n"
    if ($g -eq "y") { docker compose --profile guacamole up -d --build } else { docker compose up -d --build }
    Step "Waiting for the dashboard ..."
    if (-not (Wait-Ready $Port)) { Write-Host "[!] No answer yet - check: docker compose logs -f rmm" -ForegroundColor Yellow }
    (Get-Content ".env" -Raw) -replace "(?m)^RMM_ADMIN_PASSWORD=.*$", "RMM_ADMIN_PASSWORD=" | Set-Content ".env" -NoNewline
}

if ($Mode -eq "native") {
    Step "Native installation (Python venv + autostart task)"
    $py = Get-Command python -ErrorAction SilentlyContinue
    if (-not $py) {
        if (Get-Command winget -ErrorAction SilentlyContinue) {
            winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements --silent
            $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
            $py = Get-Command python -ErrorAction SilentlyContinue
        }
        if (-not $py) { throw "Please install Python 3.11+ (python.org) and run install.ps1 again." }
    }
    & python -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)"
    if ($LASTEXITCODE -ne 0) { throw "Python 3.11 or newer is required." }
    $venv = Join-Path $Root "venv"
    if (-not (Test-Path $venv)) { & python -m venv $venv }
    $vpy = Join-Path $venv "Scripts\python.exe"
    $req = Join-Path $Data "requirements.txt"
    if (Test-Path $req) { & $vpy -m pip install -q -r $req }
    $envf = Join-Path $Data ".env"
    if (-not (Test-Path $envf)) { New-Item -ItemType File $envf | Out-Null }
    $t = Get-Content $envf -Raw
    if ($null -eq $t) { $t = "" }
    foreach ($kv in @("PORT=$Port", "HOST=0.0.0.0")) {
        $k = $kv.Split("=")[0]
        if ($t -match "(?m)^$k=") { $t = $t -replace "(?m)^$k=.*$", $kv } else { $t += "`r`n$kv" }
    }
    Set-Content $envf $t.Trim() -NoNewline
    if (-not $existing) {
        Step "First start (creates database, secrets and the admin account) ..."
        $env:RMM_ADMIN_PASSWORD = $AdminPassword
        $p = Start-Process -FilePath $vpy -ArgumentList "main.py" -WorkingDirectory $Backend -PassThru -WindowStyle Hidden
        if (-not (Wait-Ready $Port)) { Write-Host "[!] First start took long." -ForegroundColor Yellow }
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        Remove-Item Env:RMM_ADMIN_PASSWORD -ErrorAction SilentlyContinue
        Start-Sleep 2
    }
    $action = New-ScheduledTaskAction -Execute $vpy -Argument "main.py" -WorkingDirectory $Backend
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName "BYTERA RMM" -Action $action -Trigger $trigger -Settings $settings -User "SYSTEM" -RunLevel Highest -Force | Out-Null
    Start-ScheduledTask -TaskName "BYTERA RMM"
    try { New-NetFirewallRule -DisplayName "BYTERA RMM $Port" -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -ErrorAction SilentlyContinue | Out-Null } catch {}
    Step "Waiting for the dashboard ..."
    if (-not (Wait-Ready $Port)) { Write-Host "[!] No answer yet - see src\backend\logs" -ForegroundColor Yellow }
}

Step "Done"
Write-Host "  Dashboard:  http://${HostAddr}:$Port"
Write-Host "  User name:  admin"
$pwFile = Join-Path $Data "initial-admin-password.txt"
if (Test-Path $pwFile) {
    $line = (Select-String -Path $pwFile -Pattern "^password:").Line
    Write-Host ("  Password:   " + $line.Substring(10) + "   (random - also in src\backend\data\initial-admin-password.txt)")
} elseif ($AdminPassword) { Write-Host "  Password:   the one you entered" }
else { Write-Host "  Password:   unchanged (existing installation)" }
Write-Host "  At the first login a new password must be set."
