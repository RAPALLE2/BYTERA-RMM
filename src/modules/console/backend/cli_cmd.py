# cli_cmd.py (module "console") - CLI framework + core commands (Proxmox-like)
# ----------------------------------------------------------------------------
# Light argument parser (like argparse, but for the console): every command
# gets positionals, flags (--name value / --switch) and automatically -h/--help.
# On top of it: quick access (open), users, groups, settings.
# Further core features can be added following the same pattern.
from __future__ import annotations

from .commands import command, resolve, need, CommandError, UsageError, REGISTRY
from .shell import BOLD, RST, GREY, GREEN, CYAN, RED, YELLOW

try:
    from app import db
    from app.auth import hash_password, is_super_admin, user_has_permission
except Exception:                       # during a pure syntax check
    db = None


# ============================================================ Argument-Parser
class Opt:
    def __init__(self, name, help="", takes=True, multiple=False, default=None, choices=None):
        self.name, self.help, self.takes, self.multiple = name, help, takes, multiple
        self.default, self.choices = default, choices


class Arg:
    """Describes the arguments of a (sub)command and evaluates them."""

    def __init__(self, prog, summary, positionals=None, options=None, rest=None):
        self.prog = prog
        self.summary = summary
        self.positionals = positionals or []        # [(name, help), ...]
        self.options = {o.name: o for o in (options or [])}
        self.rest = rest                             # (name, help) for "everything else", or None

    def help_text(self) -> str:
        lines = [f"{BOLD}{self.prog}{RST} – {self.summary}", ""]
        usage = self.prog
        for n, _ in self.positionals:
            usage += f" <{n}>"
        if self.rest:
            usage += f" <{self.rest[0]}...>"
        if self.options:
            usage += " [options]"
        lines.append(f"{GREY}Usage:{RST} {usage}")
        if self.positionals:
            lines.append(f"\n{BOLD}Arguments{RST}")
            for n, h in self.positionals:
                lines.append(f"  {CYAN}{n:<18}{RST} {h}")
        if self.rest:
            lines.append(f"  {CYAN}{self.rest[0]+'...':<18}{RST} {self.rest[1]}")
        if self.options:
            lines.append(f"\n{BOLD}Options{RST}")
            for o in self.options.values():
                flag = f"--{o.name}" + (" <wert>" if o.takes else "")
                extra = f"  {GREY}(choices: {', '.join(o.choices)}){RST}" if o.choices else ""
                lines.append(f"  {CYAN}{flag:<22}{RST} {o.help}{extra}")
        lines.append(f"  {CYAN}{'-h, --help':<22}{RST} this help")
        return "\n".join(lines)

    def parse(self, con, argv: list[str]):
        if any(a in ("-h", "--help", "-?") for a in argv):
            con.line(self.help_text())
            return None
        pos, opts, i = [], {}, 0
        while i < len(argv):
            a = argv[i]
            # Single-letter short flags: -c  ->  option "c" (if defined)
            if len(a) == 2 and a[0] == "-" and a[1].isalpha() and a[1] in self.options and not self.options[a[1]].takes:
                opts[a[1]] = True
                i += 1
                continue
            if a.startswith("--"):
                name = a[2:]
                o = self.options.get(name)
                if not o:
                    raise UsageError(f"Unknown option: --{name}  ({self.prog} -h for help)")
                if o.takes:
                    if i + 1 >= len(argv):
                        raise UsageError(f"--{name} needs a value")
                    val = argv[i + 1]
                    if o.choices and val not in o.choices:
                        raise UsageError(f"--{name}: only {', '.join(o.choices)}")
                    if o.multiple:
                        opts.setdefault(name, []).append(val)
                    else:
                        opts[name] = val
                    i += 2
                else:
                    opts[name] = True
                    i += 1
            else:
                pos.append(a)
                i += 1
        # Assign the positionals
        result = {}
        for idx, (n, _) in enumerate(self.positionals):
            if idx >= len(pos):
                raise UsageError(f"Argument <{n}> missing  ({self.prog} -h for help)")
            result[n] = pos[idx]
        extra = pos[len(self.positionals):]
        if self.rest:
            result[self.rest[0]] = extra
        elif extra:
            raise UsageError(f"Too many arguments: {' '.join(extra)}")
        for o in self.options.values():
            result[o.name] = opts.get(o.name, [] if o.multiple else o.default)
        return result


