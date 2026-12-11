// Example module (frontend): a small app that shows how it is done.
//
//  - the render function gets (body, win): body = content of the window, win = window info
//  - core files are imported with ABSOLUTE paths (/js/app/...)
//  - moduleRequest = authenticated backend call (JSON), errors -> exception
//  - If the app throws an exception while drawing, ONLY this window shows an error;
//    the module is disabled and a crash report is stored (see the modules app).

import { moduleRequest, getModules } from "/js/app/modules.js";
import { openWindow } from "/js/app/windowmanager.js";
import { esc } from "/js/app/utils.js";

export function renderExample(body, win) {
  // Intentional crash while drawing (window is opened with props.crash)
  if (win?.props?.crash) throw new Error("Intentional frontend crash (crash demo)");

  body.innerHTML = `
    <div style="padding:18px;display:flex;flex-direction:column;gap:12px">
      <h3 style="margin:0">🧪 Example module</h3>
      <p style="margin:0;color:var(--subtext);font-size:13px;line-height:1.5">
        This app belongs to the module <code>example</code>. It calls an endpoint of the backend part
        and can demonstrate the crash protection. Guide: <code>src/modules/example/backend/GUIDE.md</code>.
      </p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn-primary" id="ex-hello">Ask the backend</button>
        <button class="btn" id="ex-fe-crash">Test a frontend crash</button>
        <button class="btn" id="ex-be-crash">Test a backend crash</button>
      </div>
      <pre id="ex-out" style="margin:0;background:var(--panel-2);border-radius:8px;padding:10px;font-size:12px;min-height:70px;white-space:pre-wrap"></pre>
    </div>`;
  const out = body.querySelector("#ex-out");
  const show = (v) => { out.textContent = typeof v === "string" ? v : JSON.stringify(v, null, 2); };

  body.querySelector("#ex-hello").onclick = async () => {
    try { show(await moduleRequest("/api/example/hello")); }
    catch (e) { show("Error: " + e.message); }
  };
  // New window whose render() throws on purpose -> fatal: the module is disabled.
  body.querySelector("#ex-fe-crash").onclick = () =>
    openWindow({ key: "example-crash", appId: "example", title: "Crash demo", props: { crash: true }, w: 420, h: 220 });
  // The endpoint only exists when the sub-feature "Crash demo" is switched on.
  body.querySelector("#ex-be-crash").onclick = async () => {
    try { await moduleRequest("/api/example/crash"); }
    catch (e) { show("Answer: " + esc(e.message)); }
  };
  show({ activeModules: getModules().map((m) => m.id) });
}
