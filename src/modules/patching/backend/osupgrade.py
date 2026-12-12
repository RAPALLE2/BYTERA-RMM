"""
osupgrade.py
------------
OS full upgrade: installs EVERYTHING the operating system offers in one run.

  * Windows: all Windows Updates (optionally drivers), optionally all
    applications via winget. One update after the other, so the progress
    shows which one is being installed.
  * Linux: apt full-upgrade / dnf upgrade --refresh / yum update /
    zypper update / pacman -Syu / apk upgrade - whatever the device has.

Why not via the patch events of the agent: those install only named
updates and need an agent update for new functions. The normal command
execution of the agent stops after 15 seconds, so the run is written to the
client as a script and started DETACHED (Windows: scheduled task as SYSTEM,
Linux: systemd-run or nohup). It writes status.json + log.txt; the backend
polls both every few seconds. A backend restart does not stop the upgrade on
the client.
"""

import asyncio
import base64
import json
import time

WIN_DIR = r"%ProgramData%\BYTERA\osupgrade"
LIN_DIR = "/var/lib/bytera-osupgrade"
TASK = "BYTERA-OSUpgrade"
UNIT = "bytera-osupgrade"

MAX_RUNTIME_S = 6 * 3600          # whole run
SILENCE_LIMIT_S = 2 * 3600        # no new output for this long -> give up
POLL_S = 6.0


# ----------------------------------------------------------------------
# Scripts that run ON the client
# ----------------------------------------------------------------------

_WIN_SCRIPT = r"""
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$D = Join-Path $env:ProgramData 'BYTERA\osupgrade'
$log = Join-Path $D 'log.txt'
$stf = Join-Path $D 'status.json'
$script:errors = 0; $script:reboot = $false; $script:installed = 0
function L($m) { Add-Content -LiteralPath $log -Value ('[{0:HH:mm:ss}] {1}' -f (Get-Date), $m) -Encoding UTF8 }
function S($state, $step) {
  $o = [ordered]@{ state = $state; step = $step; errors = $script:errors; reboot = $script:reboot; installed = $script:installed }
  ($o | ConvertTo-Json -Compress) | Set-Content -LiteralPath $stf -Encoding UTF8
}
S 'running' 'Starting'
L ('OS full upgrade on ' + $env:COMPUTERNAME)

# --- Windows Update -------------------------------------------------
try {
  S 'running' 'Searching for Windows updates'
  L 'Searching for Windows updates ...'
  $session = New-Object -ComObject Microsoft.Update.Session
  $session.ClientApplicationID = 'BYTERA'
  $crit = if (__DRIVERS__) { 'IsInstalled=0 and IsHidden=0' } else { "IsInstalled=0 and IsHidden=0 and Type='Software'" }
  $found = $session.CreateUpdateSearcher().Search($crit).Updates
  $n = $found.Count
  L ('Windows updates found: ' + $n)
  for ($i = 0; $i -lt $n; $i++) {
    $u = $found.Item($i)
    $title = $u.Title
    S 'running' ('Windows Update {0}/{1}: {2}' -f ($i + 1), $n, $title)
    L ('[{0}/{1}] {2}' -f ($i + 1), $n, $title)
    try {
      if (-not $u.EulaAccepted) { $u.AcceptEula() | Out-Null }
      $one = New-Object -ComObject Microsoft.Update.UpdateColl
      [void]$one.Add($u)
      if (-not $u.IsDownloaded) {
        $dl = $session.CreateUpdateDownloader(); $dl.Updates = $one
        $dr = $dl.Download()
        if ($dr.ResultCode -ne 2 -and $dr.ResultCode -ne 3) { throw ('download failed, result code ' + $dr.ResultCode) }
      }
      $inst = $session.CreateUpdateInstaller(); $inst.Updates = $one
      $ir = $inst.Install()
      if ($ir.ResultCode -eq 2 -or $ir.ResultCode -eq 3) {
        $script:installed++; L '    OK'
      } else {
        $script:errors++; L ('    FAILED, result code ' + $ir.ResultCode + ' (HRESULT ' + $ir.HResult + ')')
      }
      if ($ir.RebootRequired) { $script:reboot = $true }
    } catch {
      $script:errors++; L ('    FAILED: ' + $_.Exception.Message)
    }
  }
} catch {
  $script:errors++
  L ('Windows Update could not be used: ' + $_.Exception.Message)
}

# --- winget (applications) ------------------------------------------
if (__WINGET__) {
  S 'running' 'Updating applications (winget)'
  $wg = Get-ChildItem -Path (Join-Path $env:ProgramFiles 'WindowsApps\Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe\winget.exe') -ErrorAction SilentlyContinue |
        Sort-Object FullName | Select-Object -Last 1
  if (-not $wg) { $c = Get-Command winget.exe -ErrorAction SilentlyContinue; if ($c) { $wg = Get-Item $c.Source } }
  if ($wg) {
    L 'winget upgrade --all ...'
    & $wg.FullName upgrade --all --silent --accept-package-agreements --accept-source-agreements --disable-interactivity 2>&1 |
      ForEach-Object { $t = ($_ | Out-String).Trim(); if ($t -and $t -notmatch '^[\s\-\\|/]+$' -and $t -notmatch '[▀-▟]') { L ('  ' + $t) } }
    if ($LASTEXITCODE -ne 0) { L ('winget ended with code ' + $LASTEXITCODE) }
  } else {
    L 'winget is not available on this device - applications skipped.'
  }
}

# --- reboot needed? -------------------------------------------------
foreach ($k in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired',
                 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')) {
  if (Test-Path $k) { $script:reboot = $true }
}
L ('Finished: {0} installed, {1} error(s), reboot needed: {2}' -f $script:installed, $script:errors, $script:reboot)
if ($script:reboot -and (__REBOOT__)) {
  L 'Rebooting in 60 seconds.'
  shutdown.exe /r /t 60 /c "BYTERA: OS update finished, restarting" | Out-Null
}
if ($script:errors -gt 0) { S 'failed' ('{0} error(s)' -f $script:errors) } else { S 'done' 'Finished' }
"""

