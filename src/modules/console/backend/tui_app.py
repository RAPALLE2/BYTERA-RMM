# tui_app.py (module "console") - full-screen TUI for the RMM, built with Textual
# -----------------------------------------------------------------------------
# Started by the console command "tui" (console over SSH, in the dashboard or
# in the client app). It runs as its OWN process in a pseudo terminal; the
# console bridges the terminal bytes (tui_bridge.py).
#
# Data: the TUI does not open any network connection. It sends requests over
# an inherited socket (file descriptor in RMM_TUI_FD) to the console, which
# answers them through the real dashboard routes as the signed-in user
# (apicall.py) - same permissions, checks and audit entries as everywhere.
# Protocol: one JSON object per line.
#   TUI -> console: {"id": 1, "m": "GET", "p": "/api/clients", "q": {...}, "b": {...}}
#                   {"next": "shell myhost"}       (run this after the TUI ends)
#   console -> TUI: {"id": 1, "s": 200, "d": <json>}  or  {"id": 1, "s": 403, "e": "message"}
#
# This file must only import the standard library and Textual - it does not
# run inside the backend process.

from __future__ import annotations

import asyncio
import json
import os
import socket
import time
from datetime import datetime

from rich.text import Text
from textual import on, work
from textual.app import App, ComposeResult
from textual.binding import Binding
from textual.containers import Horizontal, Vertical, VerticalScroll
from textual.screen import ModalScreen
from textual.widgets import (Button, DataTable, Footer, Header, Input, Label, RichLog,
                             Static, TabbedContent, TabPane)


# ----------------------------------------------------------------------------- RPC
class RpcError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status


class Rpc:
    def __init__(self, fd: int):
        self.fd = fd
        self.reader = self.writer = None
        self.seq = 0
        self.waiting: dict[int, asyncio.Future] = {}

    async def start(self) -> None:
        sock = socket.socket(fileno=self.fd)
        self.reader, self.writer = await asyncio.open_connection(sock=sock, limit=64 * 1024 * 1024)
        asyncio.get_running_loop().create_task(self._read())

    async def _read(self) -> None:
        while True:
            line = await self.reader.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            fut = self.waiting.pop(msg.get("id"), None)
            if fut and not fut.done():
                fut.set_result(msg)
        for fut in self.waiting.values():
            if not fut.done():
                fut.set_exception(RpcError(0, "connection to the console lost"))

    def _send(self, obj: dict) -> None:
        self.writer.write(json.dumps(obj).encode() + b"\n")

    async def call(self, method: str, path: str, query: dict | None = None, body=None, timeout: float = 120):
        self.seq += 1
        fut = asyncio.get_running_loop().create_future()
        self.waiting[self.seq] = fut
        self._send({"id": self.seq, "m": method, "p": path, "q": query or {}, "b": body})
        await self.writer.drain()
        msg = await asyncio.wait_for(fut, timeout)
        if int(msg.get("s") or 0) >= 400:
            raise RpcError(int(msg.get("s") or 0), str(msg.get("e") or "error"))
        return msg.get("d")

    def next_command(self, cmd: str) -> None:
        try:
            self._send({"next": cmd})
        except Exception:
            pass


# ----------------------------------------------------------------------------- formatting
def fmt_bytes(b) -> str:
    b = float(b or 0)
    for u in ("B", "K", "M", "G", "T"):
        if b < 1024 or u == "T":
            return f"{b:.0f}{u}" if u == "B" else f"{b:.1f}{u}"
        b /= 1024
    return "-"


def fmt_uptime(s) -> str:
    s = int(s or 0)
    if not s:
        return "-"
    d, s = divmod(s, 86400)
    h, s = divmod(s, 3600)
    m = s // 60
    return f"{d}d {h}h" if d else (f"{h}h {m}m" if h else f"{m}m")


def fmt_ts(ms) -> str:
    try:
        return datetime.fromtimestamp(int(ms) / 1000).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return "-"


