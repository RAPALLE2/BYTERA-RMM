<#
============================================================================
 install.ps1 - guided installation of the BYTERA RMM SERVER (Windows)
----------------------------------------------------------------------------
 Easiest: BYTERA-RMM-Server-Setup.exe (built from src\installer\server-setup.nsi,
 asks everything in a window and runs this script).

 Without downloading anything first (ADMIN PowerShell, installs to
 C:\Program Files\BYTERA RMM Server):

     irm https://raw.githubusercontent.com/RAPALLE2/BYTERA-RMM/main/install.ps1 | iex

 Or in an ADMIN PowerShell inside the extracted project folder:

     powershell -ExecutionPolicy Bypass -File .\install.ps1
     .\install.ps1 -Mode docker -Port 4000 -Yes
     .\install.ps1 -Mode native -AdminPassword 'MySecret!'
     .\install.ps1 -Update       # newest version from GitHub, keeps all data
     .\install.ps1 -Uninstall    # remove task/containers, keeps the folder
     ... -Dir "D:\BYTERA"        # folder, when run outside of the project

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
    [string]$Dir = "",
    [string]$ResultFile = "",
    [switch]$Update,
    [switch]$Uninstall,
    [switch]$Yes
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"      # the progress bar slows downloads down a lot
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$SourceZip = $(if ($env:BYTERA_SOURCE) { $env:BYTERA_SOURCE } else { "https://github.com/RAPALLE2/BYTERA-RMM/archive/refs/heads/main.zip" })
$TaskName = "BYTERA RMM"
# The setup program hands the password over here - a command line is visible to others.
if (-not $AdminPassword -and $env:BYTERA_SETUP_PASSWORD) { $AdminPassword = $env:BYTERA_SETUP_PASSWORD }
Remove-Item Env:BYTERA_SETUP_PASSWORD -ErrorAction SilentlyContinue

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

# Native programs do not raise errors by themselves in PowerShell; their stderr is not an error either.
function Run([string]$exe, [string[]]$argv, [string]$what) {
    $old = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    & $exe @argv 2>&1 | ForEach-Object { Write-Host "$_" }
    $code = $LASTEXITCODE; $ErrorActionPreference = $old
    if ($code -ne 0 -and $what) { throw "$what failed (exit code $code)" }
}
function Get-Source {
    # Newest version from GitHub into $Root; settings and data stay.
    Step "Downloading BYTERA RMM ..."
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("bytera-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $zip = Join-Path $tmp "src.zip"
        if (Test-Path $SourceZip) { Copy-Item $SourceZip $zip } else { Invoke-WebRequest -UseBasicParsing $SourceZip -OutFile $zip }
        $x = Join-Path $tmp "x"
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($zip, $x)
        $top = Get-ChildItem $x -Directory | Where-Object { Test-Path (Join-Path $_.FullName "src/backend/main.py") } | Select-Object -First 1
        if (-not $top) { throw "The download does not contain BYTERA RMM." }
        foreach ($f in @("src/backend/data/id.txt", "src/backend/data/repo.txt", "src/backend/data/.env", ".env")) {
            $n = Join-Path $top.FullName $f
            if ((Test-Path (Join-Path $Root $f)) -and (Test-Path $n)) { Remove-Item $n -Force }     # belongs to this installation
        }
        New-Item -ItemType Directory -Force -Path $Root | Out-Null
        Get-ChildItem $top.FullName -Force | Copy-Item -Destination $Root -Recurse -Force
    } finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
function Find-Python {
    # "python" may be the alias that only opens the Microsoft Store - so really try it.
    $c = @()
    foreach ($n in @("python", "python3")) { $c += Get-Command $n -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source } }
    $c += Get-ChildItem "$env:ProgramFiles\Python3*\python.exe", "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | ForEach-Object { $_.FullName }
    foreach ($p in $c) {
        if (-not $p -or $p -like "*\WindowsApps\*") { continue }
        try { & $p -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" 2>$null; if ($LASTEXITCODE -eq 0) { return $p } } catch {}
    }
    return $null
}
function Stop-Native {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($t) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
    # Ending the task can leave the process behind - only the one of this folder.
    $vpy = Join-Path $Root "venv\Scripts\python.exe"
    Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($vpy) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
function Has-Containers {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue) -or -not (Test-Path (Join-Path $Root ".env"))) { return $false }
    $old = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    $ids = docker compose ps -aq 2>$null
    $ErrorActionPreference = $old
    return [bool]$ids
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw "Please start PowerShell as administrator." }

