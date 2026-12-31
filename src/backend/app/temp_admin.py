"""
temp_admin.py (Core)
--------------------
Temporary administrator rights on a device, with automatic expiry:

  kind "new"      creates a NEW local account with admin rights and a random
                  password (generated ON THE DEVICE, shown once, never stored)
  kind "elevate"  puts an EXISTING account ("make me admin") into the local
                  administrators group (Windows: SID S-1-5-32-544, Linux: the
                  "sudo" or "wheel" group)

Works through normal command execution - no agent update needed.
Windows: the agent stops every single command after 15 seconds, and creating an
account plus a scheduled task easily takes longer on a busy machine. So the
script is only STARTED there (separate process) and its answer is collected
afterwards (_run_windows). If a step fails, the script undoes the ones before.

Expiry is enforced TWICE:
  1. on the device itself: the grant script registers a one-shot job
     (Windows: scheduled task as SYSTEM, Linux: systemd-run timer, fallback
     a detached sleep) that removes the right / the account - so it also
     happens when the device has no connection at that moment. New Windows
     accounts additionally get an account expiry date.
  2. by the backend: watch_loop() runs the removal again for every expired
     grant as soon as the device is online (idempotent).

Requests ("make me admin"): a user who may see the device but does not have
the right "c_temp_admin" can ask for it; users with that right approve or
deny. Approving grants it right away.

Notification trigger (module "notify"): temp_admin_request.

Storage (settings table):
  temp_admin_grants    [{"id", "client_id", "user", "kind", "minutes", "created_by",
                         "created_at", "expires_at", "state", "reason", "error"}]
  temp_admin_requests  [{"id", "client_id", "requested_by", "user", "kind", "minutes",
                         "reason", "created_at", "state", "decided_by", "decided_at"}]
"""

import asyncio
import base64
import json
import re
import time
import uuid

from app import db

DURATIONS = (30, 60, 120, 240, 480, 1440)          # minutes
KINDS = ("new", "elevate")
CHECK_INTERVAL_S = 60
MAX_GRANTS = 300
MAX_REQUESTS = 300
_running = True

# Windows: optional "DOMAIN\" or "AzureAD\" prefix, Linux: plain names only.
_WIN_USER_RE = re.compile(r"^(?:[A-Za-z0-9._-]{1,30}\\)?[A-Za-z0-9._ -]{1,20}$")
_LINUX_USER_RE = re.compile(r"^[a-z_][a-z0-9._-]{0,31}$")


def is_windows(client: dict | None) -> bool:
    return str((client or {}).get("platform") or (client or {}).get("os") or "").lower().startswith("win")


def valid_user(name: str, windows: bool) -> bool:
    name = str(name or "")
    if windows:
        return bool(_WIN_USER_RE.match(name)) and name.strip() == name and ".." not in name
    else:
        return bool(_LINUX_USER_RE.match(name)) and name not in ("root",)


def new_username() -> str:
    return "rmmadm_" + uuid.uuid4().hex[:6]


# ------------------------------------------------------------------
# Storage
# ------------------------------------------------------------------

def _load(key: str) -> list:
    try:
        data = json.loads(db.get_setting(key, "[]") or "[]")
    except (TypeError, ValueError):
        data = []
    return [x for x in data if isinstance(x, dict)] if isinstance(data, list) else []


def _save(key: str, items: list, limit: int) -> None:
    # Keep the newest entries; active grants / pending requests are never dropped.
    keep = [x for x in items if x.get("state") in ("active", "pending")]
    rest = [x for x in items if x.get("state") not in ("active", "pending")]
    rest.sort(key=lambda x: x.get("created_at") or 0)
    items = keep + rest[-max(0, limit - len(keep)):]
    items.sort(key=lambda x: x.get("created_at") or 0)
    db.set_setting(key, json.dumps(items, ensure_ascii=False))


def grants(client_id: str | None = None) -> list:
    g = _load("temp_admin_grants")
    return [x for x in g if client_id is None or x.get("client_id") == client_id]


def requests(client_id: str | None = None) -> list:
    r = _load("temp_admin_requests")
    return [x for x in r if client_id is None or x.get("client_id") == client_id]


def _update(key: str, item_id: str, limit: int, **changes) -> dict | None:
    items = _load(key)
    hit = None
    for x in items:
        if x.get("id") == item_id:
            x.update(changes)
            hit = x
        else:
            pass
    if hit is not None:
        _save(key, items, limit)
    else:
        pass
    return hit


def _add(key: str, item: dict, limit: int) -> dict:
    items = _load(key)
    items.append(item)
    _save(key, items, limit)
    return item


