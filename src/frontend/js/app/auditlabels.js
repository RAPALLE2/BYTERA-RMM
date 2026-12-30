// auditlabels.js - readable names for ALL audit actions
// ----------------------------------------------------------------------
// The backend writes ~300 different audit actions ("client.temp_admin.grant",
// "emergency.stop" ...). Only a few had a hand-made label, all others showed
// up raw in the audit log. This builds a readable label from the action name
// itself: area + words, in English and German. New actions get a sensible
// label automatically; a hand-made label (audit_* key) still wins.
import { getLanguage } from "./i18n.js";

const CAT = {
  activation: ["Activation", "Aktivierung"], ad_groups: ["AD groups", "AD-Gruppen"], agent: ["Agent", "Agent"],
  ai: ["AI", "KI"], api: ["API", "API"], automation: ["Automation", "Automatisierung"], backend: ["Backend", "Backend"],
  backup: ["Backup", "Backup"], bgjob: ["Background job", "Hintergrundjob"], bmc: ["BMC", "BMC"],
  branding: ["Branding", "Branding"], calendar: ["Calendar", "Kalender"], calls: ["Calls", "Anrufe"],
  canary: ["Canary", "Canary"], client: ["Client", "Client"], cloudflare: ["Cloudflare", "Cloudflare"],
  console: ["Console", "Konsole"], database: ["Database", "Datenbank"], deployment: ["Deployment", "Bereitstellung"],
  diag: ["Diagnostics", "Diagnose"], dist: ["Dist", "Dist"], docker: ["Docker", "Docker"],
  emergency: ["Emergency stop", "Notaus"], enrollment: ["Enrollment", "Registrierung"], file: ["File", "Datei"],
  folder: ["Folder", "Ordner"], geo: ["Location tracking", "Standortverfolgung"], grants: ["Permissions", "Rechte"],
  guac: ["Guacamole", "Guacamole"], inventory: ["Inventory", "Inventar"], links: ["Links", "Links"],
  location: ["Location", "Standort"], login: ["Sign-in", "Anmeldung"], migration: ["Migration", "Migration"],
  modstore: ["Module store", "Modul-Store"], module: ["Module", "Modul"], network: ["Network", "Netzwerk"],
  node: ["Node", "Node"], notify: ["Notifications", "Benachrichtigungen"], org: ["Organisation", "Organisation"],
  patch: ["Updates", "Updates"], pm: ["Password manager", "Passwortmanager"], portforward: ["Port forwarding", "Portweiterleitung"],
  privacy: ["Privacy", "Datenschutz"], provision: ["Provisioning", "Provisionierung"], proxmox: ["Proxmox", "Proxmox"],
  queue: ["Queue", "Warteschlange"], realm: ["Directory", "Verzeichnis"], relay: ["Relay", "Relay"],
  script: ["Script", "Skript"], security: ["Security", "Sicherheit"], server: ["Server", "Server"],
  sessions: ["Sessions", "Sitzungen"], settings: ["Settings", "Einstellungen"], software: ["Software", "Software"],
  source: ["Source", "Quellcode"], tempusb: ["Temporary USB", "Temporärer USB"], tenant: ["Tenant", "Mandant"],
  tenant_link: ["Tenant link", "Mandanten-Kopplung"], ticket: ["Ticket", "Ticket"], tickets: ["Tickets", "Tickets"],
  toolbox: ["Toolbox", "Toolbox"], topology: ["Topology", "Topologie"], usbguard: ["USB guard", "USB-Schutz"],
  user: ["User", "Benutzer"], vpn: ["VPN", "VPN"], webhook: ["Webhook", "Webhook"], webproxy: ["Web proxy", "Web-Proxy"],
  webserver: ["Web server", "Webserver"], website: ["Website", "Website"], wol: ["Wake-on-LAN", "Wake-on-LAN"],
};