def pct(used, total) -> float:
    try:
        return 100.0 * float(used) / float(total) if total else 0.0
    except Exception:
        return 0.0


def bar(p: float, width: int = 10) -> Text:
    p = max(0.0, min(100.0, p))
    full = int(round(p / 100 * width))
    color = "green" if p < 60 else ("yellow" if p < 85 else "red")
    t = Text("█" * full, style=color)
    t.append("░" * (width - full), style="grey35")
    t.append(f" {p:3.0f}%")
    return t


# ----------------------------------------------------------------------------- dialogs
class Confirm(ModalScreen[bool]):
    BINDINGS = [Binding("escape", "dismiss(False)", "Cancel"), Binding("y", "dismiss(True)", "Yes")]

    def __init__(self, question: str):
        super().__init__()
        self.question = question

    def compose(self) -> ComposeResult:
        with Vertical(id="dlg"):
            yield Label(self.question, id="dlg-q")
            with Horizontal(id="dlg-btns"):
                yield Button("Yes", id="yes", variant="error")
                yield Button("Cancel", id="no")

    @on(Button.Pressed)
    def _pressed(self, ev: Button.Pressed) -> None:
        self.dismiss(ev.button.id == "yes")


class Ask(ModalScreen[str | None]):
    BINDINGS = [Binding("escape", "dismiss(None)", "Cancel")]

    def __init__(self, title: str, placeholder: str = ""):
        super().__init__()
        self.title_text, self.placeholder = title, placeholder

    def compose(self) -> ComposeResult:
        with Vertical(id="dlg"):
            yield Label(self.title_text, id="dlg-q")
            yield Input(placeholder=self.placeholder, id="dlg-in")

    def on_mount(self) -> None:
        self.query_one(Input).focus()

    @on(Input.Submitted)
    def _submit(self, ev: Input.Submitted) -> None:
        self.dismiss(ev.value.strip() or None)


class Output(ModalScreen[None]):
    BINDINGS = [Binding("escape", "dismiss", "Close"), Binding("q", "dismiss", "Close")]

    def __init__(self, title: str, text: str = ""):
        super().__init__()
        self.title_text, self.text = title, text

    def compose(self) -> ComposeResult:
        with Vertical(id="out"):
            yield Label(self.title_text, id="out-title")
            log = RichLog(id="out-log", wrap=True, markup=False, highlight=False)
            yield log
            yield Label("Esc / q closes", id="out-hint")

    def on_mount(self) -> None:
        if self.text:
            self.query_one(RichLog).write(self.text)

    def write(self, text: str) -> None:
        self.query_one(RichLog).write(text)


