# guard.py (Modul "sso")
# ----------------------
# Condition for switching off: at least ONE local, active admin must
# exist - otherwise nobody could sign in after switching off.
#
#   local  = no directory account (auth_realm empty)
#   active = has a password (AD accounts have none) -> can sign in locally
#   admin  = role "admin" OR global right "Full Admin" (auth.is_super_admin;
#            an explicit "deny" on "admin" takes it away again)

from app import db
from app.auth import is_super_admin


def local_admins() -> list[dict]:
    out = []
    for u in db.list_users():
        if (u.get("auth_realm") or "").strip():
            continue
        if not (u.get("password_hash") or "").strip():
            continue
        if is_super_admin(u):
            out.append(u)
    return out