_LINUX_SCRIPT = r"""#!/bin/sh
D=__DIR__
LOG="$D/log.txt"
errors=0; reboot=false; installed=0
st() { printf '{"state":"%s","step":"%s","errors":%s,"reboot":%s,"installed":%s}\n' "$1" "$2" "$errors" "$reboot" "$installed" > "$D/status.json"; }
L() { echo "[$(date +%H:%M:%S)] $*" >> "$LOG"; }
run() { "$@" >> "$LOG" 2>&1; }
export DEBIAN_FRONTEND=noninteractive LC_ALL=C LANG=C
st running "Starting"
L "OS full upgrade on $(hostname)"
if command -v apt-get >/dev/null 2>&1; then
  st running "apt-get update"; L "apt-get update"
  run apt-get -o DPkg::Lock::Timeout=600 update || { errors=$((errors+1)); L "apt-get update failed"; }
  installed=$(apt-get -s full-upgrade 2>/dev/null | grep -c '^Inst ')
  st running "apt-get full-upgrade ($installed packages)"; L "apt-get full-upgrade: $installed package(s)"
  run apt-get -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade \
    || { errors=$((errors+1)); L "apt-get full-upgrade failed"; installed=0; }
  st running "apt-get autoremove"; run apt-get -y -o DPkg::Lock::Timeout=600 autoremove
elif command -v dnf >/dev/null 2>&1; then
  installed=$(dnf -q check-update 2>/dev/null | grep -c '^[A-Za-z0-9]')
  st running "dnf upgrade ($installed packages)"; L "dnf upgrade --refresh: $installed package(s)"
  run dnf -y upgrade --refresh || { errors=$((errors+1)); L "dnf upgrade failed"; installed=0; }
  if command -v needs-restarting >/dev/null 2>&1; then needs-restarting -r >/dev/null 2>&1; [ $? -eq 1 ] && reboot=true; fi
elif command -v yum >/dev/null 2>&1; then
  st running "yum update"; L "yum update"
  run yum -y update || { errors=$((errors+1)); L "yum update failed"; }
elif command -v zypper >/dev/null 2>&1; then
  st running "zypper update"; L "zypper refresh + update"
  run zypper --non-interactive refresh
  run zypper --non-interactive --auto-agree-with-licenses update || { errors=$((errors+1)); L "zypper update failed"; }
  zypper needs-rebooting >/dev/null 2>&1 && reboot=true
elif command -v pacman >/dev/null 2>&1; then
  st running "pacman -Syu"; L "pacman -Syu"
  run pacman -Syu --noconfirm || { errors=$((errors+1)); L "pacman -Syu failed"; }
elif command -v apk >/dev/null 2>&1; then
  st running "apk upgrade"; L "apk update + upgrade"
  run apk update; run apk upgrade --available || { errors=$((errors+1)); L "apk upgrade failed"; }
else
  errors=1; L "No supported package manager found (apt, dnf, yum, zypper, pacman, apk)."
fi
[ -f /var/run/reboot-required ] && reboot=true
L "Finished: $errors error(s), reboot needed: $reboot"
if [ "$reboot" = true ] && [ "__REBOOT__" = 1 ]; then
  L "Rebooting in 1 minute."
  shutdown -r +1 "BYTERA: OS update finished, restarting" >/dev/null 2>&1 || (sleep 60; reboot) &
fi
if [ "$errors" -gt 0 ]; then st failed "$errors error(s)"; else st done "Finished"; fi
"""