def _need_admin(con):
    u = con.user
    if not (is_super_admin(u) or user_has_permission(u, "manage_users")):
        raise CommandError("No permission (user management).")


# ============================================================ open (Schnellzugriff)
_OPEN = Arg(
    "open", "Open something quickly – in the dashboard (-d, default) or in the client (-c)",
    positionals=[("target", "e.g. client, space, app, function")],
    rest=("rest", "rest of the address, e.g. node-100 remotescreen"),
    options=[
        Opt("dashboard", "open in the dashboard (default)", takes=False),
        Opt("client", "open in the client app", takes=False),
        Opt("d", "short for --dashboard", takes=False),
        Opt("c", "short for --client", takes=False),
        Opt("screen", "screen number (for remotescreen)"),
        Opt("fps", "frame rate (for remotescreen)"),
    ])


@command("open", "open <target> <rest...> [-d|-c]",
         "Schnellzugriff: client node-100 remotescreen, space name, app browser …",
         group="General", args=(["client", "space", "app", "function", "agent", "node", "dist"],))
async def _open(con, argv):
    r = _OPEN.parse(con, argv)
    if r is None:
        return
    kind = r["target"].lower()
    parts = [kind] + list(r["rest"])
    # Append parameters from the options
    q = []
    if r.get("screen"):
        q.append("screen=" + r["screen"])
    if r.get("fps"):
        q.append("fps=" + r["fps"])
    path = "/".join(parts)
    url = "bytera://" + path + ("/" + "&".join(q) if q else "")
    where = "client" if (r.get("client") or r.get("c")) else "dashboard"
    # The dashboard terminal recognizes this OSC sequence and opens the link
    # (in the dashboard or - with where=client - in the client app).
    con.w(f"\x1b]1337;bytera-open;{where};{url}\x07")
    con.line(f"{GREEN}→ opening{RST} {url}  {GREY}({'client app' if where == 'client' else 'dashboard'}){RST}")


# ============================================================ user
_USER_CREATE = Arg(
    "user create", "Create a user",
    positionals=[("name", "user name")],
    options=[
        Opt("password", "set the password"),
        Opt("display", "Anzeigename"),
        Opt("email", "E-Mail"),
        Opt("role", "role", choices=["user", "admin"], default="user"),
        Opt("groups", "assign group(s) (repeatable)", multiple=True),
        Opt("otp", "force one-time login/password change", takes=False),
    ])


@command("user", "user <list|create|delete|groups> …",
         "Manage users (user create name --password … --groups admin)",
         group="Administration", args=(["list", "create", "delete", "groups"],))
