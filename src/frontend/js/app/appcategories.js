// appcategories.js (Core)
// -----------------------
// ONE grouping of all apps into categories, shared by both designs:
//   * Futuristic: default folders in the start menu (startmenu.js creates them
//     on first start resp. once for existing layouts; the users' own folders
//     stay untouched)
//   * Classic Hard (module "styles"): grouped app navigation on the left
//
// Modules can set an app's category themselves: in module.json under
// "apps": [{ "id": "...", "category": "netzwerk" }]. Without it the table
// APP_CATEGORY below applies, otherwise "weitere".

export const CATEGORIES = [
  { key: "geraete",        name: "Devices & management", icon: "🖥️" },
  { key: "fernzugriff",    name: "Remote access",        icon: "🖱️" },
  { key: "automatisierung",name: "Automation",           icon: "⚙️" },
  { key: "netzwerk",       name: "Network",              icon: "🌐" },
  { key: "infrastruktur",  name: "Infrastructure",       icon: "🧱" },
  { key: "zusammenarbeit", name: "Collaboration",        icon: "💬" },
  { key: "sicherheit",     name: "System & security",    icon: "🔐" },
  { key: "extras",         name: "Extras",               icon: "🧰" },
  { key: "weitere",        name: "More",                 icon: "📁" },
];

const APP_CATEGORY = {
  // Devices & management
  clients: "geraete", manage: "geraete", tenants: "geraete", inventory: "geraete",
  dist: "geraete", deployment: "geraete", patching: "geraete",
  "winadmin-updates": "geraete", "winadmin-registry": "geraete", "temp-usb": "geraete",
  "headless-screen": "geraete", tagmanager: "geraete", software: "geraete", backup: "geraete",
  "tenant-link": "geraete", provision: "automatisierung",
  // Remote access
  console: "fernzugriff", guacamole: "fernzugriff", "relay-explorer": "fernzugriff",
  "relay-manager": "fernzugriff", recordings: "fernzugriff", "proxmox-console": "fernzugriff",
  webbrowser: "fernzugriff", webapp: "fernzugriff", vdisplay: "fernzugriff",
  // Automation
  scripts: "automatisierung", bulk: "automatisierung", automation: "automatisierung",
  // Network
  network: "netzwerk", portscan: "netzwerk", speedtest: "netzwerk", topology: "netzwerk",
  vpn: "netzwerk", cloudflare: "netzwerk", webserver: "netzwerk", traceroute: "netzwerk",
  links: "netzwerk", geotrack: "netzwerk",
  // Infrastructure
  proxmox: "infrastruktur", docker: "infrastruktur", nodes: "infrastruktur",
  "sql-database": "infrastruktur", bmc: "infrastruktur",
  // Collaboration
  tickets: "zusammenarbeit", chat: "zusammenarbeit", calendar: "zusammenarbeit",
  todos: "zusammenarbeit", orgchart: "zusammenarbeit", notepad: "zusammenarbeit",
  spaces: "zusammenarbeit", aichat: "zusammenarbeit", notifications: "zusammenarbeit",
  announce: "zusammenarbeit", home: "zusammenarbeit", finance: "zusammenarbeit",
  // System & security
  settings: "sicherheit", permissions: "sicherheit", modules: "sicherheit", audit: "sicherheit",
  "sso-realms": "sicherheit", addir: "sicherheit", privacy: "sicherheit",
  iptracker: "sicherheit", canary: "sicherheit", passwords: "sicherheit", usbguard: "sicherheit",
  // Extras
  calculator: "extras", clock: "extras", audioplayer: "extras", gaminghub: "extras",
  towerdefense: "extras", example: "extras", toolbox: "extras", workbay: "extras",
};

const _override = {};   // categories reported by modules (module.json)

// Module authors write the category in many ways ("Fernzugriff", "Werkzeuge",
// "network" …) - map common names onto the keys.
const ALIAS = {
  devices: "geraete", geräte: "geraete", verwaltung: "geraete", management: "geraete",
  fernzugriff: "fernzugriff", remote: "fernzugriff", "remote access": "fernzugriff",
  automation: "automatisierung", automatisierung: "automatisierung",
  network: "netzwerk", netzwerk: "netzwerk",
  infrastructure: "infrastruktur", infrastruktur: "infrastruktur", betrieb: "infrastruktur", operations: "infrastruktur",
  collaboration: "zusammenarbeit", zusammenarbeit: "zusammenarbeit", kommunikation: "zusammenarbeit",
  security: "sicherheit", sicherheit: "sicherheit", system: "sicherheit",
  tools: "extras", werkzeuge: "extras", extras: "extras", fun: "extras",
};
export function normCategory(key) {
  const k = String(key || "").trim().toLowerCase();
  if (CATEGORIES.some((c) => c.key === k && k !== "weitere")) return k;
  return ALIAS[k] || "";
}

export function setAppCategory(appId, key, fallback) {
  const k = normCategory(key) || (APP_CATEGORY[appId] ? "" : normCategory(fallback));
  if (k) _override[appId] = k;
}

export function categoryOf(appId) {
  if (_override[appId]) return _override[appId];
  if (APP_CATEGORY[appId]) return APP_CATEGORY[appId];
  if (String(appId).startsWith("webapp")) return "fernzugriff";   // saved web apps
  return "weitere";
}

export function categoryInfo(key) {
  return CATEGORIES.find((c) => c.key === key) || CATEGORIES[CATEGORIES.length - 1];
}

/** apps: [{id, ...}] -> [{key, name, icon, apps:[...]}] in fixed order,
 *  empty categories omitted. Order within: as passed. */
export function groupApps(apps) {
  const by = new Map(CATEGORIES.map((c) => [c.key, []]));
  for (const a of apps) by.get(categoryOf(a.id))?.push(a);
  return CATEGORIES.map((c) => ({ ...c, apps: by.get(c.key) })).filter((g) => g.apps.length);
}