# ------------------------------------------------------------------
# Scripts (user names are validated before - quoting is safe)
# ------------------------------------------------------------------

def _ps_b64(script: str) -> str:
    return base64.b64encode(script.encode("utf-16-le")).decode()


def win_revoke_script(user: str, kind: str, gid: str) -> str:
    task = f"BYTERA-TempAdmin-{gid}"
    if kind == "new":
        body = (f"$u='{user}'; try {{ quser 2>$null | Select-String -SimpleMatch $u | ForEach-Object {{ "
                f"$id=($_ -split '\\s+' | Where-Object {{ $_ -match '^\\d+$' }} | Select-Object -First 1); if ($id) {{ logoff $id }} }} }} catch {{}}; "
                f"Remove-LocalUser -Name $u -ErrorAction SilentlyContinue; "
                f"$left=[bool](Get-LocalUser -Name $u -ErrorAction SilentlyContinue)")
    else:
        body = (f"$adm=(Get-LocalGroup -SID 'S-1-5-32-544').Name; $left=$false; "
                f"try {{ Remove-LocalGroupMember -Group $adm -Member '{user}' -ErrorAction Stop }} "
                f"catch {{ $left=($_.FullyQualifiedErrorId -notmatch 'MemberNotFound|PrincipalNotFound') }}")
    # The scheduled task only goes when the right is really gone - otherwise it tries again.
    return (f"$left=$true; $msg='The right could not be removed.'; try {{ {body} }} catch {{ $msg=$_.Exception.Message }}; "
            f"if (-not $left) {{ Unregister-ScheduledTask -TaskName '{task}' -Confirm:$false -ErrorAction SilentlyContinue }}; "
            f"Write-Output ('TEMPADMIN:' + (@{{ok=(-not $left); error=$(if ($left) {{ $msg }} else {{ '' }})}} | ConvertTo-Json -Compress))")


def win_grant_script(user: str, kind: str, minutes: int, gid: str) -> str:
    revoke = _ps_b64(win_revoke_script(user, kind, gid))
    task = f"BYTERA-TempAdmin-{gid}"
    create = ""
    if kind == "new":
        create = (
            "$chars='ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!#+-';"
            "$rng=[System.Security.Cryptography.RandomNumberGenerator]::Create();"
            "$b=New-Object byte[] 18; $rng.GetBytes($b);"
            "$pw=-join ($b | ForEach-Object { $chars[$_ % $chars.Length] });"
            "$sec=ConvertTo-SecureString $pw -AsPlainText -Force;"
            f"New-LocalUser -Name $u -Password $sec -Description 'BYTERA temporary admin' "
            f"-AccountExpires (Get-Date).AddMinutes({minutes + 5}) -PasswordNeverExpires | Out-Null;"
            "$undo='user';"
        )
    else:
        create = (
            "$pw='';"
            "if ($u -notmatch '\\\\' -and -not (Get-LocalUser -Name $u -ErrorAction SilentlyContinue)) { throw 'The account does not exist on the device.' };"
            "$short=($u -split '\\\\')[-1];"
            # Get-LocalGroupMember breaks off when the group contains an orphaned entry - then
            # Add-LocalGroupMember below finds out whether the account is already in it.
            "$have=@(); try { $have=@(Get-LocalGroupMember -Group $adm | ForEach-Object { ($_.Name -split '\\\\')[-1] }) } catch {};"
            "if ($have -contains $short) { throw 'The account already is an administrator.' };"
        )
    return (
        "$ErrorActionPreference='Stop'; $out=@{ok=$false}; $undo='';"
        "try {"
        f"$u='{user}';"
        "$adm=(Get-LocalGroup -SID 'S-1-5-32-544').Name;"
        + create +
        # First the automatic removal, then the right: there is never an administrator
        # without an expiry on the device, whatever happens in between.
        f"$act=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand {revoke}';"
        f"$trg=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes({minutes});"
        "$pr=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest;"
        # Default would be "not on battery" - a laptop would keep the admin right.
        "$set=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable;"
        f"Register-ScheduledTask -TaskName '{task}' -Action $act -Trigger $trg -Principal $pr -Settings $set -Force | Out-Null;"
        "Add-LocalGroupMember -Group $adm -Member $u;"
        "$out=@{ok=$true; password=$pw}"
        "} catch { $out=@{ok=$false; error=$_.Exception.Message};"
        " if ($undo -eq 'user') { Remove-LocalUser -Name $u -ErrorAction SilentlyContinue };"
        f" Unregister-ScheduledTask -TaskName '{task}' -Confirm:$false -ErrorAction SilentlyContinue }};"
        "Write-Output ('TEMPADMIN:' + ($out | ConvertTo-Json -Compress))"
    )


