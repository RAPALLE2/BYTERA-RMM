# menu.py (module "console") - the work menu ("menu", also at console start)
# ------------------------------------------------------------------------
# One clean full-screen interface for the daily work - in SSH, dashboard
# terminal and client app alike (plain ANSI, no extra package):
#
#   Home        what needs attention now (offline important devices, full
#               disks, security updates, open tickets) + the areas
#   Devices     filter as you type, Enter -> device menu (info, live view,
#               shell, processes, updates, reboot, agent update ...)
#   Updates     devices with pending updates (module "patching")
#   Tickets     open tickets (module "tickets")
#
# Keys: ↑/↓ (or j/k) select · Enter open · type to filter · Esc/← back ·
#       q quit to the command line · r refresh.
# Commands that print text run in the normal console; afterwards a key brings
# you back to the menu at the same place.
from __future__ import annotations

import asyncio
import re
import shlex
import time

from app import db, modules
from app.auth import is_super_admin, user_has_permission

from .shell import BOLD, CYAN, ESC, GREEN, GREY, RED, RST, YELLOW, CommandError
from .commands import _App, _clients, command, pct, ClientTop, FleetTop

INV = f"{ESC}[7m"
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def _vis(s: str) -> int:
    return len(_ANSI.sub("", s))


def _pad(s: str, w: int) -> str:
    n = _vis(s)
    if n >= w:
        out, cnt, i = [], 0, 0
        while i < len(s) and cnt < w - 1:
            m = _ANSI.match(s, i)
            if m:
                out.append(m.group(0)); i = m.end(); continue
            out.append(s[i]); cnt += 1; i += 1
        return "".join(out) + "…" + RST
    return s + " " * (w - n)


def _may(user, perm, cid=None) -> bool:
    return is_super_admin(user) or user_has_permission(user, perm, cid)


class Item:
    def __init__(self, label, hint="", action=None, color="", key=""):
        self.label, self.hint, self.action, self.color, self.key = label, hint, action, color, key


class Screen:
    def __init__(self, title, build, filterable=False):
        self.title, self.build, self.filterable = title, build, filterable
        self.items: list[Item] = []
        self.sel, self.top, self.filter = 0, 0, ""
        self.note = ""