def render(os_: str, reboot: bool = False, winget: bool = False, drivers: bool = False) -> str:
    if os_ == "windows":
        return (_WIN_SCRIPT.replace("__DRIVERS__", "$true" if drivers else "$false")
                .replace("__WINGET__", "$true" if winget else "$false")
                .replace("__REBOOT__", "$true" if reboot else "$false"))
    return _LINUX_SCRIPT.replace("__DIR__", LIN_DIR).replace("__REBOOT__", "1" if reboot else "0")


# ----------------------------------------------------------------------
# Start / poll / stop commands (each finishes within seconds)
# ----------------------------------------------------------------------

def launch_cmd(os_: str, script: str) -> tuple[str, str]:
    """(command, shell): writes the script to the client and starts it detached."""
    if os_ == "windows":
        b64 = base64.b64encode(b"\xef\xbb\xbf" + script.encode("utf-8")).decode()   # BOM -> PS 5.1 reads UTF-8
        lines = [f'>>"%D%\\run.b64" echo {b64[i:i + 4000]}' for i in range(0, len(b64), 4000)]
        cmd = "\r\n".join([
            f'set "D={WIN_DIR}"',
            'if not exist "%D%" mkdir "%D%"',
            f'schtasks /End /TN "{TASK}" >nul 2>&1',
            'del /q "%D%\\run.b64" "%D%\\run.ps1" "%D%\\status.json" "%D%\\log.txt" >nul 2>&1',
            *lines,
            'certutil -f -decode "%D%\\run.b64" "%D%\\run.ps1" >nul || (echo DECODE_FAILED & exit /b 3)',
            'del /q "%D%\\run.b64" >nul 2>&1',
            f'schtasks /Create /TN "{TASK}" /SC ONCE /ST 23:59 /RU SYSTEM /RL HIGHEST /F '
            '/TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -File \\"%D%\\run.ps1\\"" >nul || exit /b 4',
            f'schtasks /Run /TN "{TASK}" >nul || exit /b 5',
            "echo STARTED",
        ])
        return cmd, "cmd"
    b64 = base64.b64encode(script.encode("utf-8")).decode()
    body = "\n".join(b64[i:i + 76] for i in range(0, len(b64), 76))
    cmd = (f"D={LIN_DIR}\nmkdir -p \"$D\" && chmod 700 \"$D\" || exit 2\n"
           f"systemctl stop {UNIT} >/dev/null 2>&1 || true\n"
           "rm -f \"$D/status.json\" \"$D/log.txt\"\n"
           f"base64 -d > \"$D/run.sh\" <<'BYTERA_B64'\n{body}\nBYTERA_B64\n"
           "chmod 700 \"$D/run.sh\" || exit 3\n"
           "if command -v systemd-run >/dev/null 2>&1 && [ -d /run/systemd/system ]; then\n"
           f"  systemctl reset-failed {UNIT} >/dev/null 2>&1 || true\n"
           f"  systemd-run --unit={UNIT} --collect /bin/sh \"$D/run.sh\" >/dev/null || exit 4\n"
           "else\n  nohup setsid /bin/sh \"$D/run.sh\" >/dev/null 2>&1 < /dev/null &\nfi\necho STARTED\n")
    return cmd, "auto"


