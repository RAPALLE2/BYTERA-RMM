# BYTERA RMM

BYTERA RMM is a self-developed Remote Monitoring and Management (RMM) platform designed for technology enthusiasts, homelab operators, and individuals who manage their own servers and infrastructure projects.

It combines a web dashboard, a backend, device agents, optional nodes in remote networks, and desktop/Android client apps. The core covers device monitoring and remote control (shell, screen, files, processes, power, updates); everything else is an optional **module** (50 of them) that administrators switch on when needed.

Visit the Website for further information [BYTERA.run](https://bytera.run)

> **Security documentation:** how agents and the backend authenticate and encrypt, how the password manager works, and how remote-screen requests, consent and rights are handled is described in [`SECURITY.md`](SECURITY.md).

![Dashboard with the status of all devices](docs/images/dashboard.png)

| | |
|---|---|
| ![Device page with actions and live metrics](docs/images/client.png)<br>**Device page** – actions and live metrics | ![Start menu with app categories](docs/images/start-menu.png)<br>**Start menu** – all apps by category |
| ![Notebook with a shared document](docs/images/notebook.png)<br>**Notebook** – write together, with images and drawings | ![Previous versions of a file with comparison](docs/images/file-versions.png)<br>**File versions** – compare and roll back |

## Table of contents

1. [Important notice](#important-notice)
2. [Overview and architecture](#overview-and-architecture)
3. [Core features](#core-features)
4. [Agent](#agent)
5. [Nodes](#nodes)
6. [Client apps (Windows, Linux, Android)](#client-apps-windows-linux-android)
7. [Modules](#modules)
8. [Security in short](#security-in-short)
9. [Rights and users](#rights-and-users)
10. [Installation](#installation)
11. [Configuration reference](#configuration-reference)
12. [VPN (WireGuard) - requirements per mode](#vpn-wireguard--requirements-per-mode)
13. [REST API](#rest-api)
14. [Languages and interface styles](#languages-and-interface-styles)
15. [Project layout](#project-layout)
16. [Developing modules](#developing-modules)
17. [Support and feedback](#support--feedback)
18. [Credits and license](#credits-and-license)

## Important Notice

BYTERA RMM is a personal project and is not intended for enterprise, commercial, or regulated environments. It has not been designed, tested, or certified to comply with specific industry standards, security frameworks, legal requirements, or regulatory obligations.

While every effort is made to improve reliability and stability, software bugs, unexpected behavior, security issues, data loss, service interruptions, or other problems may occur.

**Use this software entirely at your own risk.**

By using BYTERA RMM, you acknowledge that:

- The software is provided "as is" without warranties of any kind.
- Functionality may change without notice.
- Errors and unexpected behavior can occur.
- The software may not be suitable for production or business-critical systems.
- The author assumes no responsibility for any damage, downtime, data loss, security incidents, or other consequences resulting from its use.

This project is best suited for learning, experimentation, homelabs, and personal infrastructure environments where users are comfortable managing and accepting the risks associated with self-hosted software.

Please keep in mind that parts of this project were vibe-coded, which means that it was done with artificial intelligence.

## Overview and architecture

```
 Browser / Client app  <--HTTP(S) + Socket.IO-->  Backend (FastAPI + python-socketio, SQLite/MySQL/PostgreSQL)
                                                     |  ^   ^
                      encrypted (BXE1 + pinned TLS)  |  |   |  encrypted, token per node
                                                     v  |   |
                                                   Agent   Node  <-- node modules (Docker, VPN, WOL, ...)
                                                (every device)  (one per remote network, optional)
```

| Part | Path | What it is |
|---|---|---|
| **Backend** | `src/backend` | FastAPI app with Socket.IO. Serves the frontend, the REST API, the agent/node/dashboard sockets, the module loader, the background-job service and the optional TLS listener (port 4443). |
| **Frontend** | `src/frontend` | Single-page dashboard in plain JavaScript (window manager, taskbar, start menu, side bar, widgets). A safe loader (`boot.js` + `app/frontend_guard.py`) shows an error page instead of a blank screen if a script fails. |
| **Agent** | `src/agent/normal` | Runs on every managed device (Windows, Linux, macOS). One file, `main.py`, plus a watchdog (`watchdog.py`). |
| **Node** | `src/node` | Small service in a remote network. It runs *node modules* (Docker, VPN, Wake-on-LAN, network scan, ...). Processing stays in the backend. |
| **Modules** | `src/modules/<id>` | Optional features: `module.json`, `backend/` (FastAPI router), `frontend/` (apps), `node/` (node part). |
| **Mobile agents** | `src/agent/mobile` (Android), `src/agent/ios` | Agents for Android 6+ (monitoring, files, terminal, remote screen and control) and iPhone/iPad (monitoring and location; iOS allows no more). See [`src/agent/mobile/README.md`](src/agent/mobile/README.md). |
| **Client apps** | `src/client` | Desktop app (Windows, Linux, macOS), Android app and iPhone/iPad app. Prebuilt packages in `src/client/release`; the iPhone/iPad app is built with the GitHub action "Build Apple apps". |
| **Docs** | `docs` | REST API documentation, BSI IT-Grundschutz classification, API example client. |

Design rules that apply everywhere:

- **Jobs run in the backend.** Scans, updates, patches, script runs, agent and backend updates are backend jobs (`app/bgjobs.py`), shown live in the dashboard and the job tray, identical for everyone, and not aborted by reloading the page.
- **Offline queue.** Actions for devices that are offline are queued and executed when the device comes back.
- **One storage location.** All files live in `src/backend/storage`. The database, the `.env` and the logs stay in `data/` and `logs/`.
- **Crash isolation.** A crashing module is disabled automatically and a crash report is written to `src/backend/logs/modules/<id>/`; the backend keeps running.
- **Self-healing.** A watcher restarts the backend if the event loop stalls, slow requests and queries are logged, a database emergency brake aborts runaway queries, and a diagnosis page stays reachable after a failed start.
- **Same look everywhere.** All modules use the same buttons, inputs and selects (`frontend/css/ui.css`, `utils.uiModal`).

## Core features

The core runs **without any module**.

**Devices and fleet**

- Dashboard with widgets, fleet charts and per-device metrics (CPU, memory, disks, network, battery, temperatures, history).
- Tenants and locations (hierarchy), default settings and per-device settings, device icons by type (physical, VM, LXC, laptop), consistent battery indicator.
- Devices count as offline only after about two missed heartbeats.
- Maintenance mode per device (no alarms, USB allowed), staggered mass updates of agents.
- Enrollment: one-line installers (`install.sh` / `install.ps1`), download page, ZIP, install via SSH, prebuilt installers; enrollment tokens preselect tenant, location and device name.
- Agent self-update from the backend (with automatic reconnect even after errors) and update of the backend itself from GitHub (Settings -> Source).

**Remote control**

- **Remote screen:** 10-60 fps while something changes (5 fps when still), priority frame after a click or key, clipboard sync, audio, file transfer, multi-monitor, multi-user session choice (Windows), chat with the person at the PC, consent prompt on the device, silent mode and elevated mode (admin windows and UAC prompts) by right. Details in [`SECURITY.md`](SECURITY.md).
- **Terminal / shell:** multiple sessions, shared sessions that several admins can join, detachable sessions, xterm in the browser.
- **Explorer:** browse, upload, download, edit and move files on devices (with automatic elevated retry on "access denied").
- **Task manager:** processes, CPU/memory, kill; **process watchdog** (end runaway processes by rule).
- **Services:** list system services, watch selected ones (alarm on stop or failure).
- **Event log** (Windows Event Viewer / Linux journal), **login history**, **software usage analysis**, **screen messages** to the user, **temporary admin rights** (grant, revoke, approve requests).
- **Power:** shut down, restart, with "going down" tracking so planned reboots do not raise alarms.
- **Notes** per device, **warranty date**, **blackbox snapshots** (state before a crash).

**Administration**

- Users, groups, fine-grained rights (global and per device, allow/deny, "default device" scope), 2FA (TOTP with recovery codes), password policy and brute-force lockout, audit log, session history, GDPR tools (module).
- Source explorer/editor for the project files, migration (export/import of an installation), branding, SQL database management (module), module manager with per-module settings and crash reports.
- Diagnostics page, live backend log, error codes with reports, health check.
- **Log bundle** (Settings -> Source -> Diagnostics): one ZIP with the logs of backend, frontend and agents for a chosen period, the exact error code in its own file (`error-code.txt`) and the exact layout (`system.txt`: Docker or native, RAM / CPU / disk of host, backend and frontend, modules, database, agents). Secrets are scrubbed.

**Dashboard experience**

- Window manager with taskbar, start menu with app categories, quick search (Ctrl+K), side bar, context menus, job tray, notification center, drag and drop widgets.
- Mobile layout with four buttons: taskbar, side bar, header bar, menu.
- Addresses by name: `/agent/<name>/...`, optional tenant in front. Internal `bytera://` links (module `url-scheme`).

## Agent

The agent is a single Python program (`src/agent/normal/main.py`) with a watchdog. It is installed as a service/autostart task by the enrollment scripts.

- Connects **outbound only** (Socket.IO) to the backend; no open port on the device.
- Encrypted end to end (see [`SECURITY.md`](SECURITY.md)), pinned TLS port when available.
- Registers with its device ID and hostname; the enrollment token assigns tenant and location.
- Sends heartbeats and metrics; admission control lets many agents reconnect after a restart without overloading the backend.
- Capabilities: shell, screen (helper process in the user session on Windows), file system, process list, services, event log, logins, software inventory, patch scan/apply (apt/dnf/zypper/pacman/winget/Windows Update), power, registry (Windows), Windows Update control, temporary users, port forwarding, WireGuard tunnel, Wake-on-LAN helper, USB events and blocking, location, backups (restic), software rollout, scripts, digital USB stick sync, node installation.
- Language of device dialogs follows the server language (English fallback).
- Logs go to `src/backend/logs/agents` on the backend (agent and helper logs).

## Nodes

A node is a second, independent service (own token, own connection) installed on a device through the agent. It makes remote networks manageable without opening ports.

- Node modules provided by modules with a `node/` folder: Docker, VPN, Wake-on-LAN, network tools, topology, Cloudflare tunnel, BMC (iLO/iDRAC), tenants, agent gateway, Active Directory.
- All node modules are **off by default** on a node; enable them per node. Needed downloads are fetched only when a module is enabled.
- Processing stays in the backend; the node only executes operations (`OPS`) and relays traffic.
- Agent gateway: agents in internal networks connect to the node, which hands their connection to the backend.

## Client apps (Windows, Linux, Android)

Version 1.9.1, source in `src/client`, packages in `src/client/release`, offered by the **Client app** module (Profile -> *Client app & devices*).

| | Windows 10/11 | Linux | Android 6+ |
|---|---|---|---|
| Packages | `.exe`, `.msi`, `.zip` | `.deb`, `.rpm`, `.pkg.tar.xz`, `.tar.gz`, `.tgz`, `.tar` | `.apk` |
| Dashboard as app window | Edge app mode | Chromium/Chrome/Edge/Brave app mode, else Firefox | built-in WebView |
| Saved login (device token) | Credential Manager | keyring, else file (0600) | private app storage |
| Relay as a drive | network drive (WebDAV) | file manager (`gio mount`) | not possible (use the Explorer) |
| Remote shell window | yes | yes | in the app window |
| Remote screen | mstsc / VNC viewer | FreeRDP/Remmina / vncviewer | Remote Desktop / bVNC |
| WireGuard tunnel | automatic | automatic | QR/file into the WireGuard app |
| Download / upload, tunnel | - | - | yes |

- 2FA and AD/SSO sign-in work in the apps; **My devices** in the profile signs a device out immediately (REST and live connection).
- Automatic update after sign-in (per installation type), opt-out by checkbox.
- Uses the same end-to-end channel as agents; `bytera://` links open from the operating system.
- Packages are rebuilt at the push of a button (module `client`, build image in Docker mode) or by the GitHub workflow `build-client.yml` (tag `client-v*`).
- Details: [`src/client/README.md`](src/client/README.md).

## Modules

All modules are **disabled by default**. Administrators switch them on in the **Modules** app; every module has its own settings menu and crash reports. Python packages a module needs are listed in its `module.json` (`pip`) and installed when it is enabled. Modules marked with *node* also run on nodes.

**Remote access and clients**

| Module | Contains |
|---|---|
| `client` | Client app (Windows, Linux, Android): packages, build, "My devices" |
| `guacamole` | RDP/SSH/VNC in the browser through Apache Guacamole (guacd container, Docker) |
| `headless-screen` | Virtual display driver so servers without monitor have a screen; multi-user choice |
| `relay` | Explorer relay: client files as FTP/SFTP/WebDAV and network drive |
| `console` | RMM command line over SSH, in the dashboard and in the client app, `api` command, `tui` full-screen dashboard |
| `browser` | Firefox-like browser inside the dashboard (Scramjet + Wisp), through an agent into its network, certificate warning page, TLS end to end |
| `bmc` | iLO/iDRAC over Redfish: power, sensors, inventory, logs, virtual media, console (*node*) |
| `temp-usb` | "Digital USB stick": folder sync or virtual stick into a device |
| `winadmin` | Windows registry editor and Windows Update control |
| `wol` | Wake-on-LAN from backend or node (*node*) |

**Security and identity**

| Module | Contains |
|---|---|
| `passwords` | Zero-knowledge password manager (AES-256-GCM, shared vaults, KeePass import/export) |
| `sso` | LDAP/Active Directory sign-in with group import |
| `addir` | Active Directory management: users, groups, OUs, DNS, GPOs, CSV import (*node*) |
| `usbguard` | USB control: report, block, approve, trusted devices, signed key files |
| `canary` | IP tracker links and canary tokens (web, e-mail, Word/PDF/Excel, QR, DNS) |
| `privacy` | GDPR access, erasure and retention (retention is enforced only while active) |
| `recordings` | Recording and playback of screen and terminal sessions |
| `geotrack` | Location tracker with widget and history |

**Operations and infrastructure**

| Module | Contains |
|---|---|
| `proxmox` | Proxmox VE dashboard through an agent: guests, storage, ISOs, create/clone/migrate, snapshots, backups, console, API explorer |
| `docker` | Containers and stacks on the server or nodes, catalog, Docker Hub, per-stack rights (*node*) |
| `backup` | Backups and snapshots (restic, Proxmox style): NAS (SMB/SFTP/FTP), backend, Proxmox Backup Server |
| `patching` | Patch scans and installs, history, scheduling |
| `software` | Software rollout from packages (MSI/EXE/DEB/RPM), offline queue |
| `scripts` | Script library, bulk actions, automation, client provisioning presets (debloat, efficiency, standard apps) |
| `inventory` | Inventory of devices with owner, warranty, offices/departments, warehouse shelves, history |
| `sql` | Local SQLite, external MySQL/MariaDB/PostgreSQL, MariaDB container, backups (Docker only for the container) |
| `notify` | Notification rules by e-mail, webhook, dashboard toast |
| `deployment` | Deployment web page `/deployment` with file management |
| `webserver` | Multiple websites and reverse proxies from the RMM with per-site rights |
| `cloudflare` | Cloudflare tunnels created through the API (*node*, Docker) |

**Network**

| Module | Contains |
|---|---|
| `network` | Network scan, port scan, traceroute, speed test, port forwarding (*node*) |
| `topology` | Editable network map in the style of Upload Labs (*node*) |
| `vpn` | WireGuard for users, agents, nodes and backend (*node*) |
| `agent-gateway` | Agents behind a node connect through it (*node*) |
| `tenants` | Switch between several RMM backends from one dashboard (*node*) |
| `tenant-link` | Counterpart on a tenant backend, pairing with confirmation |

**Collaboration and tools**

| Module | Contains |
|---|---|
| `collab` | Calendar with org chart, to-dos, notebook (text and documents with tables, images and drawings; shared notes can be edited by several people at once), calculator, clock (each switchable) |
| `tickets` | Ticket system with optional public portal `/web/tickets` |
| `spaces` | Personal, team and public storage with sharing, previous versions of every file (deltas, comparison, rollback), restoring deleted files, Git repositories |
| `calls` | Audio/video calls and screen sharing (WebRTC, DTLS-SRTP) |
| `workbay` | Always-on-top mini window with scratch note, clipboard and window tray |
| `links` | URL shortener and QR code generator |
| `toolbox` | Collection of admin websites (ISO grabber, rescue media, drivers) |
| `url-scheme` | `bytera://` address scheme |

**System, extras and fun**

| Module | Contains |
|---|---|
| `api` | REST API `/api/v1`, API keys, webhooks, call log |
| `styles` | Interfaces *Classic* and *Classic Hard* (Proxmox-like); custom styles as folders |
| `ai` | AI chat with provider connections; images, videos (as frames), PDF, Office files, archives and text files can be attached |
| `audioplayer` | Audio player, media library, Spotify |
| `gamehub` | Mini games, tower defense, high scores |
| `example` | Reference module with a full guide (`src/modules/example/backend/GUIDE.md`) |

Docker-only features (database container, guacd, building client packages) are not offered when the backend runs natively.

## Security in short

The full description is in [`SECURITY.md`](SECURITY.md). Summary:

- **Agents, nodes and client apps** talk to the backend through an end-to-end layer ("BXE1": ephemeral P-256 ECDH, HKDF-SHA256, AES-256-GCM, replay protection) independent of the transport, plus an optional own TLS port (4443) with a pinned self-signed certificate.
- **The agent token** is sent only inside the encrypted channel; the server key is built into the installer or learned once and then pinned.
- **Remote screen** needs the right on the device and, by default, the consent of the person at the PC; consent can be skipped only by one-off silent mode with a dedicated right. The person can restrict input, clipboard and files at any time and end the session. Every session is audited and optionally recorded.
- **Password manager** is zero-knowledge: encryption and keys live only in the browser.
- **Logins** use bcrypt, JWT sessions, TOTP 2FA, a server-side password policy and lockout per user and per IP.
- The classification against BSI IT-Grundschutz is in [`docs/BSI-IT-Grundschutz.md`](docs/BSI-IT-Grundschutz.md).

## Rights and users

- Rights are **tri-state** (allow / deny / not set) and granted to users and groups, **global** or **per device**. A pseudo device `*` ("default device") applies to every device. *Deny always beats allow; the default is deny.*
- Rights imply weaker ones (for example `c_screen` covers `c_screen_view`).
- Examples of per-device rights: `c_screen`, `c_screen_silent`, `c_screen_elevated`, `c_terminal`, `c_explorer_edit`, `c_taskmanager_kill`, `c_power`, `c_registry`, `c_patch_apply`, `c_vpn`, `c_relay`, `manage_agent`, `manage_nodes`, `pve_*` (Proxmox).
- Examples of global rights: `admin`, `add_client`, `manage_modules`, `manage_settings`, `use_passwords`, `use_api`, `use_vpn`, `screen_silent`, `use_console`, `manage_docker`.
- Administrators (role `admin` or the global right `admin`) can do everything; the right list is shown and edited in the **Permissions** app.
- Users can sign in locally or, with the `sso` module, through AD. API accounts have no password, only an API key.

## Installation

To install BYTERA RMM on your own server, download the latest release as a ZIP archive and extract it to a directory of your choice, and run the main.py file in src/backend.

### Requirements

- Python 3.11 or newer
- Administrative/root privileges
- Internet connection for initial dependency installation

### Guided installation (recommended)

**Windows:** `BYTERA-RMM-Server-Setup.exe` (from the release, or build it yourself with
`makensis src/installer/server-setup.nsi`) asks for folder, port, address and password in a
window, installs Python if it is missing and starts the server with Windows. Running it again
updates an existing installation. Without the setup program, in an admin PowerShell:

```
irm https://raw.githubusercontent.com/RAPALLE2/BYTERA-RMM/main/install.ps1 | iex
```

**Linux** (installs to `/opt/bytera-rmm`, choose another folder with `--dir`):

```
curl -fsSL https://raw.githubusercontent.com/RAPALLE2/BYTERA-RMM/main/install.sh | sudo bash
```

Later: `install.sh --update` / `install.ps1 -Update` fetches the newest version (database is
backed up first, all data stays), `--uninstall` / `-Uninstall` removes the service or
containers and keeps the folder with your data.

Or extract the release and run the installer in the project folder - it asks
whether to use Docker or a native installation, the port and the address, and
creates a **random admin password** (or uses your own):

```
sudo bash install.sh                                   # Linux
powershell -ExecutionPolicy Bypass -File .\install.ps1  # Windows (admin PowerShell)
```

Options: `--docker` / `--native`, `--port 4000`, `--host <ip/domain>`,
`--admin-password '...'`, `--yes` (Windows: `-Mode`, `-Port`, `-HostAddr`,
`-AdminPassword`, `-Yes`). At the end the address, user name and first password
are shown.

### Installation Steps (manual)

1. Download and extract the latest release.
2. Open a terminal with admin/root privileges in the src/backend sub-directory.
3. Start the application using: python main.py
4. On first startup, BYTERA RMM automatically creates all required files, initializes the database, and installs any missing Python dependencies.
5. Open a browser tab with http://YOUR-SERVERS-IP:4000; the first account is user `admin` with a **random password** that is printed in the log and stored in `src/backend/data/initial-admin-password.txt` (or the value of `RMM_ADMIN_PASSWORD` if set at the first start).
6. **Change the admin password first**, AGENT_TOKEN and JWT_SECRET no longer need to be set by hand on a new installation: if they are missing or still the example value on the very first start (no database yet), the backend creates random values and stores them in `src/backend/data/.env`. Existing installations are left unchanged - set your own values there by hand (JWT_SECRET only before modules have stored secrets, they are encrypted with it). Every agent additionally gets its own key after its first registration that changes regularly (`.agent-key` next to the agent) - the shared AGENT_TOKEN is only needed for the very first contact.

### Installation with Docker

A `Dockerfile` and a complete `docker-compose.yml` are included.

```
cp .env.example .env        # optional: change port / timezone
docker compose up -d --build
```

Then open `http://YOUR-SERVERS-IP:4000` - user `admin`, the random first password is in `docker compose logs rmm` and in `src/backend/data/initial-admin-password.txt` (or set `RMM_ADMIN_PASSWORD` in `.env` before the first start).

The project folder `src/` (backend, frontend, agent, node) is mounted into the
container as bind mounts. This keeps the database, recordings and your `.env`
outside the image and keeps the built-in source editor and the self-update
feature working.

An optional `guacd` service is included for browser-based RDP/VNC/SSH sessions
(module "Guacamole"). It is **off by default** (compose profile `guacamole`).
Start it with `docker compose --profile guacamole up -d`, or permanently with
`COMPOSE_PROFILES=guacamole` in the `.env` next to `docker-compose.yml` - or switch
guacd on in the dashboard under Settings → General → Container services.

Ports: `4000` (dashboard, agents, API), `4443` (TLS with pinned certificate, `RMM_TLS_PORT`, `0` = off), `51820/udp` and `51821` (VPN, optional), `4822` (guacd, internal).

#### What cannot be changed at runtime in a container

Inside a container some settings are fixed the moment the container starts:

- **PORT** and **HOST** - the port mapping is defined in `docker-compose.yml`.
  Changing `PORT` in `src/backend/data/.env` will lock you out, because the container
  keeps forwarding the old port. To change the port, edit `RMM_PORT` in `.env`
  and run `docker compose up -d` again.
- **Volumes / data paths** - anything not stored in a mounted folder is lost
  when the image is rebuilt.

The web interface shows this as well: **Settings -> Source** displays whether
the backend is *installed as a Docker container* or *installed as a program*,
which address it is bound to, and which settings are locked.

Recommended setup: Docker, for example in a privileged LXC (nesting and keyctl enabled, `docker.sock` mounted) on Proxmox. Running natively on Linux or Windows works too, but features that need a Docker image are then not offered.

### Adding devices

1. *Add client* in the dashboard (right `add_client`); optionally preselect tenant, location, name and server address.
2. Run the one-liner on the device (`curl ... | sh` or `irm ... | iex`), download the ZIP, use a prebuilt installer, or install over SSH from the dashboard.
3. The agent connects, appears in the chosen tenant, and pins the server key.

## Configuration reference

Native operation reads `src/backend/data/.env`; Docker reads `.env` next to `docker-compose.yml` (see `.env.example`, which documents every value).

| Variable | Meaning |
|---|---|
| `PORT`, `HOST` | Listen port and address (Docker: `RMM_PORT`) |
| `AGENT_TOKEN` | Shared secret all agents present when connecting |
| `JWT_SECRET` | Signs login tokens; also the base for derived keys (API keys, stored secrets) |
| `CORS_ORIGIN` | Allowed browser origin (default `*`) |
| `RMM_TLS_PORT` | Own TLS port (default `4443`, `0` = off) |
| `VPN_PORT`, `VPN_RELAY_PORT` | WireGuard UDP port and relay port |
| `AGENT_ADMISSION_SLOTS/_WAIT_S/_QUEUE/_HOLD_S`, `AGENT_HEARTBEAT_SLOTS` | Admission gate for reconnecting agents |
| `AGENT_UPDATE_BATCH`, `AGENT_UPDATE_PAUSE_S` | Staggered agent mass update |
| `RMM_LOOP_KILL_S`, `AGENT_LOOP_KILL_S` | Self-restart when the event loop stalls |
| `RMM_SLOW_REQUEST_S`, `RMM_SLOW_QUERY_S`, `RMM_QUERY_DEADLINE_S`, `RMM_DB_LOCK_TIMEOUT_S` | Slow-call logging and database emergency brake |
| `RMM_DIAG_SECONDS`, `RMM_MAX_QUICK_RESTARTS`, `RMM_BEAT_INTERVAL_S`, `RMM_LOG_DIR` | Diagnosis and logging |
| `RMM_CPUS`, `RMM_MEMORY`, `RMM_MEMORY_MIN`, `RMM_SHM`, `GUACD_CPUS`, `GUACD_MEMORY` | Docker resource limits |
| `TZ`, `COMPOSE_PROJECT_NAME` | Time zone, project name |

Security-relevant settings in the dashboard: password policy (length, character classes), lockout (attempts, window, duration), **Require encryption** (blocks unencrypted agents), allowed host names (host lock), recording and retention.

### VPN (WireGuard) – requirements per mode

The VPN prefers **wireguard-go**, the reference implementation by the
WireGuard developers. It runs entirely in userspace and needs **no kernel
module** – important on NAS systems, since WireGuard only landed in the Linux
kernel with 5.6. If a prerequisite is missing, the backend automatically falls
back to its built-in implementation and says so in the log and in the VPN app.
Nothing aborts.

**Docker (recommended)** – everything is prepared:

```bash
sudo modprobe tun          # once, if /dev/net/tun is missing
echo tun | sudo tee -a /etc/modules   # so it survives a reboot
docker compose up -d --build
```

The image ships `wireguard-go` and `wireguard-tools`; `NET_ADMIN` and
`/dev/net/tun` are already set in `docker-compose.yml`.
On **Synology/QNAP** the module is present but often not loaded after a reboot
– in that case add `modprobe tun` to the task scheduler
(trigger: boot-up, user: root).

**Linux without Docker:**

```bash
sudo apt install wireguard-go wireguard-tools iproute2
sudo modprobe tun
```

The backend needs `CAP_NET_ADMIN`. As a service this is enough:

```ini
[Service]
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW
```

**Windows:** automatic setup is not implemented there yet. The backend runs
normally, and the VPN then uses the built-in implementation. If you need
WireGuard on Windows in production, set up the issued `.conf` with the official
client as a service:

```
wireguard.exe /installtunnelservice C:\path\to\file.conf
```

**Without any of this**, **port forwarding** still works (the "Port" button on
the client). It makes a service on the device reachable via the server, runs
over the existing agent connection and needs neither drivers nor open ports at
the customer – for VNC, RDP, SSH and web interfaces this is usually the simpler
way.

## REST API

With the `api` module enabled, everything the dashboard can do is available under `/api/v1`: users, rights, clients, modules, apps, settings, nodes and more. Access needs the right `use_api` and, per call, the same right as in the dashboard. API accounts authenticate with a one-time-shown API key (only its hash is stored, optional rotation), in the modes *without user*, *with user* or *with user (secure)*. Incoming webhooks (`POST /api/v1/hook/<id>`) run one fixed action.

See [`docs/REST-API.md`](docs/REST-API.md) and the example client [`docs/examples/rmm_api_client.py`](docs/examples/rmm_api_client.py). The `console` module offers the same functions on the command line (`api`, like `pvesh`).

## Languages and interface styles

- The code, messages and exports are English. German is a translation: `lang/de_DE.json` plus phrase dictionaries (`lang/phrases/<locale>.json`, core in `src/backend/lang/phrases/`, per module in `modules/<id>/frontend/lang/phrases/`). `autotrans.js` translates the interface at runtime; the profile language decides. New English UI texts need an entry in the matching `phrases/de_DE.json`.
- Interfaces: **Futuristic** (default, core), **Classic** and **Classic Hard** (module `styles`, like Proxmox: tree and categories, no widgets). Each user picks a style in the profile. Emojis can be switched to SVG icons.

## Project layout

```
.
├── README.md, SECURITY.md, Credits.md, LICENSE
├── Dockerfile, docker-compose.yml, docker-entrypoint.sh, .env.example
├── .github/workflows/build-client.yml
├── docs/                      REST-API.md, BSI-IT-Grundschutz.md, examples/
└── src/
    ├── backend/               main.py, app/ (core logic), router/ (core routes), api/ (REST API), data/
    ├── frontend/              index.html, css/, js/ (app/, feature/, vendor/), browserhost/
    ├── agent/                 normal/ (Windows, Linux, macOS: main.py, watchdog.py), mobile/ (Android), ios/, version.txt
    ├── node/                  main.py, requirements.txt
    ├── modules/<id>/          module.json, backend/, frontend/, node/
    ├── client/                desktop/, android/, ios/, release/, build_installers.py, tests/
    └── debug/                 fix.sh, fix.bat (recovery helpers)
```

Important backend files: `app/main.py` (app, middleware), `app/sockets.py` (agent, node and dashboard sockets), `app/db.py` (database, rights), `app/auth.py`, `app/security.py`, `app/security_policy.py`, `app/modules.py` (module loader), `app/bgjobs.py` (job service), `app/node_manager.py`, `app/build_installers.py`.

## Developing modules

A module is a folder in `src/modules/<id>/` with a `module.json` (id, name, version, category, `requires`, `pip`, `routers`, `hooks`, `apps`, `settings`, optional `node`). The backend part is a FastAPI router, the frontend part registers apps that export `export(body, win)`, and node parts provide `node_module.py` with operations.

- Start with the `example` module and `src/modules/example/backend/GUIDE.md`.
- New rights: add them in `db.py` (`GLOBAL_PERM_KEYS` or per-device keys, `_PERM_IMPLIES`), `admin_routes.py` (`PERM_LABELS`) and the language files.
- Long tasks use `bgjobs.run`; module data belongs in `data/modules/<id>/`, files in `src/backend/storage`.
- Custom interface styles: see `src/modules/styles/README.md`.

## Support & Feedback

Feel free to join the BYTERA Discord community:

https://dc.rapalle.net

You can open a ticket in the **Tickets** section to get in touch directly with the developer and discuss issues, suggestions, feature requests, or general questions about BYTERA RMM.

## Credits and license

Made by Rapalle. Released under the MIT License ([`LICENSE`](LICENSE)); see [`Credits.md`](Credits.md). Bundled third-party components (Scramjet, bare-mux, epoxy-transport, xterm, Guacamole client, Socket.IO) keep their own licenses.