def _sh_q(s: str) -> str:
    return "'" + s.replace("'", "'\\''") + "'"


def linux_revoke_script(user: str, kind: str, gid: str) -> str:
    if kind == "new":
        body = f"pkill -KILL -u {user} 2>/dev/null; userdel -r {user} 2>/dev/null"
    else:
        body = (f"for g in sudo wheel; do getent group $g >/dev/null && gpasswd -d {user} $g >/dev/null 2>&1; done")
    return f"{body}; systemctl stop bytera-tempadmin-{gid}.timer >/dev/null 2>&1; true"


def linux_revoke_now(user: str, kind: str, gid: str) -> str:
    """Removal by the backend: like the job on the device, plus a check and an answer."""
    left = f"id {user} >/dev/null 2>&1" if kind == "new" else f"id -nG {user} 2>/dev/null | tr ' ' '\\n' | grep -qxE 'sudo|wheel'"
    return (linux_revoke_script(user, kind, gid) + f"; if {left}; then "
            "printf 'TEMPADMIN:{\"ok\":false,\"error\":\"The right could not be removed.\"}\\n'; "
            "else printf 'TEMPADMIN:{\"ok\":true}\\n'; fi")


def linux_grant_script(user: str, kind: str, minutes: int, gid: str) -> str:
    revoke = linux_revoke_script(user, kind, gid)
    if kind == "new":
        create = (
            f"useradd -m -s /bin/bash -c 'BYTERA temporary admin' {user} || fail 'useradd failed'; "
            "PW=$(tr -dc 'A-HJ-NP-Za-km-z2-9' </dev/urandom | head -c 16); "
            f"echo \"{user}:$PW\" | chpasswd || {{ userdel -r {user}; fail 'setting the password failed'; }}; "
        )
    else:
        create = (
            "PW=''; "
            f"id {user} >/dev/null 2>&1 || fail 'The account does not exist on the device.'; "
            f"id -nG {user} | tr ' ' '\\n' | grep -qxE 'sudo|wheel|root' && fail 'The account already is an administrator.'; "
        )
    return (
        "fail() { printf 'TEMPADMIN:{\"ok\":false,\"error\":\"%s\"}\\n' \"$1\"; exit 0; }; "
        "[ \"$(id -u)\" = 0 ] || fail 'The agent is not running as root.'; "
        "G=''; for g in sudo wheel; do getent group $g >/dev/null && { G=$g; break; }; done; "
        "[ -n \"$G\" ] || fail 'No sudo or wheel group on the device.'; "
        + create +
        f"usermod -aG \"$G\" {user} || fail 'Adding to the admin group failed.'; "
        f"if command -v systemd-run >/dev/null 2>&1 && systemd-run --on-active={minutes * 60} --unit=bytera-tempadmin-{gid} "
        f"/bin/sh -c {_sh_q(revoke)} >/dev/null 2>&1; then :; "
        f"else nohup /bin/sh -c {_sh_q(f'sleep {minutes * 60}; ' + revoke)} >/dev/null 2>&1 & fi; "
        "printf 'TEMPADMIN:{\"ok\":true,\"password\":\"%s\"}\\n' \"$PW\""
    )


def parse_result(stdout: str, stderr: str = "") -> dict:
    for line in reversed((stdout or "").splitlines()):
        line = line.strip()
        if line.startswith("TEMPADMIN:"):
            try:
                data = json.loads(line[len("TEMPADMIN:"):])
            except ValueError:
                break
            if isinstance(data, dict):
                return {"ok": bool(data.get("ok")), "password": str(data.get("password") or ""),
                        "error": str(data.get("error") or "")[:300]}
            else:
                break
        else:
            pass
    extra = " ".join((stderr or "").split())[:240]
    return {"ok": False, "password": "",
            "error": "The device sent no usable answer." + (f" ({extra})" if extra else "")}


# ------------------------------------------------------------------
# Actions
# ------------------------------------------------------------------

async def _run(client_id: str, client: dict, script: str, gid: str, timeout: int = 90) -> dict:
    """Runs a script on the device. -> {"ok", "password", "error"}"""
    from app.sockets import request_exec
    if is_windows(client):
        return await _run_windows(client_id, script, gid, timeout)
    res = await request_exec(client_id, script, timeout_seconds=timeout) or {}
    return parse_result(res.get("stdout") or "", res.get("stderr") or "")


