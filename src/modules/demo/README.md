# Module `demo` - a demo that stays testable for everyone and cannot be broken

Built for **one container (LXC) that runs backend and agent together** and is
shown to the public. Visitors can click through the whole dashboard, open the
remote screen and the terminal - but nothing they do can execute a command,
change a file, add a user or take the demo down, so it looks the same for the
next visitor.

## What visitors can and cannot do

| Area | In the demo |
|---|---|
| Dashboard, devices, metrics, widgets, modules (reading) | works |
| **Terminal** of an agent | opens, shows a notice, **no shell is started, typed keys are dropped** |
| **Command execution** (REST `exec`) | blocked |
| **File explorer** of an agent | shows **only one folder** (`files_root`), read-only; everything else is refused |
| File changes / upload / delete | blocked |
| **Ending processes**, power, uninstall, update, delete agent | blocked |
| **Remote screen** | starts **instantly** (no prompt), **view only** (no mouse/keyboard) |
| Users, groups, rights, passwords, 2FA, settings, modules, nodes | blocked |
| Source editor, database, migration, diagnostics/logs, enrollment tokens | blocked / hidden |
| Language, theme, accent, design, window layout | works |

Blocked actions answer with "Demo mode: this action is disabled ...".

**Default deny:** every REST request that changes something is blocked, also
those of modules that do not exist yet. Only a short list of harmless ones
(login, layout, profile look, the browser's error reports, ...) passes.

## Why the explorer is confined to one folder

Backend and agent share the container, so the agent's file explorer (it runs as
root) could read the backend's `data/.env` (JWT secret, agent token), the
database and the TLS keys - and with them take over the whole demo. Therefore
the explorer only shows the folder set in `files_root`. Without that setting it
shows nothing.

## Set up the demo LXC (10 minutes)

1. Install backend and agent in the same LXC (the agent is enrolled as usual).
2. Create the demo folder with a few sample files, **without symbolic links**:
   `mkdir /srv/demo && echo "Hello from the BYTERA demo" > /srv/demo/readme.txt`
3. Create a user for visitors, e.g. `user`:
   * **do not** tick "one-time password" (a forced password change would lock
     the visitor out, because changing passwords is blocked),
   * give it device access, `c_screen` (or `c_screen_view`), `c_terminal`,
     `c_explorer_view`, `c_taskmanager_view` ... but **not** `admin`.
   * If you want a simple password like `1234`, lower the password policy first
     (`pw_min_length`, `pw_require_classes` in the settings) - only on this demo.
4. Keep your own account (`admin`, strong password) as the owner. Never give it away.
5. Leave these modules **off**: `console`, `relay`, `guacamole`, `docker`,
   `proxmox`, `vpn`, `bmc`, `sso`, `addir`, `passwords`, `backup`, `webserver`,
   `cloudflare`, `api`, `scripts`, `winadmin`. Several of them open their own
   ports or reach the host outside the web API where this module cannot guard.
6. Enable the module `demo`, set `files_root` to `/srv/demo`. Done.
7. Recommended: give the LXC memory/CPU limits and take a Proxmox snapshot you
   can roll back to (e.g. nightly) - the guard fences the application, the snapshot
   covers the rest.

Publish the credentials on your page.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `owner_users` | `admin` | Accounts that are not restricted on REST (comma separated) |
| `banner` | demo text | Pill at the top of the dashboard, empty = none |
| `instant_screen` | on | Accept remote screen requests without a prompt |
| `terminal_message` | English notice | Text shown in the read-only terminal |
| `files_root` | empty | The one folder the explorer may show (read-only) |
| `allow_screen_control` | off | Mouse and keyboard in the remote screen |
| `allow_terminal` | **off** | A real terminal and command execution (expert) |
| `allow_files` | **off** | File changes via explorer and file transfer (expert) |
| `allow_processes` | **off** | Ending processes (expert) |
| `extra_allow` | empty | More allowed changing requests, one per line: `POST ^/api/network/scan$` |

The three `allow_*` switches are only for a **throw-away device that does not
host the backend**. With a shared backend/agent container keep them off.

## How it works (no core file is changed)

* `guard.py` puts one ASGI middleware in front of the REST API when the module
  starts and removes it when it stops. The encrypted `/api/e2e` envelope is
  covered too (the request inside runs through the guard again).
* `patches.py` wraps `sockets.send_to_agent` (so `screen-start` goes out with
  `require_consent = false`) and several dashboard socket events: the terminal
  becomes a read-only window (no shell is started), mouse/keyboard input is
  dropped, and registry writes, Windows update switch, virtual display
  install/remove, RDP start, file upload and the live backend log are blocked.
  Both are undone on shutdown.

## Limits - please read

* It is a **fence, not a vault.** Reading is allowed except for the pages above.
  Give the demo user only the rights it needs and keep sensitive modules off.
* Socket events carry the user name in the message and are therefore blocked
  for **everybody**, owners included. Use the REST UI for owner work.
* The explorer sandbox compares normalised paths. It assumes `files_root`
  contains no symbolic links (visitors cannot create any, writes are blocked).
* Read-only still means *readable*: process lists, services and event logs of
  the device are visible. Keep nothing secret in them.
* Visitors share one account: layout and language changes of one visitor are
  seen by the next one.
* **Locked out?** Edit `data/modules.json` and set the module `demo` to
  disabled, then restart the backend.