class MenuApp(_App):
    own_keys = True

    def __init__(self, con, start=None):
        super().__init__(con)
        self.stack: list[Screen] = []
        self.next_cmd: str | None = None       # command to run in the console, then come back
        self.quit = False
        self.ask = None                         # (question, callback) for y/n
        self.msg, self.msg_at = "", 0.0
        self._dirty = True
        self.push(start or self.home_screen())

    # ------------------------------------------------------------ navigation
    def push(self, scr: Screen):
        scr.items = self._safe_build(scr)
        self.stack.append(scr)
        self._dirty = True

    def pop(self):
        if len(self.stack) > 1:
            self.stack.pop()
            self.cur.items = self._safe_build(self.cur)
        self._dirty = True

    @property
    def cur(self) -> Screen:
        return self.stack[-1]

    def _safe_build(self, scr):
        try:
            return scr.build() or []
        except Exception as e:  # noqa: BLE001
            return [Item(f"{RED}⚠ Could not load: {e}{RST}", "r = try again")]

    def visible(self) -> list[Item]:
        f = self.cur.filter.lower()
        return [i for i in self.cur.items if not f or f in _ANSI.sub("", i.label + " " + i.hint).lower()]

    def flash(self, text):
        self.msg, self.msg_at, self._dirty = text, time.time(), True

    def run_cmd(self, line: str):
        """Leave the menu, run a console command, return afterwards."""
        self.next_cmd = line
        self.stop()

    # ------------------------------------------------------------ keys
    def key(self, k):
        self._dirty = True
        if self.ask:
            q, cb = self.ask
            self.ask = None
            if k in ("y", "Y", "j", "J"):
                cb()
            else:
                self.flash("cancelled")
            return
        items = self.visible()
        scr = self.cur
        if k in ("\x1b[A", "up") or (k == "k" and not scr.filterable):
            scr.sel = max(0, scr.sel - 1)
        elif k in ("\x1b[B", "down") or (k == "j" and not scr.filterable):
            scr.sel = min(max(0, len(items) - 1), scr.sel + 1)
        elif k in ("\x1b[5~",):
            scr.sel = max(0, scr.sel - (self.con.rows - 8))
        elif k in ("\x1b[6~",):
            scr.sel = min(max(0, len(items) - 1), scr.sel + (self.con.rows - 8))
        elif k in ("\r", "\n", "\x1b[C"):
            if items and 0 <= scr.sel < len(items) and items[scr.sel].action:
                items[scr.sel].action()
        elif k in (ESC, "\x1b[D"):
            if scr.filter:
                scr.filter, scr.sel = "", 0
            elif len(self.stack) > 1:
                self.pop()
            else:
                self.quit = True
                self.stop()
        elif k in ("\x7f", "\b"):
            if scr.filter:
                scr.filter, scr.sel = scr.filter[:-1], 0
            elif len(self.stack) > 1:
                self.pop()
        elif k == "q" and not scr.filter:
            self.quit = True
            self.stop()
        elif k == "r" and not scr.filter:
            scr.items = self._safe_build(scr)
            self.flash("refreshed")
        elif len(k) == 1 and k.isprintable():
            # shortcut key of an item, otherwise type-to-filter
            hit = next((i for i in items if i.key and i.key == k and not scr.filter), None)
            if hit and hit.action and not scr.filterable:
                hit.action()
            elif scr.filterable:
                scr.filter += k
                scr.sel = 0

    # ------------------------------------------------------------ drawing
    def draw(self):
        W, H = self.con.cols, self.con.rows
        scr = self.cur
        items = self.visible()
        crumbs = " › ".join(s.title for s in self.stack)
        head = f"{INV}{BOLD} BYTERA RMM {RST}{INV} {crumbs} "
        right = f"{self.con.user['username']} · {time.strftime('%H:%M')} "
        lines = [_pad(head, W - len(right)) + f"{INV}{right}{RST}"]
        if scr.filterable:
            lines.append(f" {GREY}Filter:{RST} {scr.filter}{GREY}▏ (type to search, Esc clears){RST}" if scr.filter
                         else f" {GREY}Type to filter …{RST}")
        else:
            lines.append("")
        room = max(3, H - len(lines) - 3)
        scr.sel = min(scr.sel, max(0, len(items) - 1))
        if scr.sel < scr.top:
            scr.top = scr.sel
        if scr.sel >= scr.top + room:
            scr.top = scr.sel - room + 1
        lw = max(20, min(56, W // 2))
        if not items:
            lines.append(f"  {GREY}{'No match for “' + scr.filter + '”' if scr.filter else 'Nothing here.'}{RST}")
        for idx in range(scr.top, min(len(items), scr.top + room)):
            it = items[idx]
            sel = idx == scr.sel
            key = f"{GREY}{it.key}{RST} " if it.key and not scr.filterable else "  "
            label = f"{it.color}{it.label}{RST}" if it.color else it.label
            row = f" {key}{_pad(label, lw)}  {GREY}{it.hint}{RST}" if it.hint else f" {key}{label}"
            if sel:
                plain = _ANSI.sub("", row)
                lines.append(f"{INV}{_pad(plain, W)}{RST}")
            else:
                lines.append(row)
        while len(lines) < H - 2:
            lines.append("")
        if len(items) > room:
            lines[-1] = f" {GREY}{scr.sel + 1}/{len(items)}{RST}"
        if self.ask:
            foot = f" {YELLOW}{self.ask[0]} [y/N]{RST}"
        elif self.msg and time.time() - self.msg_at < 4:
            foot = f" {CYAN}{self.msg}{RST}"
        else:
            foot = f" {GREY}↑↓ select · Enter open · Esc back · r refresh · q command line{RST}"
        lines.append(foot)
        self.paint(lines[:H])

    async def run(self):
        last = 0.0
        while self.running:
            now = time.time()
            if self._dirty or now - last > 5:          # also redraw for the clock / live data
                if now - last > 5 and not self._dirty:
                    try:
                        self.cur.items = self._safe_build(self.cur)
                    except Exception:
                        pass
                self.draw()
                self._dirty, last = False, now
            await asyncio.sleep(0.05)

    # ------------------------------------------------------------ screens
    def home_screen(self) -> Screen:
        def build():
            u = self.con.user
            cl = _clients(u)
            on = sum(1 for c in cl if c["online"])
            att = self._attention(cl)
            items = []
            items.append(Item(f"{'⚠' if att else '✓'} Needs attention", f"{len(att)} item(s)" if att else "all good",
                              lambda: self.push(Screen("Needs attention", lambda: self._attention(_clients(self.con.user)))),
                              YELLOW if att else GREEN, "1"))
            items.append(Item("🖥  Devices", f"{on}/{len(cl)} online", lambda: self.push(self.devices_screen()), "", "2"))
            if modules.is_enabled("patching") and _may(u, "patching"):
                items.append(Item("⬆  Updates", self._patch_hint(), lambda: self.push(self.updates_screen()), "", "3"))
            if modules.is_enabled("tickets") and _may(u, "ticket_read"):
                items.append(Item("🎫 Tickets", self._ticket_hint(), lambda: self.push(self.tickets_screen()), "", "4"))
            items.append(Item("📊 Live overview", "CPU/RAM of all devices", lambda: self._live(None), "", "5"))
            if _may(u, "see_audit"):
                items.append(Item("📝 Audit log", "latest actions", lambda: self.run_cmd("audit"), "", "6"))
            items.append(Item("⌨  Command line", "all commands (help)", lambda: (setattr(self, "quit", True), self.stop()), "", "0"))
            return items
        return Screen("Home", build)

    def _attention(self, cl) -> list[Item]:
        out = []
        for c in cl:
            if not c["online"] and c.get("essential"):
                out.append(Item(f"○ {c['hostname']}", "important device is OFFLINE", self._dev_action(c), RED))
        for c in cl:
            m = c["m"] if c["online"] else {}
            worst = max([pct(d.get("used", 0), d.get("total", 0)) for d in (m.get("disks") or []) if d.get("total")] or [0])
            if worst >= 90:
                out.append(Item(f"● {c['hostname']}", f"disk {worst:.0f}% full", self._dev_action(c), YELLOW))
            mp = pct(m.get("memUsed", 0), m.get("memTotal", 0)) if m else 0
            if mp >= 95:
                out.append(Item(f"● {c['hostname']}", f"RAM {mp:.0f}%", self._dev_action(c), YELLOW))
        if modules.is_enabled("patching") and _may(self.con.user, "patching"):
            try:
                pm = modules.use("patching", "patching")
                ids = {c["id"]: c for c in cl}
                sec: dict = {}
                for p in pm.list_patches(level="security"):
                    if p["client_id"] in ids:
                        sec[p["client_id"]] = sec.get(p["client_id"], 0) + 1
                for cid, n in sec.items():
                    out.append(Item(f"⬆ {ids[cid]['hostname']}", f"{n} security update(s) pending", self._dev_action(ids[cid]), YELLOW))
            except Exception:
                pass
        return out

    def _patch_hint(self) -> str:
        try:
            pm = modules.use("patching", "patching")
            vis = {c["id"] for c in _clients(self.con.user)}
            ps = [p for p in pm.list_patches() if p["client_id"] in vis]
            return f"{len(ps)} pending on {len({p['client_id'] for p in ps})} device(s)" if ps else "everything up to date"
        except Exception:
            return ""

    def _ticket_hint(self) -> str:
        t = [x for x in getattr(self, "_ticket_cache", []) if str(x.get("status", "")).lower() not in ("closed", "resolved", "done")]
        return f"{len(t)} open" if hasattr(self, "_ticket_cache") else "open tickets"

    def devices_screen(self) -> Screen:
        def build():
            items = []
            for c in _clients(self.con.user):
                m = c["m"] if c["online"] else {}
                if c["online"]:
                    mp = pct(m.get("memUsed", 0), m.get("memTotal", 0))
                    hint = f"CPU {m.get('cpuLoad', 0):>3}% · RAM {mp:>3.0f}% · {c.get('ip') or ''}"
                    items.append(Item(f"{GREEN}●{RST} {c['hostname']}", hint, self._dev_action(c)))
                else:
                    items.append(Item(f"{GREY}○ {c['hostname']}{RST}", f"offline · {c.get('ip') or ''}", self._dev_action(c)))
            return items
        return Screen("Devices", build, filterable=True)

    def _dev_action(self, c):
        return lambda: self.push(self.device_screen(c))

    def device_screen(self, c) -> Screen:
        host = c["hostname"]
        q = shlex.quote(host)

        def build():
            cc = next((x for x in _clients(self.con.user) if x["id"] == c["id"]), c)
            on = cc["online"]
            u = self.con.user
            items = [Item("ℹ  Info", f"{'online' if on else 'offline'} · {cc.get('os') or cc.get('release') or ''}", lambda: self.run_cmd(f"info {q}"), "", "i")]
            if on:
                items.append(Item("📈 Live view", "CPU, RAM, disks, processes", lambda: self._live(cc), "", "l"))
            if on and _may(u, "c_terminal", cc["id"]):
                items.append(Item("⌨  Shell", "interactive shell (Ctrl+] ends)", lambda: self.run_cmd(f"shell {q}"), "", "s"))
            if on and _may(u, "c_taskmanager_view", cc["id"]):
                items.append(Item("📋 Processes", "list", lambda: self.run_cmd(f"ps {q}"), "", "p"))
            if modules.is_enabled("patching") and _may(u, "patching"):
                items.append(Item("⬆  Updates", "pending updates of this device", lambda: self.push(self.updates_screen(cc)), "", "u"))
            if on and _may(u, "c_power", cc["id"]):
                items.append(Item("🔄 Reboot", "", lambda: self._ask(f"Reboot {host}?", f"reboot {q} --yes"), YELLOW, "b"))
                items.append(Item("⏻  Shut down", "", lambda: self._ask(f"Shut down {host}?", f"shutdown {q} --yes"), RED, "d"))
            if on and _may(u, "manage_agent", cc["id"]):
                items.append(Item("🤖 Restart agent", "", lambda: self.run_cmd(f"agent {q} restart"), "", "a"))
                items.append(Item("⬆  Update agent", "install the current agent version", lambda: self._ask(f"Update the agent on {host}?", f"agent {q} update"), "", "g"))
            items.append(Item("← Back", "", self.pop, GREY, "0"))
            return items
        return Screen(host, build)

    def _ask(self, question, line):
        self.ask = (question, lambda: self.run_cmd(line))

    def _live(self, c):
        self.next_cmd = f"top {shlex.quote(c['hostname'])}" if c else "top"
        self.stop()

    def updates_screen(self, only=None) -> Screen:
        def build():
            pm = modules.use("patching", "patching")
            vis = {x["id"]: x for x in _clients(self.con.user)}
            ps = [p for p in pm.list_patches(client_id=only["id"] if only else None) if p["client_id"] in vis]
            if only:
                if not ps:
                    return [Item("✓ No pending updates", "", self.pop, GREEN)]
                return [Item(f"{p.get('name')}", f"{p.get('level')} · {p.get('source') or ''}", None,
                             RED if p.get("level") == "security" else "") for p in ps]
            per: dict = {}
            for p in ps:
                per.setdefault(p["client_id"], []).append(p)
            items = []
            for cid, lst in sorted(per.items(), key=lambda kv: -len(kv[1])):
                sec = sum(1 for p in lst if p.get("level") == "security")
                items.append(Item(vis[cid]["hostname"], f"{len(lst)} pending" + (f" · {sec} security" if sec else ""),
                                  (lambda c=vis[cid]: self.push(self.updates_screen(c))), RED if sec else ""))
            return items or [Item("✓ Everything up to date", "", self.pop, GREEN)]
        return Screen(f"Updates{' – ' + only['hostname'] if only else ''}", build, filterable=not only)

    def tickets_screen(self) -> Screen:
        def build():
            ts = [x for x in getattr(self, "_ticket_cache", [])
                  if str(x.get("status", "")).lower() not in ("closed", "resolved", "done")]
            if not ts:
                return [Item("✓ No open tickets", "", self.pop, GREEN)]
            return [Item(f"#{t.get('number') or t.get('id', '')[:6]} {t.get('title') or t.get('subject') or ''}",
                         f"{t.get('status', '')} · {t.get('priority', '')}", None,
                         RED if str(t.get("priority", "")).lower() in ("high", "urgent", "critical") else "") for t in ts]
        return Screen("Tickets", build, filterable=True)


async def _load_tickets(con, app: MenuApp):
    if not (modules.is_enabled("tickets") and _may(con.user, "ticket_read")):
        return
    try:
        from .apicall import call
        res = await call(con.user, "GET", "/api/tickets")
        app._ticket_cache = res if isinstance(res, list) else []
    except Exception:
        app._ticket_cache = []


@command("menu", "menu", "Work menu: what needs attention, devices, updates, tickets (also shown at start)",
         aliases=("m", "start", "home", "tui", "ui"), group="General")
async def _menu(con, argv):
    if con.cols < 50 or con.rows < 12:
        raise CommandError(f"The terminal is too small for the menu ({con.cols}×{con.rows}, needs 50×12)")
    stack = None
    while True:
        app = MenuApp(con)
        if stack:
            app.stack = stack
            for s in app.stack:
                s.items = app._safe_build(s)
        await _load_tickets(con, app)
        app.stack[0].items = app._safe_build(app.stack[0])
        await con.run_app(app)
        if app.quit or not app.next_cmd:
            con.line(f"{GREY}Command line - {BOLD}menu{RST}{GREY} opens the work menu again, {BOLD}help{RST}{GREY} shows all commands.{RST}")
            return
        stack = app.stack
        line = app.next_cmd
        con.line(f"{GREY}→ {line}{RST}")
        try:
            argv2 = shlex.split(line)
            cmd = con.commands.get(argv2[0])
            if cmd and cmd.allowed(con.user):
                await cmd.run(con, argv2[1:])
            else:
                con.line(f"{RED}Command not available: {argv2[0]}{RST}")
        except asyncio.CancelledError:
            raise
        except CommandError as e:
            con.line(f"{RED}{e}{RST}")
        except Exception as e:  # noqa: BLE001
            con.line(f"{RED}Error: {e}{RST}")
        if argv2 and argv2[0] in ("top",):
            continue                                  # full-screen views return straight to the menu
        k = await con.wait_key(f"\r\n{GREY}Enter = back to the menu · q = command line{RST} ")
        con.line()
        if k in ("q", "Q", "\x03"):
            return