# Folder below C:\\Windows: only administrators can create anything there, so nobody can
# prepare it and read the password of a new account along.
_WIN_DIR = "$d=Join-Path $env:windir 'BYTERA-TempAdmin';"


def win_start_script(script: str, job: str) -> str:
    inner = (_WIN_DIR + f"$r=try {{ & {{ {script} }} | Out-String }} catch {{ $_.Exception.Message }};"
             f"[IO.File]::WriteAllText((Join-Path $d '{job}.tmp'),$r);"
             f"Move-Item -Force (Join-Path $d '{job}.tmp') (Join-Path $d '{job}.out')")
    return (_WIN_DIR + "$null=New-Item -ItemType Directory -Force -Path $d;"
            "$null=icacls $d /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F';"
            f"[IO.File]::WriteAllText((Join-Path $d '{job}.ps1'),[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{base64.b64encode(inner.encode()).decode()}')));"
            f"$go='$f=Join-Path $env:windir ''BYTERA-TempAdmin\\{job}.ps1''; $s=[IO.File]::ReadAllText($f); Remove-Item $f; & ([scriptblock]::Create($s))';"
            "Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand',"
            "([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($go)));"
            "Write-Output 'TA-STARTED'")


def win_fetch_script(job: str) -> str:
    return (_WIN_DIR + f"$o=Join-Path $d '{job}.out';"
            "if (Test-Path $o) { [IO.File]::ReadAllText($o); Remove-Item -Force $o } else { 'TA-WAIT' }")


async def _run_windows(client_id: str, script: str, gid: str, timeout: int) -> dict:
    from app.sockets import request_exec
    job = f"{gid}-{uuid.uuid4().hex[:6]}"
    end = time.monotonic() + timeout
    res = await request_exec(client_id, win_start_script(script, job), timeout_seconds=30, shell="powershell") or {}
    started = "TA-STARTED" in (res.get("stdout") or "")
    # "Timeout" from the agent does not mean it did not start - so look for the answer anyway.
    if not started and "timeout" not in (res.get("stderr") or "").lower():
        return parse_result("", res.get("stderr") or res.get("stdout") or "")
    wait = 1.0
    while time.monotonic() < end:
        await asyncio.sleep(wait)
        wait = min(wait * 1.5, 5)
        got = await request_exec(client_id, win_fetch_script(job), timeout_seconds=30, shell="powershell") or {}
        out = got.get("stdout") or ""
        if "TEMPADMIN:" in out:
            return parse_result(out)
        elif out.strip() and "TA-WAIT" not in out:
            return parse_result("", out)
        else:
            pass
    return parse_result("", f"no answer within {timeout} s")


async def grant(client_id: str, user: str, kind: str, minutes: int, by: str, reason: str = "") -> dict:
    """Grants the right on the device. Returns the grant (plus 'password' for
    kind "new", which is NOT stored). Raises ValueError for bad input and
    RuntimeError if the device refused."""
    client = db.get_client(client_id) or {}
    win = is_windows(client)
    if kind not in KINDS:
        raise ValueError("Invalid kind")
    elif minutes not in DURATIONS:
        raise ValueError("Invalid duration")
    else:
        pass
    if kind == "new":
        user = new_username()
    else:
        user = str(user or "").strip()
    if not valid_user(user, win):
        raise ValueError("Invalid user name")
    else:
        pass
    if any(g.get("state") == "active" and g.get("user", "").lower() == user.lower()
           for g in grants(client_id)):
        raise ValueError("This account already has a temporary grant on the device.")
    else:
        pass
    gid = uuid.uuid4().hex[:10]
    script = (win_grant_script if win else linux_grant_script)(user, kind, minutes, gid)
    out = await _run(client_id, client, script, gid, timeout=100)
    if not out["ok"]:
        if out["error"].startswith("The device sent no usable answer"):
            # Unclear how far it got: take back whatever may have been done.
            try:
                undo = (win_revoke_script if win else linux_revoke_now)(user, kind, gid)
                await _run(client_id, client, undo, gid, timeout=30)
            except Exception as e:
                print(f"[temp-admin] clean-up on {client_id} failed: {e}")
        raise RuntimeError(out["error"] or "The grant failed.")
    else:
        pass
    now = time.time()
    g = _add("temp_admin_grants", {
        "id": gid, "client_id": client_id, "user": user, "kind": kind, "minutes": minutes,
        "created_by": by, "created_at": now, "expires_at": now + minutes * 60,
        "state": "active", "reason": str(reason or "")[:300], "error": "",
    }, MAX_GRANTS)
    return {**g, "password": out["password"] if kind == "new" else ""}