# Not in the project folder (irm ... | iex, setup program) -> own folder + download
$Root = $(if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot "src/backend/main.py"))) { $PSScriptRoot } else { "" })
$fresh = $false
if ($Dir -or -not $Root) {
    if (-not $Dir) { $Dir = Ask "Folder for BYTERA RMM" (Join-Path $env:ProgramFiles "BYTERA RMM Server") }
    $Root = [IO.Path]::GetFullPath($Dir)
    $fresh = -not (Test-Path (Join-Path $Root "src/backend/main.py"))
}
$Backend = Join-Path $Root "src\backend"
$Data = Join-Path $Backend "data"
if (($Update -or $Uninstall) -and $fresh) { throw "No installation found in $Root (use -Dir)." }

if ($Uninstall) {
    Set-Location $Root
    Stop-Native
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Get-NetFirewallRule -DisplayName "BYTERA RMM *" -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match "^BYTERA RMM \d+$" } | Remove-NetFirewallRule
    if (Has-Containers) { Run "docker" @("compose", "--profile", "guacamole", "down") "docker compose down" }
    Step "Removed"
    Write-Host "  Database, settings and recordings are still in: $Root"
    Write-Host "  Delete this folder yourself if you no longer need them."
    return
}
if ($Update) {
    Set-Location $Root
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $inDocker = Has-Containers
    if ($task) { Stop-Native }
    if ($inDocker) { Run "docker" @("compose", "stop", "rmm") "" }
    if (Test-Path (Join-Path $Data "data.sqlite")) {
        $bk = Join-Path $Data "backup"
        New-Item -ItemType Directory -Force -Path $bk | Out-Null
        $n = "before-update-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".sqlite"
        foreach ($s in @("", "-wal", "-shm")) {            # the files next to it hold the latest changes
            $f = Join-Path $Data "data.sqlite$s"
            if (Test-Path $f) { Copy-Item $f (Join-Path $bk "$n$s") }
        }
        Write-Host "  Backup of the database: $(Join-Path $bk $n)"
    }
    Get-Source
    $vpy = Join-Path $Root "venv\Scripts\python.exe"
    if (Test-Path $vpy) { Run $vpy @("-m", "pip", "install", "-q", "-r", (Join-Path $Data "requirements.txt")) "" }
    if ($task) { Start-ScheduledTask -TaskName $TaskName }
    if ($inDocker) { Run "docker" @("compose", "up", "-d", "--build") "docker compose up" }
    Step "Updated"
    if (-not $task -and -not $inDocker) { Write-Host "[!] No task or container found for this folder - please restart BYTERA RMM yourself." -ForegroundColor Yellow }
    return
}
if ($fresh) {
    if ((Test-Path $Root) -and (Get-ChildItem $Root -Force | Where-Object { $_.Name -ne "Uninstall.exe" })) { throw "$Root exists and is not empty - choose another folder with -Dir." }
    Get-Source
    # Database and secrets live here: administrators and the system only.
    if ($env:OS -eq "Windows_NT") { Run "icacls" @($Root, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "/Q") "icacls" }
}
Set-Location $Root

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
    $envText = $envText -replace "(?m)^RMM_PORT=[^\r\n]*", "RMM_PORT=$Port"
    # only for the very first start; removed again afterwards
    $envText = ($envText -replace "(?m)^RMM_ADMIN_PASSWORD=[^\r\n]*\r?\n?", "").TrimEnd() + "`nRMM_ADMIN_PASSWORD='" + $AdminPassword.Replace("'", "\'") + "'`n"
    [IO.File]::WriteAllText((Join-Path $Root ".env"), $envText)            # without BOM - docker compose stumbles over it
    $g = Ask "Also start guacd (RDP/VNC/SSH in the browser)? (y/n)" "n"
    if ($g -eq "y") { Run "docker" @("compose", "--profile", "guacamole", "up", "-d", "--build") "docker compose up" }
    else { Run "docker" @("compose", "up", "-d", "--build") "docker compose up" }
    Step "Waiting for the dashboard ..."
    if (-not (Wait-Ready $Port)) { Write-Host "[!] No answer yet - check: docker compose logs -f rmm" -ForegroundColor Yellow }
    [IO.File]::WriteAllText((Join-Path $Root ".env"), ((Get-Content ".env" -Raw) -replace "(?m)^RMM_ADMIN_PASSWORD=[^\r\n]*", "RMM_ADMIN_PASSWORD="))
}