async def _user(con, argv):
    if not argv or argv[0] in ("-h", "--help"):
        con.line(f"{BOLD}user{RST} – manage users")
        con.line(f"  {CYAN}user list{RST}                     all users")
        con.line(f"  {CYAN}user create <name> [opt]{RST}      create ({GREY}user create -h{RST})")
        con.line(f"  {CYAN}user delete <name>{RST}            delete")
        con.line(f"  {CYAN}user groups <name>{RST}            groups of a user")
        return
    sub = argv[0].lower()
    rest = argv[1:]
    if sub == "list":
        rows = [[u["username"], u.get("display_name") or "", u.get("role") or "user"] for u in db.list_users()]
        from .commands import table
        table(con, rows, ["Name", "Display", "Role"]) if rows else con.line(f"{GREY}none{RST}")
    elif sub == "create":
        r = _USER_CREATE.parse(con, rest)
        if r is None:
            return
        _need_admin(con)
        if any(u["username"].lower() == r["name"].lower() for u in db.list_users()):
            raise CommandError(f"User '{r['name']}' already exists.")
        pw = r.get("password") or ""
        must_change = bool(r.get("otp")) or not pw
        ph = hash_password(pw or "changeme")
        groups = r.get("groups") or []
        gmap = {g["name"].lower(): g["id"] for g in db.list_groups()}
        for g in groups:
            if g.lower() not in gmap:
                raise CommandError(f"Group '{g}' does not exist.")
        u = db.create_user(r["name"], ph, r.get("display") or r["name"], r.get("role") or "user",
                           must_change, r.get("email"))
        if groups:
            try:
                db.set_user_groups(u["id"], [gmap[g.lower()] for g in groups])
            except Exception:
                pass
        db.add_audit_entry(con.user["username"], "console.user_create", target=u["id"], details=r["name"])
        con.line(f"{GREEN}User '{r['name']}' created{RST}"
                 + (f"  {GREY}(password change at the first login){RST}" if must_change else "")
                 + (f"  {GREY}groups: {', '.join(groups)}{RST}" if groups else ""))
    elif sub == "delete":
        _need_admin(con)
        if not rest:
            raise UsageError("Specify the name")
        u = next((x for x in db.list_users() if x["username"].lower() == rest[0].lower()), None)
        if not u:
            raise CommandError("User not found.")
        if not await con.confirm(f"Really delete user '{u['username']}'?"):
            con.line(f"{GREY}cancelled{RST}")
            return
        db.delete_user(u["id"])
        db.add_audit_entry(con.user["username"], "console.user_delete", target=u["id"], details=u["username"])
        con.line(f"{GREEN}deleted{RST}")
    elif sub == "groups":
        if not rest:
            raise UsageError("Specify the name")
        u = next((x for x in db.list_users() if x["username"].lower() == rest[0].lower()), None)
        if not u:
            raise CommandError("User not found.")
        gids = set(db.get_user_group_ids(u["id"]))
        names = [g["name"] for g in db.list_groups() if g["id"] in gids]
        con.line(f"{u['username']}: " + (", ".join(names) if names else f"{GREY}no groups{RST}"))
    else:
        raise UsageError(f"Unknown: {sub}")


# ============================================================ group
@command("group", "group <list|create|delete> …", "Manage groups",
         group="Administration", args=(["list", "create", "delete"],))
async def _group(con, argv):
    if not argv or argv[0] in ("-h", "--help"):
        con.line(f"{BOLD}group{RST} – manage groups")
        con.line(f"  {CYAN}group list{RST}                 all groups")
        con.line(f"  {CYAN}group create <name>{RST}        create")
        con.line(f"  {CYAN}group delete <name>{RST}        delete")
        return
    sub = argv[0].lower()
    rest = argv[1:]
    if sub == "list":
        from .commands import table
        rows = [[g["name"], str(len((g.get("permissions") or "").split(",")) if g.get("permissions") else 0)]
                for g in db.list_groups()]
        table(con, rows, ["Group", "Rights"]) if rows else con.line(f"{GREY}none{RST}")
    elif sub == "create":
        _need_admin(con)
        if not rest:
            raise UsageError("Specify the name")
        db.create_group(rest[0], [])
        con.line(f"{GREEN}Group '{rest[0]}' created{RST}")
    elif sub == "delete":
        _need_admin(con)
        if not rest:
            raise UsageError("Specify the name")
        g = next((x for x in db.list_groups() if x["name"].lower() == rest[0].lower()), None)
        if not g:
            raise CommandError("Group not found.")
        db.delete_group(g["id"])
        con.line(f"{GREEN}deleted{RST}")
    else:
        raise UsageError(f"Unknown: {sub}")


# ============================================================ settings
@command("settings", "settings <list|get|set> [key] [value]", "Server settings",
         group="Administration", args=(["list", "get", "set"],))
async def _settings(con, argv):
    if not argv or argv[0] in ("-h", "--help"):
        con.line(f"{BOLD}settings{RST} – server settings")
        con.line(f"  {CYAN}settings get <key>{RST}")
        con.line(f"  {CYAN}settings set <key> <value>{RST}")
        return
    sub = argv[0].lower()
    if sub == "get":
        if len(argv) < 2:
            raise UsageError("Specify the key")
        con.line(f"{argv[1]} = {db.get_setting(argv[1]) or GREY + '(empty)' + RST}")
    elif sub == "set":
        if not (is_super_admin(con.user) or user_has_permission(con.user, "see_settings")):
            raise CommandError("No permission.")
        if len(argv) < 3:
            raise UsageError("Specify key and value")
        db.set_setting(argv[1], " ".join(argv[2:]))
        con.line(f"{GREEN}set:{RST} {argv[1]} = {' '.join(argv[2:])}")
    else:
        raise UsageError(f"Unknown: {sub}")
