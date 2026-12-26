// init.js (module "demo") - shows a small "Demo mode" pill at the top of the dashboard.
// The text comes from the module setting "banner" (GET /api/demo/info, public).
import { BACKEND_URL } from "/js/app/config.js";

export async function init() {
  try {
    const r = await fetch(`${BACKEND_URL}/api/demo/info`);
    if (!r.ok) return;
    const d = await r.json();
    if (!d.banner) return;
    let el = document.getElementById("bytera-demo-pill");
    if (!el) {
      el = document.createElement("div");
      el.id = "bytera-demo-pill";
      document.body.appendChild(el);
    }
    Object.assign(el.style, {
      position: "fixed",
      top: "calc(env(safe-area-inset-top, 0px) + 6px)",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "2147483000",
      padding: "3px 14px",
      borderRadius: "999px",
      background: "rgba(185,164,245,.94)",
      color: "#1b1433",
      font: "600 12px/1.6 system-ui, sans-serif",
      boxShadow: "0 2px 10px rgba(0,0,0,.25)",
      pointerEvents: "none",
      maxWidth: "92vw",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    });
    el.textContent = d.banner;
  } catch { /* the banner is optional */ }
}