def poll_cmd(os_: str, skip: int) -> tuple[str, str]:
    if os_ == "windows":
        return ("$b = Join-Path $env:ProgramData 'BYTERA\\osupgrade'\n"
                "Get-Content -Raw -Path (Join-Path $b 'status.json') -ErrorAction SilentlyContinue\n"
                "'---BYTERA-LOG---'\n"
                f"Get-Content -Path (Join-Path $b 'log.txt') -Encoding UTF8 -ErrorAction SilentlyContinue | "
                f"Select-Object -Skip {int(skip)} -First 400"), "powershell"
    return (f"cat {LIN_DIR}/status.json 2>/dev/null; echo; echo '---BYTERA-LOG---'; "
            f"tail -n +{int(skip) + 1} {LIN_DIR}/log.txt 2>/dev/null | head -n 400"), "auto"


def stop_cmd(os_: str) -> tuple[str, str]:
    if os_ == "windows":
        return f'schtasks /End /TN "{TASK}" & schtasks /Delete /TN "{TASK}" /F', "cmd"
    return f"systemctl stop {UNIT} 2>/dev/null; pkill -f {LIN_DIR}/run.sh; true", "auto"


def parse_poll(out: str) -> tuple[dict | None, list]:
    head, _, tail = (out or "").partition("---BYTERA-LOG---")
    st = None
    head = head.strip().lstrip("﻿")
    if head:
        try:
            st = json.loads(head)
        except json.JSONDecodeError:
            st = None
    else:
        pass
    lines = [l.rstrip("\r").lstrip("﻿") for l in tail.lstrip("\r\n").split("\n")]
    while lines and not lines[-1].strip():
        lines.pop()
    return (st if isinstance(st, dict) else None), lines


# ----------------------------------------------------------------------
# Run and follow
# ----------------------------------------------------------------------

async def run_on_client(client_id: str, os_: str, script: str, log, progress=None, cancelled=None) -> dict:
    """Starts the script and follows it to the end. log(str) receives each
    line, progress(status_dict) each status. Returns a result dict."""
    from app.sockets import request_exec

    cmd, shell = launch_cmd(os_, script)
    try:
        r = await request_exec(client_id, cmd, timeout_seconds=60, shell=shell)
    except Exception as exc:
        return {"ok": False, "error": f"Start failed: {exc}"}
    out = (r.get("stdout") or "") + (r.get("stderr") or "")
    if "STARTED" not in out:
        return {"ok": False, "error": f"Start failed (exit {r.get('code')}): {out.strip()[-600:]}"}
    else:
        pass
    seen, started, last_change, offline_since = 0, time.time(), time.time(), None
    state: dict = {}
    while time.time() - started < MAX_RUNTIME_S:
        if cancelled and cancelled():
            try:
                c2, sh2 = stop_cmd(os_)
                await request_exec(client_id, c2, timeout_seconds=30, shell=sh2)
                log("Cancelled - the upgrade on the client was stopped")
            except Exception:
                log("Cancelled - client unreachable, the upgrade may keep running there")
            return {"ok": False, "error": "cancelled", **state}
        else:
            pass
        await asyncio.sleep(POLL_S)
        pc, psh = poll_cmd(os_, seen)
        try:
            r = await request_exec(client_id, pc, timeout_seconds=40, shell=psh)
            offline_since = None
        except Exception as exc:
            # A reboot or a network restart during the upgrade is normal.
            offline_since = offline_since or time.time()
            if time.time() - offline_since > 1800:
                return {"ok": False, "error": f"Client unreachable for 30 min ({exc})", **state}
            else:
                continue
        st, lines = parse_poll(r.get("stdout") or "")
        for ln in lines:
            log(ln)
        if lines:
            seen += len(lines)
            last_change = time.time()
        else:
            pass
        if st is None:
            if time.time() - started > 300 and seen == 0:
                return {"ok": False, "error": "The upgrade did not start on the client within 5 minutes"}
            else:
                continue
        state = {"step": str(st.get("step") or ""), "errors": int(st.get("errors") or 0),
                 "reboot": bool(st.get("reboot")), "installed": int(st.get("installed") or 0)}
        if progress:
            progress(state)
        else:
            pass
        if st.get("state") in ("done", "failed"):
            ok = st.get("state") == "done"
            return {"ok": ok, **state, "error": None if ok else (state["step"] or "failed")}
        elif time.time() - last_change > SILENCE_LIMIT_S:
            return {"ok": False, "error": "No output from the client for 2 hours", **state}
        else:
            pass
    return {"ok": False, "error": f"Timeout after {MAX_RUNTIME_S // 3600} h", **state}