// word -> German (English stays the word itself, with a few nicer spellings)
const DE = {
  access: "Zugriff", account: "Konto", ad: "AD", add: "hinzufügen", added: "hinzugefügt", admin: "Admin",
  agent: "Agent", all: "alle", applied: "angewendet", approve: "genehmigen", approved: "genehmigt",
  assigned: "zugewiesen", attach: "anhängen", auth: "Authentifizierung", auto: "automatisch", backup: "Backup",
  blocked: "gesperrt", build: "bauen", buildenv: "Build-Umgebung", built: "gebaut", cancel: "abbrechen",
  cell: "Zelle", certificate: "Zertifikat", changed: "geändert", clear: "leeren", cleared: "geleert",
  closed: "geschlossen", code: "Code", comment: "Kommentar", config: "Konfiguration", connect: "verbinden",
  connection: "Verbindung", create: "anlegen", created: "angelegt", credentials: "Zugangsdaten", db: "Datenbank",
  decide: "entscheiden", delete: "löschen", deleted: "gelöscht", denied: "verweigert", deploy: "verteilen",
  detach: "trennen", device: "Gerät", disable: "deaktivieren", disabled: "deaktiviert", discover: "erkennen",
  dist: "Dist", docker: "Docker", download: "herunterladen", downloaded: "heruntergeladen", dropped: "gelöscht",
  edit: "bearbeiten", enable: "aktivieren", enabled: "aktiviert", ended: "beendet", endpoint: "Endpunkt",
  enter: "betreten", erase: "Löschung", erasure: "Löschung", event: "Ereignis", eventlog: "Ereignisprotokoll",
  exec: "ausgeführt", executed: "ausgeführt", expired: "abgelaufen", export: "Export", extracted: "entpackt",
  failed: "fehlgeschlagen", features: "Funktionen", file: "Datei", folder: "Ordner", from: "aus",
  ftp: "FTP", fullupgrade: "Komplett-Upgrade", grant: "gewähren", guest: "Gast", handoff: "Übergabe",
  head: "Hauptknoten", hide: "ausblenden", history: "Verlauf", import: "Import", imported: "importiert",
  inserted: "eingefügt", install: "installieren", installer: "Installer", installers: "Installer",
  invite: "Einladung", issue: "ausstellen", issued: "ausgestellt", job: "Job", kdbx: "KDBX", key: "Schlüssel",
  keys: "Schlüssel", kill: "beenden", linked: "verknüpft", log: "Protokoll", logbundle: "Log-Paket",
  login: "Anmeldung", logins: "Anmeldungen", logout: "Abmeldung", logtail: "Live-Log", maintenance: "Wartung",
  manual: "manuell", map: "Karte", master: "Master-Passwort", message: "Nachricht", migrate: "Migration",
  mkdir: "Ordner angelegt", mode: "Modus", module: "Modul", move: "verschieben", newfile: "neue Datei",
  open: "öffnen", opened: "geöffnet", output: "Ausgabe", package: "Paket", packages: "Pakete", pair: "koppeln",
  paired: "gekoppelt", parent: "übergeordnet", password: "Passwort", peers: "Teilnehmer", policy: "Richtlinie",
  portal: "Portal", portscan: "Portscan", prepare: "vorbereiten", preset: "Vorlage", probe: "Prüfung",
  proc: "Prozess", profile: "Profil", public: "öffentlich", purge: "Bereinigung", put: "hochgeladen",
  pve: "Proxmox", reboot: "Neustart", redeem: "einlösen", redirect: "Umleitung", registered: "registriert",
  release: "aufgehoben", remove: "entfernen", removed: "entfernt", rename: "umbenennen", renamed: "umbenannt",
  repo: "Repository", request: "Anfrage", requested: "angefragt", reset: "zurückgesetzt", resolved: "erledigt",
  restart: "Neustart", restore: "wiederherstellen", restored: "wiederhergestellt", retention: "Aufbewahrung",
  revoke: "widerrufen", revoked: "widerrufen", rotate: "erneuern", rotated: "erneuert", route: "Route",
  row: "Zeile", rule: "Regel", rules: "Regeln", run: "ausführen", saved: "gespeichert", scan: "Scan",
  screen: "Bildschirm", secret: "Geheimnis", services: "Dienste", set: "gesetzt", settings: "Einstellungen",
  sftp: "SFTP", shared: "geteilt", shell: "Shell", site: "Seite", smtp: "SMTP", snapshot: "Snapshot",
  source: "Quelle", sql: "SQL", ssh: "SSH", started: "gestartet", status: "Status", stop: "ausgelöst",
  stopped: "gestoppt", storage: "Speicher", switch: "umschalten", switched: "umgeschaltet", table: "Tabelle",
  temp: "temporär", tempuser: "temporärer Benutzer", test: "Test", tested: "getestet", timeout: "Zeitüberschreitung",
  toggle: "umgeschaltet", token: "Token", tokens: "Tokens", trace: "Traceroute", tracker: "Tracker",
  tracking: "Verfolgung", triggered: "ausgelöst", trust: "Vertrauen", tui: "TUI", tunnel: "Tunnel",
  uninstall: "Deinstallation", uninstalled: "deinstalliert", untrust: "Vertrauen entzogen", update: "aktualisieren",
  updated: "geändert", upload: "hochladen", uptime: "Verfügbarkeit", usage: "Nutzung", user: "Benutzer",
  vault: "Tresor", viewed: "angesehen", wake: "aufwecken", watch: "Überwachung", web: "Web", webhook: "Webhook",
  write: "schreiben", wrong: "falsch", zip: "ZIP",
};
const EN = { stop: "triggered", release: "released", exec: "executed", mkdir: "folder created",
  newfile: "new file", proc: "process", pve: "Proxmox", db: "database", kdbx: "KDBX", ssh: "SSH", sftp: "SFTP",
  ftp: "FTP", sql: "SQL", smtp: "SMTP", tui: "TUI", ad: "AD", zip: "ZIP", put: "uploaded" };

export function auditLabel(action) {
  const a = String(action || "");
  const dot = a.indexOf(".");
  if (dot < 0) return a;
  const de = String(getLanguage?.() || "").toLowerCase().startsWith("de");
  const cat = CAT[a.slice(0, dot)];
  const words = a.slice(dot + 1).split(/[._]/).filter(Boolean)
    .map((w) => (de ? (DE[w] || w) : (EN[w] || w)));
  const head = cat ? cat[de ? 1 : 0] : a.slice(0, dot);
  return `${head}: ${words.join(" ")}`;
}