async def _remove(g: dict, client: dict) -> None:
    script = (win_revoke_script if is_windows(client) else linux_revoke_now)(g["user"], g["kind"], g["id"])
    out = await _run(g["client_id"], client, script, g["id"], timeout=60)
    if not out["ok"]:
        raise RuntimeError(out["error"])


async def revoke(grant_id: str, by: str | None = None) -> dict:
    """Removes the right (or the account) right now."""
    g = next((x for x in grants() if x.get("id") == grant_id), None)
    if not g:
        raise ValueError("Grant not found")
    else:
        pass
    client = db.get_client(g["client_id"]) or {}
    await _remove(g, client)
    return _update("temp_admin_grants", grant_id, MAX_GRANTS, state="revoked",
                   revoked_by=by or "", revoked_at=time.time()) or g


def add_request(client_id: str, by: str, user: str, kind: str, minutes: int, reason: str) -> dict:
    client = db.get_client(client_id) or {}
    if kind not in KINDS:
        raise ValueError("Invalid kind")
    elif minutes not in DURATIONS:
        raise ValueError("Invalid duration")
    elif kind == "elevate" and not valid_user(str(user or "").strip(), is_windows(client)):
        raise ValueError("Invalid user name")
    elif sum(1 for r in requests(client_id) if r.get("state") == "pending" and r.get("requested_by") == by) >= 3:
        raise ValueError("You already have open requests for this device.")
    else:
        pass
    return _add("temp_admin_requests", {
        "id": uuid.uuid4().hex[:10], "client_id": client_id, "requested_by": by,
        "user": str(user or "").strip() if kind == "elevate" else "", "kind": kind, "minutes": minutes,
        "reason": str(reason or "").strip()[:300], "created_at": time.time(),
        "state": "pending", "decided_by": "", "decided_at": 0,
    }, MAX_REQUESTS)


def decide_request(request_id: str, approve: bool, by: str) -> dict:
    r = next((x for x in requests() if x.get("id") == request_id), None)
    if not r:
        raise ValueError("Request not found")
    elif r.get("state") != "pending":
        raise ValueError("The request was already decided.")
    else:
        pass
    return _update("temp_admin_requests", request_id, MAX_REQUESTS,
                   state="approved" if approve else "denied", decided_by=by, decided_at=time.time())


async def notify_request(r: dict) -> None:
    """Dashboard push + notification rule trigger for a new request."""
    try:
        from app.sockets import sio
        await sio.emit("tempadmin:request", {"client_id": r["client_id"], "requested_by": r["requested_by"]},
                       namespace="/dashboard")
    except Exception as e:
        print(f"[temp-admin] dashboard push failed: {e}")
    try:
        from app import notifier
        from router.admin_routes import build_notification
        host = (db.get_client(r["client_id"]) or {}).get("hostname") or r["client_id"]
        who = r["user"] or "a new admin account"
        n = build_notification(f"{r['requested_by']} asks for admin rights on {host} ({who}, {r['minutes']} min): {r['reason']}",
                               head=f"Admin rights requested - {host}", client=host, level="warning")
        await notifier.fire_event("temp_admin_request", client_id=r["client_id"], notification=n,
                                  dedupe_key=f"tar:{r['id']}")
    except Exception as e:
        print(f"[temp-admin] notification failed: {e}")


async def expire_due(now: float | None = None, online: set | None = None) -> int:
    """Removes expired grants on online devices (backup for the job on the
    device). Returns how many were handled."""
    now = now if now is not None else time.time()
    if online is None:
        from app.sockets import state as _st
        online = set(_st.client_id_to_sid)
    else:
        pass
    done = 0
    for g in grants():
        if g.get("state") != "active" or float(g.get("expires_at") or 0) > now:
            continue
        elif g.get("client_id") not in online:
            continue
        else:
            pass
        client = db.get_client(g["client_id"]) or {}
        try:
            await _remove(g, client)
            _update("temp_admin_grants", g["id"], MAX_GRANTS, state="expired")
            db.add_audit_entry("system", "client.temp_admin.expired", g["client_id"], f"{g['user']} ({g['kind']})")
            done += 1
        except Exception as e:
            _update("temp_admin_grants", g["id"], MAX_GRANTS, error=str(e)[:200])
    return done


async def watch_loop() -> None:
    """Background loop (supervised in main.py)."""
    while _running:
        await asyncio.sleep(CHECK_INTERVAL_S)
        try:
            await expire_due()
        except Exception as e:
            print(f"[temp-admin] expiry check failed: {e}")
