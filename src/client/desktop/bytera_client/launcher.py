# launcher.py - run bytera-rmm://launch?s=<server>&t=<start ticket>
# ------------------------------------------------------------------------
# The operating system starts the app with the link (urlscheme.py). Flow:
#   1) does the link belong to the configured server? (otherwise abort - never foreign servers/pages)
#   2) redeem the start ticket with the stored login (it belongs to the user)
#   3) shell -> RMM terminal in the app's own window
#      rdp/vnc/ssh -> /api/client/connect -> Cloudflare tunnel if needed (cloudflared access tcp)
#      -> start the matching software locally (mstsc/xfreerdp, VNC viewer, ssh in a terminal)
#   4) tunnel: small window "connection active · disconnect"; every 60 s a report to the
#      server (lease). Program ended or "disconnect" -> tunnel closed, lease freed.
from __future__ import annotations

import sys
import threading
import time
import tkinter as tk
import urllib.parse
from tkinter import messagebox

import hashlib

from . import browser, features, tunnel, vpn
from .vpn import vpn_my_path
from .api import Api, ApiError, normalize_server
from .store import Store, default_data_dir

BG, FG, SUB, ACC = "#0b1220", "#e6edf6", "#8fa1ba", "#2dd4bf"
LABEL = {"rdp": "Remote desktop", "vnc": "VNC", "ssh": "SSH", "shell": "RMM terminal", "vpn": "VPN tunnel"}


def parse(url: str) -> tuple[str, str]:
    u = urllib.parse.urlparse(url)
    if u.scheme != "bytera-rmm" or (u.netloc or u.path.strip("/")) != "launch":
        raise ValueError("Unknown link")
    q = dict(urllib.parse.parse_qsl(u.query))
    if not q.get("s") or not q.get("t"):
        raise ValueError("Incomplete link")
    return q["s"], q["t"]


