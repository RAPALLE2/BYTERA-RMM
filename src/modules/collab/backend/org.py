"""
org.py
------
Organisation hierarchy: who reports to whom?

A node is either a USER or a GROUP and has at most
one manager (also a user or group). This makes a
tree that the org chart app shows.

Why all this: managers may view the calendars of their reports
and enter appointments there (see routers/calendar_routes.py).

Important: "reports to" is evaluated transitively - the boss of the boss sees
the level below too. Group membership counts as well:
if a GROUP reports to someone, that also applies to its members.
"""

import time

from app import db

NODE_TYPES = ("user", "group")


def _now() -> int:
    return int(time.time() * 1000)


def key(ntype: str, nid: str) -> str:
    return f"{ntype}:{nid}"


# ------------------------------------------------------------------
# Reading
# ------------------------------------------------------------------

def all_links() -> list[dict]:
    return [dict(r) for r in db._conn.execute("SELECT * FROM org_hierarchy")]


def parent_of(ntype: str, nid: str) -> tuple[str, str] | None:
    row = db._conn.execute(
        "SELECT parent_type, parent_id FROM org_hierarchy"
        " WHERE child_type = ? AND child_id = ?", (ntype, nid)).fetchone()
    if not row or not row["parent_id"]:
        return None
    return (row["parent_type"], row["parent_id"])


def children_of(ntype: str | None, nid: str | None) -> list[tuple[str, str]]:
    if ntype is None:
        rows = db._conn.execute(
            "SELECT child_type, child_id FROM org_hierarchy WHERE parent_id IS NULL").fetchall()
    else:
        rows = db._conn.execute(
            "SELECT child_type, child_id FROM org_hierarchy"
            " WHERE parent_type = ? AND parent_id = ?", (ntype, nid)).fetchall()
    return [(r["child_type"], r["child_id"]) for r in rows]


def set_parent(child_type: str, child_id: str,
               parent_type: str | None, parent_id: str | None) -> None:
    """Sets the manager. parent=None -> top level.
    Prevents cycles (a node must not become its own manager)."""
    if child_type not in NODE_TYPES:
        raise ValueError("child_type must be 'user' or 'group'")
    if parent_type and parent_type not in NODE_TYPES:
        raise ValueError("parent_type must be 'user' or 'group'")
    if parent_id and (parent_type, parent_id) == (child_type, child_id):
        raise ValueError("A node cannot report to itself")
    if parent_id:
        # Would the new manager already be a report? -> cycle
        cur = (parent_type, parent_id)
        seen = set()
        while cur:
            if cur == (child_type, child_id):
                raise ValueError("That would create a cycle "
                                 "(the new manager already reports to this node)")
            if key(*cur) in seen:
                break
            seen.add(key(*cur))
            cur = parent_of(*cur)
    db._conn.execute(
        "INSERT INTO org_hierarchy (child_type, child_id, parent_type, parent_id, updated_at)"
        " VALUES (?, ?, ?, ?, ?)"
        " ON CONFLICT(child_type, child_id) DO UPDATE SET"
        " parent_type = excluded.parent_type, parent_id = excluded.parent_id,"
        " updated_at = excluded.updated_at",
        (child_type, child_id, parent_type, parent_id, _now()))
    db._conn.commit()


def remove_node(ntype: str, nid: str) -> None:
    """Clean up when a user/group is deleted: own row gone,
    reports move up one level."""
    parent = parent_of(ntype, nid)
    db._conn.execute("DELETE FROM org_hierarchy WHERE child_type = ? AND child_id = ?",
                     (ntype, nid))
    db._conn.execute(
        "UPDATE org_hierarchy SET parent_type = ?, parent_id = ?, updated_at = ?"
        " WHERE parent_type = ? AND parent_id = ?",
        (parent[0] if parent else None, parent[1] if parent else None, _now(), ntype, nid))
    db._conn.commit()


# ------------------------------------------------------------------
# Determine reports (transitively)
# ------------------------------------------------------------------

def descendants(ntype: str, nid: str) -> set[str]:
    """All (transitively) subordinate nodes as {"user:id", "group:id", …}."""
    out: set[str] = set()
    stack = [(ntype, nid)]
    while stack:
        cur = stack.pop()
        for child in children_of(*cur):
            k = key(*child)
            if k in out:
                continue
            out.add(k)
            stack.append(child)
    return out


def subordinate_user_ids(user: dict) -> set[str]:
    """
    All users who report to this user - directly, via
    intermediate levels or because they are in a reporting GROUP.
    In addition the user's own groups count as a starting point:
    if a group is a manager, that applies to all its members.
    """
    roots = [("user", user["id"])]
    for gid in db.get_user_group_ids(user["id"]):
        roots.append(("group", gid))

    nodes: set[str] = set()
    for r in roots:
        nodes |= descendants(*r)

    users: set[str] = set()
    for k in nodes:
        t, _, i = k.partition(":")
        if t == "user":
            users.add(i)
        elif t == "group":
            # All members of a reporting group count as reporting
            rows = db._conn.execute(
                "SELECT user_id FROM user_groups WHERE group_id = ?", (i,)).fetchall()
            users.update(r["user_id"] for r in rows)
    users.discard(user["id"])
    return users


def is_supervisor_of(user: dict, target_user_id: str) -> bool:
    return target_user_id in subordinate_user_ids(user)


# ------------------------------------------------------------------
# Tree for the frontend
# ------------------------------------------------------------------

def build_tree() -> dict:
    """
    Returns nodes + edges for the org chart app:
      {"nodes": [{type,id,name,workspace,role,is_ad_group}], "links": {childKey: parentKey}}
    Nodes without an entry in org_hierarchy count as top level.
    """
    users = db.list_users()
    groups = db.list_groups()
    links = {}
    for r in all_links():
        if r["parent_id"]:
            links[key(r["child_type"], r["child_id"])] = key(r["parent_type"], r["parent_id"])

    nodes = []
    for u in users:
        nodes.append({
            "type": "user", "id": u["id"],
            "name": u.get("display_name") or u["username"],
            "username": u["username"],
            "workspace": u.get("workspace") or "",
            "role": u.get("role"),
        })
    for g in groups:
        nodes.append({
            "type": "group", "id": g["id"], "name": g["name"],
            "is_ad_group": bool(g.get("is_ad_group")),
            "unmanaged": bool(g.get("unmanaged")),
            "workspace": "",
        })
    return {"nodes": nodes, "links": links}
