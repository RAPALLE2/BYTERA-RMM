// netmodel.js (module "topology") - everything the RMM knows about the network, as ONE graph
// ------------------------------------------------------------------------------------------
// Used by the 3D view "Everything" (net3d.js). Sources - each one only if it is there and the
// user may see it (all calls go through the normal routes with their permission checks):
//   * agents            state.clients (incl. VM/LXC below their host)
//   * network scans     all maps of the topology module incl. manual edits and own nodes
//   * Proxmox           nodes, VMs and LXCs, also without an agent
//   * Docker            containers on the server and on nodes
//   * racks             devices and cables entered in "network closets"
// The same device from several sources becomes one node (agent > MAC > IP > name).
//
// Result: { nodes: Map(id -> {id, type, label, ip, os, online: true|false|null, agent, parent, src:Set, info}),
//           links: [{a, b, kind: "scan"|"line"|"cable"|"guess", color, label, la, lb}]   la/lb = port at a/b, errors: [text], scanned: bool }

import { moduleRequest, isModuleOn } from "/js/app/modules.js";
import { state } from "/js/app/state.js";
import { clientIconType } from "/js/app/deviceicons.js";

const get = (p) => moduleRequest(p);
const mac = (m) => String(m || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
const short = (n) => String(n || "").toLowerCase().split(".")[0].trim();
const isIp = (s) => /^\d+\.\d+\.\d+\.\d+$/.test(s || "");
const privateIp = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip || "");
const net24 = (ip) => (isIp(ip) && privateIp(ip) ? ip.split(".").slice(0, 3).join(".") : "");
const KIND = { patch: null, blank: null, shelf: null, pdu: null, ups: "ups", other: "device" };

// Same arrangement as on the 2D map (topology.js layout()): own positions win, the rest in rows.
function mapLayout(m) {
  const W = 160, o = m.overrides || {}, levels = new Map(), pos = {};
  for (const n of m.map?.nodes || []) { const l = n.level ?? 99; if (!levels.has(l)) levels.set(l, []); levels.get(l).push(n); }
  const sorted = [...levels.keys()].sort((a, b) => a - b);
  let y = 0;
  for (const l of sorted) {
    const row = levels.get(l), per = l < sorted[sorted.length - 1] || row.length <= 8 ? row.length : Math.max(4, Math.ceil(Math.sqrt(row.length * 1.8)));
    row.forEach((n, i) => { const k = Math.floor(i / per), w = Math.min(per, row.length - k * per); pos[n.id] = { x: (i % per - (w - 1) / 2) * W, y: y + k * W }; });
    y += W * Math.ceil(row.length / per);
  }
  for (const n of o.custom_nodes || []) pos[n.id] = { x: n.x || 0, y: n.y || 0 };
  for (const [k, p] of Object.entries(o.pos || {})) if (pos[k]) pos[k] = { x: p.x, y: p.y };
  return pos;
}

