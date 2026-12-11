# sqlcore.py (module "sql")
# ------------------------
# Shared logic for routes AND module hooks: database switch, restart,
# Docker database container.
#
# The actual mechanics (local SQLite as working copy, sync with the external DB,
# backups) stay in the core: app/dbsync.py. Reason: the backend must start cleanly
# even when this module is off or has crashed.

import os
import sys
import threading

from app import db, dbsync


def restart_soon(delay: float = 4.0) -> None:
    """Restart the backend - callable from any thread.

    The delay gives the UI time to still fetch the result.
    """
    def _go():
        try:
            sys.stdout.flush(); sys.stderr.flush()
        except Exception:
            pass
        os.execv(sys.executable, [sys.executable] + sys.argv)
    threading.Timer(delay, _go).start()


def run_switch(cfg: dict, mode: str, username: str, *, restart: bool = True) -> bool:
    """
    Switches the database mode (blocking - call it in the executor!).

      mode="external": local data -> external DB, from then on external mode
      mode="local":    external DB -> local file, from then on local mode

    Progress and errors land in dbsync.JOB. Returns: True on success.
    If something fails, the old mode stays; an already
    written local DB is restored from the backup.
    """
    old_cfg = dbsync.load_config()
    old_mode = old_cfg.get("mode", "local")
    backup = ""
    try:
        # 1) ALWAYS back up the local database first (fallback level).
        backup = dbsync.backup_local("switch-" + mode)
        dbsync.JOB["backup"] = backup
        dbsync.job_log(f"Backup created: {backup}")

        # 2) Copy the data.
        if mode == "external":
            res = dbsync.dump_local_to_external(cfg, track=True)
            detail = (f"local -> external ({cfg['type']}), "
                      f"{sum(res['tables'].values())} rows copied")
        else:
            if old_mode == "external":
                try:
                    dbsync.dump_local_to_external(old_cfg, track=False)
                    dbsync.job_log("Final sync into the external DB done.")
                except Exception as e:
                    dbsync.job_error("(final sync)", e)
            res = dbsync.restore_external_to_local(cfg, track=True)
            detail = (f"external ({cfg['type']}) -> local, "
                      f"{sum(res['tables'].values())} rows copied")

        # 3) Table errors = the switch failed.
        if dbsync.JOB["errors"]:
            if mode == "local" and backup:
                dbsync.restore_local_backup(backup)
                dbsync.JOB["restored"] = True
                dbsync.job_log("Local database restored from the backup.")
            dbsync.job_finish(
                False,
                f"{len(dbsync.JOB['errors'])} table(s) failed - "
                f"mode unchanged ({old_mode}).")
            return False

        # 4) Only now commit the mode.
        cfg["mode"] = mode
        dbsync.save_config(cfg)
        db.add_audit_entry(username, "database.mode_switched", details=detail)
        dbsync.job_finish(True, detail)
        if restart:
            dbsync.job_log("Backend restarting…")
            restart_soon()
        return True
    except Exception as e:
        dbsync.job_error("(switch)", e)
        try:
            if mode == "local" and backup:
                dbsync.restore_local_backup(backup)
                dbsync.JOB["restored"] = True
                dbsync.job_log("Local database restored from the backup.")
        except Exception as e2:
            dbsync.job_error("(restore)", e2)
        dbsync.job_finish(False, f"Aborted: {e}")
        return False


def docker_db_in_use(cfg: dict) -> bool:
    """Does the (external) configuration point at the Docker database container?"""
    try:
        from app import docker_services
        st = docker_services.status()
        if not (st.get("is_docker") and st.get("socket")):
            return False
        creds = docker_services.db_credentials() or {}
        return bool(creds.get("host")) and creds.get("host") == cfg.get("host")
    except Exception:
        return False


def stop_docker_db() -> None:
    """Stop the database container. Container and volume are kept."""
    from app import docker_services
    docker_services.disable("db", remove=False)