if ($Mode -eq "native") {
    Step "Native installation (Python venv + autostart task)"
    if (-not $existing -and (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)) { throw "Port $Port is already in use - choose another one." }
    $py = Find-Python
    if (-not $py -and (Get-Command winget -ErrorAction SilentlyContinue)) {
        Step "Installing Python 3.12 ..."
        # For all users: the server runs as SYSTEM, not as the one who installs it.
        $w = @("install", "-e", "--id", "Python.Python.3.12", "--accept-package-agreements", "--accept-source-agreements", "--silent")
        Run "winget" ($w + @("--scope", "machine")) ""
        $py = Find-Python
        if (-not $py) { Run "winget" $w ""; $py = Find-Python }
    }
    if (-not $py) { throw "Please install Python 3.11 or newer (python.org, 'for all users') and run the installation again." }
    $venv = Join-Path $Root "venv"
    Stop-Native                                       # repeated installation
    if (-not (Test-Path (Join-Path $venv "Scripts\python.exe"))) { Run $py @("-m", "venv", $venv) "Creating the Python environment" }
    $vpy = Join-Path $venv "Scripts\python.exe"
    $req = Join-Path $Data "requirements.txt"
    Step "Installing the Python packages ..."
    if (Test-Path $req) { Run $vpy @("-m", "pip", "install", "-q", "--disable-pip-version-check", "-r", $req) "" }
    $envf = Join-Path $Data ".env"
    if (-not (Test-Path $envf)) { New-Item -ItemType File $envf | Out-Null }
    $t = Get-Content $envf -Raw
    if ($null -eq $t) { $t = "" }
    foreach ($kv in @("PORT=$Port", "HOST=0.0.0.0")) {
        $k = $kv.Split("=")[0]
        if ($t -match "(?m)^$k=") { $t = $t -replace "(?m)^$k=[^\r\n]*", $kv } else { $t += "`r`n$kv" }
    }
    [IO.File]::WriteAllText($envf, $t.Trim() + "`r`n")
    if (-not $existing) {
        Step "First start (creates database, secrets and the admin account) ..."
        $env:RMM_ADMIN_PASSWORD = $AdminPassword
        $p = Start-Process -FilePath $vpy -ArgumentList "main.py" -WorkingDirectory $Backend -PassThru -WindowStyle Hidden
        if (-not (Wait-Ready $Port)) { Write-Host "[!] First start took long." -ForegroundColor Yellow }
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        Stop-Native                                   # the venv starts the real Python as a child process
        Remove-Item Env:RMM_ADMIN_PASSWORD -ErrorAction SilentlyContinue
        Start-Sleep 2
    }
    $action = New-ScheduledTaskAction -Execute $vpy -Argument "main.py" -WorkingDirectory $Backend
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -User "SYSTEM" -RunLevel Highest -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    try { New-NetFirewallRule -DisplayName "BYTERA RMM $Port" -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -ErrorAction SilentlyContinue | Out-Null } catch {}
    Step "Waiting for the dashboard ..."
    if (-not (Wait-Ready $Port)) { Write-Host "[!] No answer yet - see src\backend\logs" -ForegroundColor Yellow }
}

Step "Done"
Write-Host "  Dashboard:  http://${HostAddr}:$Port"
Write-Host "  User name:  admin"
$pwFile = Join-Path $Data "initial-admin-password.txt"
if (Test-Path $pwFile) {
    $firstPw = (Select-String -Path $pwFile -Pattern "^password:").Line.Substring(9).Trim()
    Write-Host ("  Password:   " + $firstPw + "   (random - also in src\backend\data\initial-admin-password.txt)")
} elseif ($AdminPassword) { Write-Host "  Password:   the one you entered" }
else { Write-Host "  Password:   unchanged (existing installation)" }
Write-Host "  At the first login a new password must be set."
Write-Host "  Update: install.ps1 -Update    Remove: install.ps1 -Uninstall    (in $Root)"
if ($ResultFile) {                                    # for the setup program
    $r = @("[r]", "url=http://${HostAddr}:$Port", "password=$(if ($firstPw) { $firstPw } elseif ($AdminPassword -and -not $existing) { '(the one you entered)' } else { '(unchanged)' })")
    [IO.File]::WriteAllLines($ResultFile, $r)
}