class Launcher:
    def __init__(self, url: str):
        self.url = url
        self.root = tk.Tk()
        self.root.title("BYTERA RMM")
        self.root.configure(bg=BG)
        self.root.geometry("420x150")
        self.root.resizable(False, False)
        self.title = tk.Label(self.root, text="Connecting …", bg=BG, fg=FG, font=("Segoe UI", 11, "bold"), anchor="w")
        self.title.pack(fill="x", padx=16, pady=(16, 2))
        self.msg = tk.Label(self.root, text="", bg=BG, fg=SUB, font=("Segoe UI", 9), anchor="w", justify="left",
                            wraplength=390)
        self.msg.pack(fill="x", padx=16)
        # macOS draws buttons itself and would show the light text on a white button
        look = {} if sys.platform == "darwin" else {"bg": "#1b2a42", "fg": FG, "activebackground": "#24324a", "relief": "flat"}
        self.btn = tk.Button(self.root, text="Cancel", command=self.finish, padx=14, pady=4, **look)
        self.btn.pack(side="bottom", anchor="e", padx=16, pady=14)
        self.root.protocol("WM_DELETE_WINDOW", self.finish)
        self.store = Store(default_data_dir())
        self.api: Api | None = None
        self.cf = None
        self.prog = None
        self.lease = ""
        self.done = False
        threading.Thread(target=self.work, daemon=True).start()

    # ---------------------------------------------------------- UI (thread-safe)
    def ui(self, fn):
        self.root.after(0, fn)

    def status(self, title=None, msg=None):
        def f():
            if title is not None:
                self.title.config(text=title)
            if msg is not None:
                self.msg.config(text=msg)
        self.ui(f)

    def fail(self, text: str):
        def f():
            messagebox.showerror("BYTERA RMM", text, parent=self.root)
            self.finish()
        self.ui(f)

    # ---------------------------------------------------------- flow
    def work(self):
        try:
            server_link, ticket = parse(self.url)
            server, token = self.store.get("server"), self.store.load_token()
            if not (server and token):
                return self.fail("The client app is not signed in yet. Please open the app and sign in first.")
            if normalize_server(server_link) != normalize_server(server):
                return self.fail(f"The link belongs to another server ({server_link}).\nConfigured is {server}.")
            self.api = Api(server, verify_tls=not self.store.get("insecure", False), store=self.store)
            self.api.session(token)
            p = self.api.redeem(ticket)
            proto = p["protocol"]
            self.status(f"Opening {LABEL.get(proto, proto)} …")
            if proto == "vpn":
                # If the main app is running, IT does that (VPN area in the main window) - no second
                # process that sets up the same tunnel in parallel.
                from .vpnpanel import app_alive, forward_request
                if app_alive(default_data_dir()):
                    forward_request(default_data_dir(), p["vpn_tunnel"])
                    return self.ui(self.finish)
            if p.get("vpn_tunnel"):
                t = self.ensure_vpn(p["vpn_tunnel"])
                if proto == "vpn":
                    self.status("VPN tunnel active", f"“{t['name']}” is set up in WireGuard and connected.")
                    return self.ui(lambda: self.root.after(2500, self.finish))
                self.status(msg="VPN connected – waiting briefly for the tunnel …")
                time.sleep(3)
            if proto == "shell":
                browser.open_app_window(self.api.dashboard_url("terminal", p["client_id"]),
                                        default_data_dir() / "browser", size=(1000, 640))
                return self.ui(lambda: self.root.after(800, self.finish))
            res = self.api.connect(p["client_id"], proto, p.get("host_mode", "local"), p.get("host", ""),
                                   p.get("port_mode", "standard"), p.get("port"), bool(p.get("remember")),
                                   p.get("lifetime", "session"), p.get("user", ""))
            host, port, alias = res["host"], int(res["port"]), ""
            if res.get("tunnel"):
                self.lease = res["lease"]
                self.status(msg=f"Building the tunnel to {res['hostname']} …")
                self.cf, lport = tunnel.start(default_data_dir(), res["hostname"], res["token_id"], res["token_secret"],
                                              progress=lambda m: self.status(msg=m))
                host, port, alias = "127.0.0.1", lport, res["hostname"]
            text, self.prog = features.start_program(proto, host, port, res.get("user") or p.get("user", ""), alias)
            if not res.get("tunnel"):
                self.status(text, f"{host}:{port}")
                return self.ui(lambda: self.root.after(1500, self.finish))
            life = res.get("lifetime")
            life_txt = ("stays open permanently" if life == 0 else "closes after use" if life == "session"
                        else "open until " + time.strftime("%H:%M", time.localtime(res.get("expires") or 0)))
            self.status(f"{LABEL[proto]} via RMM tunnel active", f"{res['hostname']} → 127.0.0.1:{port}\nTunnel {life_txt}.")
            self.ui(lambda: self.btn.config(text="Disconnect"))
            self.watch()
        except (ApiError, ValueError, tunnel.TunnelError, features.FeatureError, KeyError) as e:
            self.fail(str(e))
        except Exception as e:      # noqa: BLE001
            self.fail(f"Error: {e}")

    def ensure_vpn(self, tid: str) -> dict:
        """Get the own tunnel and set it up/activate it in WireGuard AT ONCE (also without automation)."""
        data = self.api.request("GET", vpn_my_path(self.store))
        t = next((x for x in data.get("tunnels", []) if x["tunnel"] == tid), None)
        if not t:
            raise ValueError("The VPN tunnel was not found or has expired.")
        ok, why = vpn.supported()
        if not ok:
            raise ValueError(f"VPN not possible: {why}")
        from .vpnpanel import app_alive, forward_request, local_state
        if app_alive(default_data_dir()):
            # the main app sets it up (one place, no double installation); only wait here
            forward_request(default_data_dir(), tid)
            self.status(msg="The VPN is being set up in the RMM app (confirm administrator rights) …")
            for _ in range(90):
                if local_state(t["iface"]) == "active":
                    return t
                time.sleep(1)
            raise ValueError("The VPN tunnel did not connect in time – see the VPN area of the RMM app.")
        # FIRST remember it as "manual" - otherwise the background sync of the running app could
        # remove the freshly set up tunnel again (if it is not managed automatically)
        self.store.reload()
        manual = set(self.store.get("vpn_manual", []) or [])
        manual.add(t["iface"])
        self.store.set(vpn_manual=sorted(manual))
        self.status(msg="Setting up the VPN tunnel in WireGuard (administrator rights needed) …")
        vpn.install_locked(default_data_dir(), self.store, t["iface"], t["conf"])
        return t

    def watch(self):
        started, last_ping = time.time(), time.time()
        while not self.done:
            time.sleep(1)
            if self.cf and self.cf.poll() is not None:
                return self.fail("The tunnel was interrupted.")
            # Program ended (not at once - some programs hand off right away)
            if self.prog is not None and self.prog.poll() is not None and time.time() - started > 8:
                return self.ui(self.finish)
            if time.time() - last_ping > 60:
                last_ping = time.time()
                try:
                    self.api.tunnel_ping(self.lease)
                except ApiError as e:
                    if e.status == 404:
                        return self.fail("The tunnel was closed on the server.")

    def finish(self):
        if self.done:
            return
        self.done = True
        tunnel.stop(self.cf)
        if self.lease and self.api:
            try:
                self.api.tunnel_release(self.lease)
            except Exception:
                pass
        self.root.after(100, self.root.destroy)

    def run(self):
        self.root.mainloop()


def handle(url: str) -> None:
    Launcher(url).run()


def handle_deeplink(url: str) -> bool:
    """
    Internal address scheme  bytera://<kind>/<target...>  (like steam://...). Opens
    the dashboard in an app window and lets it jump to the target via ?go=...
    (resolved in the dashboard, bytera-url.js). True = handled.
    """
    if not url or not url.lower().startswith("bytera://"):
        return False
    try:
        from . import browser
        from .store import Store, default_data_dir
        from .api import Api
        store = Store(default_data_dir())
        server, token = store.get("server"), store.load_token()
        if not (server and token):
            try:
                root = tk.Tk(); root.withdraw()
                messagebox.showerror("BYTERA RMM",
                    "The client app is not signed in yet. Please open the app and sign in first.")
                root.destroy()
            except Exception:
                pass
            return True
        api = Api(server, verify_tls=not store.get("insecure", False), store=store)
        api.session(token)
        dash = api.dashboard_url()                       # .../#client-token=...
        base, _, frag = dash.partition("#")
        sep = "&" if "?" in base else "?"
        target = f"{base}{sep}go={urllib.parse.quote(url, safe='')}" + (("#" + frag) if frag else "")
        browser.open_app_window(target, default_data_dir() / "browser", size=(1200, 800))
    except Exception as e:
        try:
            root = tk.Tk(); root.withdraw()
            messagebox.showerror("BYTERA RMM", f"The link could not be opened:\n{e}")
            root.destroy()
        except Exception:
            pass
    return True