// source: "" = everything, otherwise one map ("backend", client id of a node, "map:<id>")
// quick = without Proxmox and Docker (they can take seconds) - for the first picture
export async function loadNetwork(source = "", quick = false) {
  const errors = [];
  const safe = async (name, fn, dflt) => { try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); return dflt; } };

  // ---- fetch everything in parallel
  let sources = [];
  const [allMaps, racks, pve, docker] = await Promise.all([
    safe("Topology", async () => {
      const r = await get("/api/topology/sources");
      sources = [...new Set(r.sources || [])].filter((x) => !(r.maps || []).some((m) => m.source === x))
        .map((x) => ({ source: x, label: x === "backend" ? "" : state.clients.find((c) => c.id === x)?.hostname || x })).concat(r.maps || []);
      const src = [...new Set([...(r.sources || []), ...(r.maps || []).map((m) => m.source)])];
      return (await Promise.all(src.map((s) => get(`/api/topology/map?source=${encodeURIComponent(s)}`).catch(() => null)))).filter(Boolean);
    }, []),
    safe("Racks", async () => (await get("/api/topology/racks")).closets || [], []),
    !quick && isModuleOn("proxmox") ? safe("Proxmox", async () => {
      const list = (await get("/api/proxmox/clients")).clients || [];
      if (!list.length) return null;
      const map = await get("/api/proxmox/guest-map").catch(() => ({ map: {}, heads: {} }));
      const hosts = await Promise.all(list.map(async (h) => {
        try {
          const [o, g] = await Promise.all([get(`/api/proxmox/${h.client_id}/overview`), get(`/api/proxmox/${h.client_id}/guests`)]);
          return { ...h, nodes: o.nodes || [], guests: g.guests || [] };
        } catch (e) { errors.push(`Proxmox ${h.hostname || ""}: ${e.message}`); return { ...h, nodes: [], guests: [] }; }
      }));
      return { map: map.map || {}, heads: map.heads || {}, hosts };
    }, null) : null,
    !quick && isModuleOn("docker") ? safe("Docker", async () => {
      const t = ((await get("/api/docker/targets")).targets || []).filter((x) => x.ok);
      return Promise.all(t.map(async (x) => ({ ...x, containers: (await get(`/api/docker/containers?target=${encodeURIComponent(x.target)}`).catch(() => ({}))).containers || [] })));
    }, []) : [],
  ]);

  const maps = source ? allMaps.filter((m) => m.source === source) : allMaps;
  const nodes = new Map(), used = new Set(), boxes = [], links = [], alias = new Map();
  const id = (x) => { while (alias.has(x)) x = alias.get(x); return x; };
  const add = (key, d, src) => {
    key = id(key);
    let n = nodes.get(key);
    if (!n) { n = { id: key, type: "", label: "", ip: "", os: "", online: null, agent: "", parent: "", src: new Set(), info: {} }; nodes.set(key, n); }
    for (const k of ["type", "label", "ip", "os", "agent", "parent"]) if (!n[k] && d[k]) n[k] = d[k];
    if (n.online === null && d.online !== undefined) n.online = d.online;
    Object.assign(n.info, d.info || {});
    n.src.add(src);
    return n;
  };
  const link = (a, b, kind, more = {}) => { if (a && b && id(a) !== id(b)) links.push({ a, b, kind, ...more }); };

  // ---- agents
  const byName = new Map(), byMac = new Map(), byIp = new Map();
  const remember = (m, k, v) => { if (k) m.set(k, m.has(k) && m.get(k) !== v ? null : v); };       // null = ambiguous
  for (const c of state.clients) {
    const key = `a:${c.id}`;
    add(key, { type: clientIconType(c), label: c.hostname || c.id, ip: c.ip || "", os: c.os || c.platform || "", online: !!c.online,
               agent: c.id, parent: c.parent_client_id ? `a:${c.parent_client_id}` : "" }, "agent");
    remember(byName, short(c.hostname), key); remember(byIp, c.ip, key); remember(byMac, mac(c.metrics?.mac), key);
    for (const i of c.metrics?.interfaces || []) remember(byMac, mac(i?.mac), key);
  }

  // ---- Proxmox: nodes, VMs, containers
  const guestAgent = new Map(Object.entries(pve?.map || {}).map(([cid, g]) => [`${g.host}|${g.type}|${g.vmid}`, `a:${cid}`]));
  const clusterOf = new Map();
  for (const h of pve?.hosts || []) {
    const names = [...new Set([...h.nodes.map((n) => n.node), ...h.guests.map((g) => g.node)])].filter(Boolean);
    for (const nn of names) {
      const head = pve.heads?.[h.client_id]?.[nn]?.id, same = byName.get(short(nn));
      const key = head && nodes.has(`a:${head}`) ? `a:${head}` : same || (names.length === 1 ? `a:${h.client_id}` : `pn:${names.slice().sort().join(",")}:${nn}`);
      const st = h.nodes.find((n) => n.node === nn);
      const n = add(key, { type: "hypervisor", label: nn, online: st ? st.status === "online" : undefined }, "proxmox");
      if (n.type === "server" || n.type === "device") n.type = "hypervisor";
      remember(byName, short(nn), key);
      clusterOf.set(`${h.client_id}|${nn}`, key);
    }
    for (const g of h.guests) {
      if (g.template) continue;
      const host = clusterOf.get(`${h.client_id}|${g.node}`), ty = g.type === "qemu" ? "vm" : "lxc";
      let key = guestAgent.get(`${h.client_id}|${g.type}|${g.vmid}`);
      if (!key) {                                          // not linked yet: an agent with the same name on this host
        const s = byName.get(short(g.name)), sn = s && nodes.get(s);
        if (sn && (sn.parent === host || ["vm", "lxc", "ct"].includes(sn.type))) key = s;
      }
      key = key && nodes.has(key) ? key : `pg:${g.node}:${g.vmid}:${g.name || ""}`;
      const n = add(key, { type: ty, label: g.name || `${g.vmid}`, online: g.status === "running", info: { vmid: g.vmid, cpu: g.maxcpu, mem: g.maxmem } }, "proxmox");
      n.type = ty; n.parent = host;
      remember(byName, short(g.name), key);
    }
  }

  // ---- Docker
  for (const t of docker || []) {
    const cid = t.target.startsWith("node:") ? t.target.slice(5) : "", key = cid ? `a:${cid}` : "rmm";
    if (!t.containers.length) continue;
    add(key, { type: "server", label: cid ? t.name : "RMM server", online: true }, "docker");
    for (const c of t.containers) {
      add(`dc:${t.target}:${c.id}`, { type: "docker", label: c.name, os: c.image || "", online: c.state === "running", parent: key }, "docker");
    }
  }

  // ---- network scans + manual edits
  let scanned = false;
  for (const m of maps) {
    const o = m.overrides || {}, local = new Map(), scope = m.source, pos = source ? mapLayout(m) : null;
    if (source) boxes.push(...(o.boxes || []));
    const place = (n, custom) => {
      const meta = custom ? {} : (o.meta || {})[n.id] || {};
      const type = (custom ? n.type : meta.type) || n.type || "device", ip = meta.ip || n.ip || "", label = meta.label || n.label || n.hostname || ip || "";
      const agent = (custom ? n.agent_id : meta.agent_id) || (n.agent || {}).id || "", mm = mac(n.mac);
      let key = "";
      if (n.id === "www" || type === "www") key = "www";
      else if (agent && nodes.has(`a:${agent}`)) key = `a:${agent}`;
      else if (mm && byMac.get(mm)) key = byMac.get(mm);
      else if (ip && byIp.get(ip)) key = byIp.get(ip);
      else if (!custom && label !== ip && byName.get(short(label))) key = byName.get(short(label));
      else if (mm) key = `m:${mm}`;
      else if (isIp(ip)) key = privateIp(ip) ? `i:${scope}:${ip}` : `i:${ip}`;
      else key = `n:${scope}:${n.id}`;
      const x = add(key, { type, label, ip, os: meta.os || n.os || n.vendor || "", online: custom ? undefined : true, info: { mac: n.mac, vendor: n.vendor, ports: n.ports, note: meta.note || n.info } }, custom ? "own" : "scan");
      if ((custom ? n.type : meta.type)) x.type = type;       // chosen by hand
      if (n.gateway) x.gateway = true;
      if (mm) byMac.set(mm, x.id);
      local.set(n.id, x.id); used.add(x.id);
      if (pos && !x.pos) x.pos = pos[n.id] || { x: 0, y: 0 };
    };
    for (const n of m.map?.nodes || []) { scanned = true; place(n, false); }
    for (const n of o.custom_nodes || []) place(n, true);
    const gone = new Set((o.removed_edges || []).map((e) => e.slice().sort().join("|")));
    const flows = new Map((o.flows || []).map((f) => [f.id, f]));
    for (const [a, b] of m.map?.edges || []) if (!gone.has([a, b].sort().join("|"))) {
      const e = o.edge_props?.[[a, b].sort().join("|")] || {};
      link(local.get(a), local.get(b), e.flow || e.color ? "line" : "scan", { color: e.color || flows.get(e.flow)?.color || "", label: e.label || flows.get(e.flow)?.name || "",
        la: e.la || "", lb: e.lb || "" });
    }
    for (const l of o.lines || []) { const f = flows.get(l.flow); link(local.get(l.a), local.get(l.b), "line", { color: l.color || f?.color || "", label: l.label || f?.name || "", la: l.la || "", lb: l.lb || "" }); }
  }

  // ---- racks: devices, and cables followed through the patch panels
  for (const c of racks) {
    const items = new Map((c.items || []).map((i) => [i.id, i])), key = new Map();
    for (const i of items.values()) {
      const type = i.kind in KIND ? KIND[i.kind] : i.kind;
      if (!type) continue;
      const same = i.name ? byName.get(short(i.name)) : "";
      const k = i.agent_id && nodes.has(`a:${i.agent_id}`) ? `a:${i.agent_id}` : same || `r:${i.id}`;
      const n = add(k, { type, label: i.name || type, info: { rack: `${c.name} · ${(c.racks || []).find((r) => r.id === i.rack)?.name || ""}` } }, "rack");
      if (["switch", "router", "nas"].includes(i.kind) && ["server", "device", "pc"].includes(n.type)) n.type = i.kind;
      key.set(i.id, n.id);
    }
    const plug = new Map();
    for (const w of c.cables || []) for (const [e, o] of [[w.a, w.b], [w.b, w.a]]) if (e.i) plug.set(`${e.i}|${e.p}|${e.s}`, { w, o });
    const done = new Set();
    for (const [k, first] of plug) {
      const [i] = k.split("|");
      if (!key.has(i)) continue;
      let { w, o } = first, guard = 0;
      while (o?.i && items.get(o.i)?.kind === "patch" && guard++ < 50) {
        const nx = plug.get(`${o.i}|${o.p}|${o.s === "r" ? "f" : "r"}`);
        if (!nx) { o = null; break; }
        ({ w, o } = nx);
      }
      if (o?.i && key.has(o.i)) {
        const d = [k, `${o.i}|${o.p}|${o.s}`].sort().join(" ");
        if (!done.has(d)) { done.add(d); link(key.get(i), key.get(o.i), "cable", { color: first.w.color, label: first.w.label || "", la: `Port ${k.split("|")[1]}`, lb: `Port ${o.p}` }); }
      }
    }
  }

  // ---- tidy up: parents must exist and must not run in circles
  for (const n of nodes.values()) {
    n.type = n.type || "device";
    if (n.parent) n.parent = id(n.parent);
    if (!nodes.has(n.parent) || n.parent === n.id) n.parent = "";
    for (let p = n.parent, g = 0; p; p = nodes.get(p).parent) if (p === n.id || g++ > 20) { n.parent = ""; break; }
  }
  // One map only: exactly what is on it, plus the VMs/containers of the hosts on it.
  if (source) {
    const keep = (n) => { for (let x = n, g = 0; x && g < 20; x = nodes.get(x.parent), g++) if (used.has(x.id)) return true; return false; };
    for (const n of [...nodes.values()]) if (!keep(n)) nodes.delete(n.id);
    for (const n of nodes.values()) if (!nodes.has(n.parent)) n.parent = "";
    return { nodes, links: links.filter((l) => nodes.has(l.a) && nodes.has(l.b)), boxes, errors, scanned, sources };
  }
  // A scan only knows "device - gateway". Where a cable is entered, that is the better answer;
  // a guest hangs on its host.
  const cabled = new Set(links.filter((l) => l.kind === "cable").flatMap((l) => [l.a, l.b]));
  const infra = new Set(["www", "isp", "router", "firewall", "switch", "ap", "controller", "subnet"]);
  let out = links.filter((l) => {
    if (!nodes.has(l.a) || !nodes.has(l.b)) return false;
    if (l.kind !== "scan") return true;
    const [a, b] = [nodes.get(l.a), nodes.get(l.b)];
    if (a.parent || b.parent) return false;
    return !((cabled.has(a.id) && !infra.has(a.type)) || (cabled.has(b.id) && !infra.has(b.type)));
  });
  const seen = new Set();
  out = out.filter((l) => { const k = [l.a, l.b].sort().join("|") + [l.kind, l.color, l.label, l.la, l.lb].join("~"); return !seen.has(k) && seen.add(k); });

  // Devices nobody has connected: to the router of the same /24 network, otherwise to a network node.
  const linked = new Set(out.flatMap((l) => [l.a, l.b])), gw = new Map();
  for (const n of nodes.values()) if (net24(n.ip) && (n.gateway || (["router", "firewall"].includes(n.type) && !gw.has(net24(n.ip))))) gw.set(net24(n.ip), n.id);
  for (const n of [...nodes.values()]) {
    if (n.parent || linked.has(n.id) || n.id === "www") continue;
    const s = net24(n.ip);
    if (s) {
      let g = gw.get(s);
      if (!g) { g = `sn:${s}`; add(g, { type: "subnet", label: `${s}.0/24`, info: { guess: true } }, "guess"); gw.set(s, g); }
      if (g !== n.id) out.push({ a: g, b: n.id, kind: "guess" });
    }
  }
  if (!nodes.has("www") && nodes.size) add("www", { type: "www", label: "Internet" }, "guess");
  if (nodes.has("www")) {                                  // the top devices of each part hang on the Internet
    const has = new Set(out.flatMap((l) => [l.a, l.b]).filter((x) => out.some((l) => (l.a === "www" && l.b === x) || (l.b === "www" && l.a === x))));
    for (const g of new Set(gw.values())) if (!has.has(g) && !out.some((l) => l.kind === "scan" && (l.a === g || l.b === g) && /^(www|i:)/.test(l.a === g ? l.b : l.a))) out.push({ a: "www", b: g, kind: "guess" });
  }
  return { nodes, links: out, boxes, errors, scanned, sources };
}
