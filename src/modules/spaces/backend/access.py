# access.py (Modul "spaces")
# --------------------------
# Who may do what?
#
# Rights (global, permission management -> general):
#   get_user_space    use your own personal space (also notebook, images in chat/tickets, music)
#   use_public_space  read public spaces and work in them
#   see_all_spaces    see all spaces (read only)
#   edit_all_spaces   edit and manage all spaces; create public spaces
#
# Team spaces need no right of their own: members (user or group)
# work in them, team admins manage the members. Everyone with get_user_space may create one.
#
# Levels: NONE < READ < WRITE < ADMIN  (ADMIN = manage, share, delete)

from app import db
from app.auth import is_super_admin, user_has_permission

NONE, READ, WRITE, ADMIN = 0, 1, 2, 3

PERMS = ("get_user_space", "use_public_space", "see_all_spaces", "edit_all_spaces")


def has(user, perm: str) -> bool:
    return is_super_admin(user) or user_has_permission(user, perm)


def group_ids(user) -> set[str]:
    try:
        return set(db.get_user_group_ids(user["id"]))
    except Exception:
        return set()


def member_role(user, sp: dict, gids: set[str] | None = None) -> str | None:
    """Role in the team space ("admin"/"member") or None. Admin wins."""
    gids = group_ids(user) if gids is None else gids
    role = None
    for m in sp.get("members", []):
        if (m.get("type") == "user" and m.get("id") == user["id"]) or (m.get("type") == "group" and m.get("id") in gids):
            if m.get("role") == "admin":
                return "admin"
            role = "member"
    return role


def level(user, sp: dict | None, gids: set[str] | None = None) -> int:
    if not sp or not user:
        return NONE
    if has(user, "edit_all_spaces"):
        return ADMIN
    lv = READ if has(user, "see_all_spaces") else NONE
    kind = sp.get("kind")
    if kind == "personal":
        if sp.get("owner") == user["id"] and has(user, "get_user_space"):
            return ADMIN
        return lv
    if kind == "team":
        role = member_role(user, sp, gids)
        if role == "admin" or sp.get("owner") == user["id"]:
            return ADMIN
        if role == "member":
            return max(lv, WRITE)
        return lv
    if kind == "public":
        if sp.get("owner") and sp.get("owner") == user["id"] and has(user, "use_public_space"):
            return ADMIN
        if has(user, "use_public_space"):
            return max(lv, WRITE)
        return lv
    return lv


def may_create(user, kind: str) -> bool:
    if kind == "team":
        return has(user, "get_user_space") or has(user, "edit_all_spaces")
    if kind == "public":
        return has(user, "edit_all_spaces")
    return False


def share_applies(user, share: dict, gids: set[str] | None = None) -> bool:
    """Does a user/group share apply to this user?"""
    if share.get("kind") != "users":
        return False
    if share.get("expires") and share["expires"] < __import__("time").time() * 1000:
        return False
    gids = group_ids(user) if gids is None else gids
    return user["id"] in share.get("users", []) or bool(gids & set(share.get("groups", [])))