# ----------------------------------------------------------------------------- the app
class RmmTui(App):
    TITLE = "BYTERA RMM"
    CSS = """
    Screen { background: $surface; }
    #dev-top { height: auto; padding: 0 1; }
    #dev-filter { width: 1fr; }
    #dev-count { width: auto; padding: 1 1 0 2; color: $text-muted; }
    DataTable { height: 1fr; }
    #dev-detail { height: 9; border-top: solid $primary-darken-2; padding: 0 1; }
    #dlg { width: 70; height: auto; padding: 1 2; background: $panel; border: round $primary; }
    #dlg-q { margin-bottom: 1; }
    #dlg-btns { height: auto; align-horizontal: right; }
    #dlg-btns Button { margin-left: 1; }
    Confirm, Ask, Output { align: center middle; }
    #out { width: 90%; height: 85%; background: $panel; border: round $primary; padding: 0 1; }
    #out-title { text-style: bold; padding: 0 0 1 0; }
    #out-log { height: 1fr; }
    #out-hint { color: $text-muted; }
    #status { dock: bottom; height: 1; padding: 0 1; color: $text-muted; background: $boost; }
    """
    BINDINGS = [
        Binding("q", "quit", "Quit"),
        Binding("r", "refresh", "Refresh"),
        Binding("1", "tab('devices')", "Devices", show=False),
        Binding("2", "tab('jobs')", "Jobs", show=False),
        Binding("3", "tab('modules')", "Modules", show=False),
        Binding("4", "tab('audit')", "Audit", show=False),
        Binding("slash", "filter", "Filter"),
        Binding("enter", "open", "Shell / details"),
        Binding("x", "exec", "Run command"),
        Binding("b", "power('reboot')", "Reboot"),
        Binding("p", "power('shutdown')", "Shut down"),
        Binding("t", "top", "Live view"),
        Binding("space", "toggle", "Enable/disable", show=False),
        Binding("c", "cancel_job", "Cancel job", show=False),
    ]

    def __init__(self, rpc: Rpc, username: str):
        super().__init__()
        self.rpc, self.username = rpc, username
        self.clients: list[dict] = []
        self.jobs: list[dict] = []
        self.mods: list[dict] = []
        self.names: dict[str, str] = {}

    # ---------------------------------------------------------------- layout
    def compose(self) -> ComposeResult:
        yield Header(show_clock=True)
        with TabbedContent(initial="devices", id="tabs"):
            with TabPane("1 Devices", id="devices"):
                with Horizontal(id="dev-top"):
                    yield Input(placeholder="Filter: name, IP, OS, tag …  ( / )", id="dev-filter")
                    yield Label("", id="dev-count")
                yield DataTable(id="dev-table", cursor_type="row", zebra_stripes=True)
                yield Static("", id="dev-detail")
            with TabPane("2 Jobs", id="jobs"):
                yield DataTable(id="job-table", cursor_type="row", zebra_stripes=True)
            with TabPane("3 Modules", id="modules"):
                yield DataTable(id="mod-table", cursor_type="row", zebra_stripes=True)
            with TabPane("4 Audit", id="audit"):
                yield DataTable(id="audit-table", cursor_type="row", zebra_stripes=True)
        yield Static("", id="status")
        yield Footer()

    def on_mount(self) -> None:
        self.sub_title = f"signed in as {self.username}"
        self.query_one("#dev-table", DataTable).add_columns(
            " ", "Name", "OS", "IP", "CPU", "RAM", "Disk", "Uptime")
        self.query_one("#job-table", DataTable).add_columns("State", "Title", "By", "Started", "Detail")
        self.query_one("#mod-table", DataTable).add_columns("On", "Name", "ID", "Version", "Category", "Status")
        self.query_one("#audit-table", DataTable).add_columns("Time", "User", "Action", "Target", "Details")
        self.query_one("#dev-table", DataTable).focus()
        self.load_all()
        self.set_interval(5, self.load_clients)
        self.set_interval(3, self.load_jobs)

    def status(self, text: str, error: bool = False) -> None:
        self.query_one("#status", Static).update(Text(text, style="bold red" if error else ""))

    def active_tab(self) -> str:
        return self.query_one("#tabs", TabbedContent).active

    # ---------------------------------------------------------------- loading
    @work(exclusive=True, group="all")
    async def load_all(self) -> None:
        await asyncio.gather(self.load_clients(), self.load_jobs(), self.load_modules(), self.load_audit(),
                             return_exceptions=True)

    async def load_clients(self) -> None:
        try:
            self.clients = await self.rpc.call("GET", "/api/clients") or []
        except RpcError as e:
            self.status(f"Devices: {e}", True)
            return
        self.names = {c["id"]: c.get("hostname") or c["id"] for c in self.clients}
        self.draw_clients()

    def visible_clients(self) -> list[dict]:
        q = self.query_one("#dev-filter", Input).value.strip().lower()
        rows = sorted(self.clients, key=lambda c: (not c.get("online"), (c.get("hostname") or "").lower()))
        if not q:
            return rows
        def hay(c):
            return " ".join(str(x) for x in (c.get("hostname"), c.get("ip"), c.get("platform"), c.get("release"),
                                             c.get("tags"), c.get("id"), c.get("notes")) if x).lower()
        return [c for c in rows if all(part in hay(c) for part in q.split())]

    def draw_clients(self) -> None:
        t = self.query_one("#dev-table", DataTable)
        keep = None
        if t.row_count:
            try:
                keep = t.coordinate_to_cell_key(t.cursor_coordinate).row_key.value
            except Exception:
                keep = None
        t.clear()
        rows = self.visible_clients()
        for c in rows:
            m = c.get("metrics") or {}
            on = bool(c.get("online"))
            dot = Text("●", style="green") if on else Text("○", style="grey50")
            osname = " ".join(x for x in (c.get("platform"), c.get("release")) if x)[:22]
            t.add_row(dot, c.get("hostname") or c["id"], osname, c.get("ip") or "",
                      bar(m.get("cpuLoad") or 0, 6) if on else "-",
                      bar(pct(m.get("memUsed"), m.get("memTotal")), 6) if on else "-",
                      bar(pct(m.get("diskUsed"), m.get("diskTotal")), 6) if on else "-",
                      fmt_uptime(m.get("uptime")) if on else "-", key=c["id"])
        online = sum(1 for c in self.clients if c.get("online"))
        self.query_one("#dev-count", Label).update(f"{len(rows)} shown · {online}/{len(self.clients)} online")
        if keep:
            try:
                t.move_cursor(row=t.get_row_index(keep))
            except Exception:
                pass
        self.draw_detail()

    def current_client(self) -> dict | None:
        t = self.query_one("#dev-table", DataTable)
        if not t.row_count:
            return None
        try:
            cid = t.coordinate_to_cell_key(t.cursor_coordinate).row_key.value
        except Exception:
            return None
        return next((c for c in self.clients if c["id"] == cid), None)

    def draw_detail(self) -> None:
        c = self.current_client()
        box = self.query_one("#dev-detail", Static)
        if not c:
            box.update("")
            return
        m = c.get("metrics") or {}
        t = Text()
        t.append(f"{c.get('hostname')}", style="bold")
        t.append(f"  {'online' if c.get('online') else 'offline'}", style="green" if c.get("online") else "grey50")
        t.append(f"   agent {c.get('agent_version') or '-'}   id {c['id']}\n", style="grey62")
        t.append(f"CPU   {m.get('cpuModel') or '-'}  ({m.get('cpuCores') or '?'} cores)  "
                 f"load {m.get('load1', '-')} {m.get('load5', '-')} {m.get('load15', '-')}\n")
        t.append(f"RAM   {fmt_bytes(m.get('memUsed'))} / {fmt_bytes(m.get('memTotal'))}    "
                 f"Disk {fmt_bytes(m.get('diskUsed'))} / {fmt_bytes(m.get('diskTotal'))}    "
                 f"Processes {m.get('procCount', '-')}\n")
        t.append(f"Net   in {fmt_bytes(m.get('netIn'))}  out {fmt_bytes(m.get('netOut'))}    "
                 f"IP {c.get('ip') or '-'}    MAC {m.get('mac') or '-'}\n")
        if c.get("tags"):
            t.append(f"Tags  {c.get('tags')}\n")
        t.append("Enter shell · x run command · b reboot · p shut down · t live view", style="grey50")
        box.update(t)

    @on(DataTable.RowHighlighted, "#dev-table")
    def _hl(self, _ev) -> None:
        self.draw_detail()

    @on(Input.Changed, "#dev-filter")
    def _filter(self, _ev) -> None:
        self.draw_clients()

    @on(Input.Submitted, "#dev-filter")
    def _filter_done(self, _ev) -> None:
        self.query_one("#dev-table", DataTable).focus()

    async def load_jobs(self) -> None:
        try:
            self.jobs = (await self.rpc.call("GET", "/api/bgjobs", {"history": 1, "limit": 60}) or {}).get("jobs") or []
        except RpcError as e:
            self.status(f"Jobs: {e}", True)
            return
        t = self.query_one("#job-table", DataTable)
        keep = t.cursor_row if t.row_count else 0
        t.clear()
        style = {"running": "yellow", "done": "green", "error": "red", "cancelled": "grey50"}
        for j in self.jobs:
            st = j.get("status") or ("running" if j.get("running") else "?")
            t.add_row(Text(st, style=style.get(st, "")), (j.get("title") or "")[:60], j.get("by") or "",
                      fmt_ts(j.get("started")), (j.get("error") or j.get("detail") or "")[:70], key=j["id"])
        if t.row_count:
            t.move_cursor(row=min(keep, t.row_count - 1))

    async def load_modules(self) -> None:
        try:
            self.mods = (await self.rpc.call("GET", "/api/modules") or {}).get("modules") or []
        except RpcError as e:
            self.status(f"Modules: {e}", True)
            return
        t = self.query_one("#mod-table", DataTable)
        keep = t.cursor_row if t.row_count else 0
        t.clear()
        for m in sorted(self.mods, key=lambda m: (not m.get("enabled"), (m.get("name") or "").lower())):
            on = bool(m.get("enabled"))
            t.add_row(Text("●", style="green") if on else Text("○", style="grey50"), m.get("name") or m["id"],
                      m["id"], m.get("version") or "", m.get("category") or "",
                      m.get("status") or ("" if m.get("available", True) else m.get("unavailable_reason") or "unavailable"),
                      key=m["id"])
        if t.row_count:
            t.move_cursor(row=min(keep, t.row_count - 1))

    async def load_audit(self) -> None:
        try:
            rows = await self.rpc.call("GET", "/api/audit", {"limit": 300}) or []
        except RpcError as e:
            if e.status != 403:
                self.status(f"Audit: {e}", True)
            return
        t = self.query_one("#audit-table", DataTable)
        t.clear()
        for r in rows:
            t.add_row(fmt_ts(r.get("ts")), r.get("username") or "", r.get("action") or "",
                      self.names.get(r.get("target") or "", r.get("target") or "")[:30],
                      (r.get("details") or "")[:80])

    # ---------------------------------------------------------------- actions
    def action_tab(self, tab: str) -> None:
        self.query_one("#tabs", TabbedContent).active = tab
        table = {"devices": "#dev-table", "jobs": "#job-table", "modules": "#mod-table", "audit": "#audit-table"}[tab]
        self.query_one(table, DataTable).focus()

    def action_refresh(self) -> None:
        self.status("Refreshing …")
        self.load_all()

    def action_filter(self) -> None:
        self.action_tab("devices")
        self.query_one("#dev-filter", Input).focus()

    def _need_client(self, online: bool = True) -> dict | None:
        if self.active_tab() != "devices":
            return None
        c = self.current_client()
        if not c:
            return None
        if online and not c.get("online"):
            self.status(f"{c.get('hostname')} is offline", True)
            return None
        return c

    def action_open(self) -> None:
        tab = self.active_tab()
        if tab == "devices":
            c = self._need_client()
            if c:
                # Leave the TUI and continue in the console with an interactive shell.
                self.rpc.next_command(f"shell {c['id']}")
                self.exit()
        elif tab == "jobs":
            self.show_job()
        elif tab == "modules":
            self.action_toggle()

    def action_top(self) -> None:
        c = self._need_client()
        if c:
            self.rpc.next_command(f"top {c['id']}")
            self.exit()

    @work(group="action")
    async def action_exec(self) -> None:
        c = self._need_client()
        if not c:
            return
        cmd = await self.push_screen_wait(Ask(f"Run on {c.get('hostname')}:", "command, e.g. uptime"))
        if not cmd:
            return
        out = Output(f"{c.get('hostname')} $ {cmd}", "running …")
        self.push_screen(out)
        try:
            res = await self.rpc.call("POST", f"/api/clients/{c['id']}/exec", body={"command": cmd}, timeout=330) or {}
            res = res.get("result", res) if isinstance(res, dict) else res
            text = ""
            if isinstance(res, dict):
                text = (res.get("stdout") or "") + (("\n[stderr]\n" + res["stderr"]) if res.get("stderr") else "")
                text += f"\n[exit code {res.get('code')}]"
            else:
                text = str(res)
            out.write(text.strip() or "(no output)")
        except RpcError as e:
            out.write(f"Error: {e}")
        except asyncio.TimeoutError:
            out.write("No answer within 5 minutes - the job keeps running (see Jobs).")

    @work(group="action")
    async def action_power(self, action: str) -> None:
        c = self._need_client(online=False)
        if not c:
            return
        label = {"reboot": "Reboot", "shutdown": "Shut down"}[action]
        q = f"{label} {c.get('hostname')}?"
        if not c.get("online"):
            q += "  (offline - it will be queued and run when the device is back)"
        if not await self.push_screen_wait(Confirm(q)):
            return
        try:
            await self.rpc.call("POST", f"/api/clients/{c['id']}/power",
                                body={"action": action, "queue_offline": not c.get("online")})
            self.status(f"{label}: sent to {c.get('hostname')}")
        except RpcError as e:
            self.status(f"{label} failed: {e}", True)

    @work(group="action")
    async def action_toggle(self) -> None:
        if self.active_tab() != "modules":
            return
        t = self.query_one("#mod-table", DataTable)
        if not t.row_count:
            return
        mid = t.coordinate_to_cell_key(t.cursor_coordinate).row_key.value
        m = next((x for x in self.mods if x["id"] == mid), None)
        if not m:
            return
        verb = "disable" if m.get("enabled") else "enable"
        if not await self.push_screen_wait(Confirm(f"{verb.capitalize()} module {m.get('name') or mid}?")):
            return
        self.status(f"{verb.capitalize()} {mid} …")
        try:
            await self.rpc.call("POST", f"/api/modules/{mid}/{verb}", timeout=600)
            self.status(f"Module {mid}: {verb}d")
        except RpcError as e:
            self.status(f"Module {mid}: {e}", True)
        await self.load_modules()

    @work(group="action")
    async def show_job(self) -> None:
        t = self.query_one("#job-table", DataTable)
        if not t.row_count:
            return
        jid = t.coordinate_to_cell_key(t.cursor_coordinate).row_key.value
        try:
            j = await self.rpc.call("GET", f"/api/bgjobs/{jid}") or {}
        except RpcError as e:
            self.status(f"Job: {e}", True)
            return
        j = j.get("job", j)
        lines = [f"Status: {j.get('status')}   by {j.get('by')}   started {fmt_ts(j.get('started'))}",
                 f"Phase: {j.get('phase') or '-'}   {j.get('detail') or ''}"]
        if j.get("error"):
            lines.append(f"Error: {j['error']}")
        log = j.get("logs") or []
        if log:
            lines.append("")
            lines += [x if isinstance(x, str) else str(x.get("text") or x.get("t") or x) for x in log]
        if j.get("result") is not None and not log:
            lines += ["", json.dumps(j["result"], indent=2, ensure_ascii=False, default=str)[:20000]]
        self.push_screen(Output(j.get("title") or jid, "\n".join(lines)))

    @work(group="action")
    async def action_cancel_job(self) -> None:
        if self.active_tab() != "jobs":
            return
        t = self.query_one("#job-table", DataTable)
        if not t.row_count:
            return
        jid = t.coordinate_to_cell_key(t.cursor_coordinate).row_key.value
        if not await self.push_screen_wait(Confirm("Cancel this job?")):
            return
        try:
            await self.rpc.call("POST", f"/api/bgjobs/{jid}/cancel")
            self.status("Cancel requested")
        except RpcError as e:
            self.status(f"Cancel: {e}", True)


async def _amain() -> None:
    rpc = Rpc(int(os.environ["RMM_TUI_FD"]))
    await rpc.start()
    app = RmmTui(rpc, os.environ.get("RMM_TUI_USER", ""))
    await app.run_async()
    try:
        await rpc.writer.drain()
        rpc.writer.close()
    except Exception:
        pass


def main() -> None:
    asyncio.run(_amain())


if __name__ == "__main__":
    main()
