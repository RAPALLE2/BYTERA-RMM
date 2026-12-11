// console.js (module "console") - RMM console in the dashboard / in the client app
// --------------------------------------------------------------------------
// Terminal (MiniTerm) <-> WebSocket /api/console/ws. The console itself runs in the backend
// (shell.py, the same as via SSH). The header shows the SSH access if switched on.
import { getToken } from "/js/app/api.js";
import { getModuleApi } from "/js/app/modules.js";
import { esc } from "/js/app/utils.js";

export function renderConsole(body, win) {
  const via = win?.props?.via === "client" ? "client" : "";
  body.innerHTML = `
    <div style="height:100%;display:flex;flex-direction:column;min-height:0;background:#0b0f14">
      <div style="display:flex;gap:8px;align-items:center;padding:5px 10px;background:var(--panel);border-bottom:1px solid var(--border);font-size:12px">
        <span data-st style="flex:1;color:var(--subtext)">Connecting …</span>
        <span data-ssh style="color:var(--subtext)"></span>
        <button class="btn btn-sm" data-tui title="Full-screen dashboard in the terminal (devices, jobs, modules, audit)">TUI</button>
        <button class="btn btn-sm" data-re title="Reconnect">⟳</button>
      </div>
      <div data-term style="flex:1;min-height:0"></div>
    </div>`;
  const st = body.querySelector("[data-st]");
  const host = body.querySelector("[data-term]");
  let ws = null, term = null;

  fetch("/api/console/info", { headers: { Authorization: "Bearer " + (getToken() || "") } })
    .then((r) => r.ok ? r.json() : null).then((i) => {
      if (i?.ssh?.port) body.querySelector("[data-ssh]").innerHTML =
        `SSH: <code>ssh &lt;user&gt;@${esc(location.hostname)} -p ${i.ssh.port}</code>`;
    }).catch(() => {});

  async function connect() {
    try { ws?.close(); } catch { /* never mind */ }
    try { term?.dispose(); } catch { /* never mind */ }
    host.innerHTML = "";
    const { MiniTerm } = await import("/js/feature/terminalemu.js");
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/console/ws${via ? "?via=client" : ""}`;
    ws = new WebSocket(url, ["rmm-console", `rmmtoken.${getToken() || ""}`]);
    term = new MiniTerm(host, {
      onData: (d) => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: "i", d })); },
      onResize: (c, r) => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: "r", c, r })); },
    });
    st.textContent = "Connecting …";
    ws.onopen = () => { st.textContent = "Connected"; term.fit(); ws.send(JSON.stringify({ t: "r", c: term.cols, r: term.rows })); term.focus(); };
    ws.onmessage = (e) => {
      // Special sequence of the CLI (open command): \x1b]1337;bytera-open;<where>;<url>\x07
      // -> open the target in the dashboard or in the client app, show the rest normally.
      let data = String(e.data);
      data = data.replace(/\x1b\]1337;bytera-open;([^;]+);([^\x07]*)\x07/g, (_m, where, url) => {
        try {
          if (where === "client") {
            const cl = getModuleApi?.("client");
            if (cl && cl.openAppLink) { cl.openAppLink(url); return ""; }
          }
          window.byteraOpen?.(url);
        } catch { /* never mind */ }
        return "";
      });
      if (data) term.write(data);
    };
    ws.onclose = (e) => {
      st.textContent = e.code === 4403 ? "No access – the right “Use RMM console” is missing" : "Disconnected – ⟳ reconnects";
      st.style.color = e.code === 4403 ? "var(--danger)" : "var(--subtext)";
    };
  }
  body.querySelector("[data-re]").addEventListener("click", connect);
  body.querySelector("[data-tui]").addEventListener("click", () => {
    if (ws?.readyState === 1) { ws.send(JSON.stringify({ t: "i", d: "tui\r" })); term?.focus(); }
  });
  connect();
  return () => { try { ws?.close(); } catch { /* never mind */ } try { term?.dispose(); } catch { /* never mind */ } };
}
