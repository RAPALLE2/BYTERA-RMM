@echo off
REM =============================================================================
REM  fix.bat - emergency reinstallation of BYTERA RMM from GitHub (Windows)
REM -----------------------------------------------------------------------------
REM  1. Stop the containers (docker compose down).
REM  2. Back up important data (data, storage, media, logs, frontend\image,
REM     src\files) to src\debug\backup\<timestamp>\.
REM  3. Download the newest commit from GitHub (default RAPALLE2/BYTERA-RMM, own
REM     URL possible) and unpack it.
REM  4. Install the new code - backed-up data folders are kept.
REM  5. Start the containers again (docker compose up -d --build).
REM
REM  Usage:  in the project folder  ->  src\debug\fix.bat   (preferably as admin)
REM  Needs: Docker Desktop and PowerShell (available since Windows 10).
REM =============================================================================
setlocal EnableDelayedExpansion

REM --- project root (this script lives in src\debug\) ---
set "SCRIPT_DIR=%~dp0"
pushd "%SCRIPT_DIR%\..\.." >nul
set "ROOT=%CD%"

echo ==============================================
echo  BYTERA RMM - emergency reinstallation (fix.bat)
echo  Project folder: %ROOT%
echo ==============================================

REM Data folders to keep (identical to the built-in updater).
set "PRESERVE=src\backend\data src\backend\media src\backend\storage src\frontend\image src\backend\logs src\files"

REM --- determine the docker compose command ---
set "DC="
docker compose version >nul 2>&1 && set "DC=docker compose"
if not defined DC ( docker-compose version >nul 2>&1 && set "DC=docker-compose" )

REM --- ask for the GitHub URL ---
set "DEFAULT_URL=https://github.com/RAPALLE2/BYTERA-RMM"
set "URL="
set /p "URL=Enter GitHub URL, leave empty for %DEFAULT_URL%: "
if "!URL!"=="" set "URL=%DEFAULT_URL%"

REM extract owner/repo from the URL (PowerShell, robust)
for /f "usebackq delims=" %%A in (`powershell -NoProfile -Command "$u='!URL!' -replace '\.git$','' -replace '^https?://','' -replace '^github.com/',''; $p=$u.Split('/'); if($p.Count -ge 2 -and $p[0] -and $p[1]){ \"$($p[0])/$($p[1])\" } else { '' }"`) do set "SLUG=%%A"
if "!SLUG!"=="" ( echo ERROR: could not read owner/repo from '!URL!'.& popd & exit /b 1 )
echo -^> Source: !SLUG!

REM --- 1) stop containers ---
echo.
echo [1/5] Stopping containers ...
if defined DC if exist "%ROOT%\docker-compose.yml" ( %DC% down )
for %%C in (bytera-rmm bytera-rmm-guacd bytera-rmm-db bytera-guacd) do docker stop %%C >nul 2>&1

REM --- 2) back up data ---
for /f "usebackq delims=" %%T in (`powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HHmmss"`) do set "STAMP=%%T"
set "BACKUP=%ROOT%\src\debug\backup\!STAMP!"
echo.
echo [2/5] Backing up data to !BACKUP! ...
md "!BACKUP!" >nul 2>&1
for %%R in (%PRESERVE%) do (
    if exist "%ROOT%\%%R" (
        for %%D in ("!BACKUP!\%%R\..") do md "%%~fD" >nul 2>&1
        xcopy /E /I /H /Y /Q "%ROOT%\%%R" "!BACKUP!\%%R\" >nul
        echo    backed up: %%R
    )
)
echo    Backup finished.

REM --- 3) download + unpack newest commit (all in PowerShell) ---
echo.
echo [3/5] Downloading newest version from GitHub ...
set "TMP=%TEMP%\bytera-fix-!RANDOM!"
md "!TMP!" >nul 2>&1
powershell -NoProfile -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$slug='!SLUG!'; $tmp='!TMP!'; $zip=Join-Path $tmp 'src.zip'; $ok=$false;" ^
  "foreach($ref in @('HEAD','main','master')){ try{ Invoke-WebRequest -UseBasicParsing \"https://codeload.github.com/$slug/zip/$ref\" -OutFile $zip; $ok=$true; break } catch {} }" ^
  "if(-not $ok){ Write-Error 'Download failed' };" ^
  "Expand-Archive -Path $zip -DestinationPath $tmp -Force;"
if errorlevel 1 ( echo ERROR: download/unpacking failed.& rmdir /S /Q "!TMP!" >nul 2>&1 & popd & exit /b 1 )

REM Find the unpacked repo folder (<repo>-<ref>) and install the code - PowerShell does the copying.
echo.
echo [4/5] Installing new code ^(data folders are kept^) ...
powershell -NoProfile -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$tmp='!TMP!'; $root='%ROOT%';" ^
  "$srcroot=Get-ChildItem -Directory $tmp | Where-Object { Test-Path (Join-Path $_.FullName 'src') } | Select-Object -First 1;" ^
  "if(-not $srcroot){ Write-Error 'Unpacked folder looks wrong' };" ^
  "$preserve=@('src\backend\data','src\backend\media','src\backend\storage','src\frontend\image','src\backend\logs','src\files');" ^
  "Get-ChildItem -Recurse -File $srcroot.FullName | ForEach-Object {" ^
  "  $rel=$_.FullName.Substring($srcroot.FullName.Length).TrimStart('\');" ^
  "  $skip=$false; foreach($p in $preserve){ if($rel -eq $p -or $rel.StartsWith($p+'\')){ $skip=$true; break } }" ^
  "  if($skip){ return }" ^
  "  $dst=Join-Path $root $rel; $dir=Split-Path $dst -Parent;" ^
  "  if(-not (Test-Path $dir)){ New-Item -ItemType Directory -Force -Path $dir | Out-Null }" ^
  "  Copy-Item -Force $_.FullName $dst }"
if errorlevel 1 ( echo ERROR: installation failed.& rmdir /S /Q "!TMP!" >nul 2>&1 & popd & exit /b 1 )
rmdir /S /Q "!TMP!" >nul 2>&1
echo    Code installed.

REM --- 5) start containers ---
echo.
echo [5/5] Starting containers ...
if defined DC if exist "%ROOT%\docker-compose.yml" (
    %DC% up -d --build
    echo.
    echo Done. Show logs with:  %DC% logs -f rmm
) else (
    echo    ^(no docker compose found - please start the service by hand^)
)
echo.
echo Backup is located at: !BACKUP!
echo If something went wrong, you can copy back from there.
popd
endlocal
