// urlscheme.js (module "url-scheme") - internal address scheme bytera://
// ---------------------------------------------------------------------------
// The format lives in THIS module. Opening goes via the core primitives in
// window.byteraOpenTarget (openApp, clientAction, selectClient, openNode,
// openSpace, openDist, notify) - that way the format stays a module, the
// window logic however in the core.
//
// Format:  bytera://<kind>/<p1>/<p2>?a=b
//   bytera://agent/<id>[/terminal|explorer|screen|files|tasks|edit|node]
//   bytera://node/<id> | bytera://node
//   bytera://space/<name>
//   bytera://dist[/<folder>]
//   bytera://app/<appId>
//   bytera://clients

const AGENT_ACTIONS = {
  terminal: "terminal", shell: "terminal", cmd: "terminal",
  explorer: "explorer", files: "explorer", dateien: "explorer",
  screen: "vnc", vnc: "vnc", remote: "vnc", remotescreen: "vnc", fernwartung: "vnc",
  tasks: "taskmanager", taskmanager: "taskmanager",
  guacamole: "guacamole", guac: "guacamole",
  edit: "edit", bearbeiten: "edit",
};

function H() {
  return window.byteraOpenTarget || {
    openApp: () => false, openModuleApp: () => false, clientAction: () => false,
    selectClient: () => false, openNode: () => false, openSpace: () => false,
    openDist: () => false, notify: (m) => { try { window.notify?.(m, "error", 7000); } catch { /* never mind */ } },
  };
}

export function isByteraUrl(s) {
  return typeof s === "string" && /^bytera:\/\//i.test(s.trim());
}

export function parseByteraUrl(raw) {
  if (!isByteraUrl(raw)) return null;
  let rest = raw.trim().slice("bytera://".length);
  const query = {};
  const q = rest.indexOf("?");
  if (q >= 0) {
    try { new URLSearchParams(rest.slice(q + 1)).forEach((v, k) => { query[k] = v; }); } catch { /* never mind */ }
    rest = rest.slice(0, q);
  }
  let parts = rest.split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  if (!parts.length) return null;
  // Parameters can also stand as an OWN path segment "k=v&k2=v2"
  // (e.g. bytera://agent/1234/remotescreen/screen=2&fps=10). These are pulled into the query.
  parts = parts.filter((seg) => {
    if (seg.includes("=")) {
      try { new URLSearchParams(seg).forEach((v, k) => { if (!(k in query)) query[k] = v; }); } catch { /* never mind */ }
      return false;
    }
    return true;
  });
  if (!parts.length) return null;
  return { kind: parts[0].toLowerCase(), parts: parts.slice(1), query, raw: raw.trim() };
}

export function makeByteraUrl(kind, ...segments) {
  const path = segments.filter((s) => s !== undefined && s !== null && s !== "")
    .map((s) => encodeURIComponent(String(s))).join("/");
  return `bytera://${kind}` + (path ? "/" + path : "");
}

export function resolveByteraUrl(raw) {
  const u = parseByteraUrl(raw);
  const h = H();
  if (!u) return false;
  const { kind, parts } = u;
  try {
    switch (kind) {
      case "agent": case "device": case "client": {
        const id = parts[0];
        if (!id) { h.openApp("clients"); return true; }
        const action = (parts[1] || "").toLowerCase();
        if (!action) { h.selectClient(id); return true; }
        if (action === "node") { h.openNode(id); return true; }
        const mapped = AGENT_ACTIONS[action];
        if (!mapped) { h.notify("Unknown device action: " + action); return true; }
        if (!h.clientAction(mapped, id, u.query)) h.notify("Device not found or no access.");
        return true;
      }
      case "clients": case "devices": h.openApp("clients"); return true;
      case "node": if (parts[0]) h.openNode(parts[0]); else h.openApp("nodes"); return true;
      case "space": case "spaces": {
        // bytera://space/<name>[/<subpath...>] -> the whole path to the spaces app
        const full = parts.join("/");
        if (!h.openSpace(parts[0] || "", full)) h.notify("The spaces module is not active.");
        return true;
      }
      case "dist": case "verteilung": h.openDist(parts[0] || ""); return true;
      case "tenant": case "tenants": case "mandant": {
        // bytera://tenant/<name>[/<go...>]: an open tenants window takes it over,
        // otherwise the app is opened with the tenant as props.
        if (!parts[0]) { if (!h.openModuleApp("tenants", {})) h.notify("Unknown app: tenants"); return true; }
        const detail = { ref: parts[0], go: parts.slice(1).join("/"), handled: false };
        window.dispatchEvent(new CustomEvent("bytera-tenant-open", { detail }));
        if (!detail.handled && !h.openModuleApp("tenants", { openTenant: detail.ref, go: detail.go }))
          h.notify("Unknown app: tenants");
        return true;
      }
      case "app": {
        const appId = parts[0];
        if (!appId) return true;
        if (h.openApp(appId)) return true;
        if (h.openModuleApp(appId, u.query)) return true;   // query as props (e.g. url=...)
        h.notify("Unknown app: " + appId);
        return true;
      }
      case "function": case "fn": case "action": {
        const name = parts[0];
        if (name && h.runFunction && h.runFunction(name, parts.slice(1), u.query)) return true;
        h.notify("Unknown function: " + (name || ""));
        return true;
      }
      default: h.notify("Unknown bytera:// target: " + kind); return true;
    }
  } catch (e) {
    h.notify("Could not open the link: " + (e && e.message ? e.message : e));
    return true;
  }
}

export function copyByteraUrl(url) {
  try {
    navigator.clipboard?.writeText(url).then(
      () => window.notify?.("Link copied: " + url, "success", 2500),
      () => window.notify?.(url, "info", 4000));
  } catch { window.notify?.(url, "info", 4000); }
}
