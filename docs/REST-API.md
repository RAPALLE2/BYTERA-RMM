# REST API – documentation

The REST API controls **everything the web dashboard can do**: users, rights, groups,
clients/agents, modules, apps, settings, nodes, spaces, tickets … The API is a **module**
(*modules app → “REST API” → enable*). If it is off, `/api/v1` does not exist.

- Base address: `https://<your-server>/api/v1`
- Format: JSON (UTF-8)
- Python example: [`examples/rmm_api_client.py`](examples/rmm_api_client.py) – standard library only

---

## 1. Setting up access

### Create an API account (recommended)
*Settings → Users → Create user → template “API user”*

- API accounts have **no password** and **no first login**.
- Instead the server generates an **API key** and shows it **exactly once**:
  `rmmak_eyJhbGciOiJIUzI1NiIs…` (random value, signed as a JWT; only its hash is stored).
- API accounts can **not sign in to the dashboard** – only to the API.
- New key / block: *modules app → REST API → Settings → “API accounts”*.
  A new key makes the old one **and all logins** of the account invalid at once.

### Key rotation
Like for the code, a lifetime can be set for API keys:
*Settings → “Rotate API keys automatically after”* (never · 1 h · 8 h · 24 h · 7 days · 35 days · 1 year).

- If a key is older than the interval, the **next login** additionally returns a **new key**:
  ```json
  {"token": "…", "api_key_rotated": true, "new_api_key": "rmmak_…", "old_api_key_valid_until": 1767229200}
  ```
- The previous key then stays valid for the **transition time** (*“After a rotation the old key stays valid for … minutes”*,
  default 60) – enough time to store the new one. After that it is rejected.
- If a script still signs in with the old key during the transition time, the answer contains
  `"api_key_replaced": true` as a warning.
- **“Rotate all keys”** (*tab “API accounts”*): every account gets a new key on its next login.
- Invalidate at once (without transition): “New key” or “Block” on the account.

**Important for scripts:** always evaluate and store `new_api_key` from the login answer. The Python example does that
automatically (`on_key_rotated` or `RMM_API_KEY_FILE`).

Alternatively a **normal account** can use the API if it has the right **“Use REST API”**;
it then signs in with a password (and a 2FA code if enabled).

### Rights
Every call needs
1. the right **“Use REST API”** (`use_api`) – included automatically with the template “API user”, and
2. **the same right as in the dashboard** for the action, e.g.

| Action | Required right |
|---|---|
| See clients | See clients (`access_clients`) |
| Delete a client | Delete client (`c_delete`) |
| Run a command on a client | Terminal (`c_terminal`) |
| Create users | Create users (`create_users`) |
| Switch modules | Manage modules (`manage_modules`) |

If a right is missing, the API answers exactly like the dashboard (mostly `403`, for invisible clients `404`).
Admins may do everything. Grant rights as usual under *Rights & groups*.

---

## 2. Modes

Set under *modules app → REST API → Settings → Mode*.

| Mode | Login | Send with every request |
|---|---|---|
| **With user (secure)** – default | `POST /auth/login` → long code | `Authorization: Bearer <code>` (or `X-API-Token: <code>`) |
| **With user** | `POST /auth/login` → session | cookie `rmm_api_session` or `X-API-Session: <session>` |
| **Without user** | none – everything runs as the configured API user | nothing |

- **Validity of the secure code:** 1 h · 8 h · 24 h · 7 days · 35 days · 1 year · unlimited.
  The code is a random value, signed as a JWT and additionally encrypted; the server compares it with the stored hash on
  every request.
- **Session (“with user”):** expires after the configured time **without a call**.
- Only use **“without user”** together with an **IP allow list** (setting “Allowed IP addresses”).
- **Invalidate all codes/sessions at once:** *Settings → “Logins” → “Expire all now”*.
- Every call lands in the **call log** (*Settings → “Log”*).

---

## 3. Signing in

```http
GET  /api/v1/status                 → {"mode": "secure", ...}   (without login)
POST /api/v1/auth/login
Content-Type: application/json

{"username": "apibot", "api_key": "rmmak_…", "label": "backup script"}
```

Normal account instead of an API account: `{"username": "john", "password": "…", "code": "123456", "realm": "local"}`
(`code` only with 2FA enabled, `realm` for directory/AD sign-in).

Answer (secure):
```json
{"mode": "secure", "token": "gAAAAABm…", "token_type": "Bearer", "expires_at": 1767225600, "lifetime": "8h",
 "user": {"id": "…", "username": "apibot", "role": "api"}}
```
When a key rotation is due, additionally `new_api_key`, `api_key_rotated`, `old_api_key_valid_until` (see 1.).

Further calls:
```http
GET /api/v1/clients
Authorization: Bearer gAAAAABm…
```

Sign out: `POST /api/v1/auth/logout`. Own rights: `GET /api/v1/auth/me`.

### Errors
| Status | Meaning |
|---|---|
| 400 | invalid input |
| 401 | not signed in / code expired or revoked → sign in again |
| 403 | right missing (or IP not allowed) |
| 404 | not found or not visible |
| 409 | requirement missing (e.g. module off) |
| 503 | mode “without user” without a configured API user |

The error text is always in `{"detail": "…"}`.

---

## 4. Endpoints

Complete, current catalog: **`GET /api/v1/routes`** (shortcuts + all dashboard routes).

### Shortcuts
| Method | Path | Purpose |
|---|---|---|
| GET, POST | `/users` | list / create users (`role: "api"` = API account, the answer contains `api_key`) |
| DELETE | `/users/{id}` | delete a user |
| GET, PUT | `/users/{id}/groups` | groups of a user |
| GET, POST · PUT, DELETE | `/groups` · `/groups/{id}` | groups |
| GET | `/permissions` | rights catalog |
| GET, PUT | `/permissions/{user\|group}/{id}` | read / set rights (grants) |
| GET | `/clients` | clients (agents) |
| GET, PUT, DELETE | `/clients/{id}` | read / change / delete a client |
| POST | `/clients/{id}/exec` | run a command `{"command": "...", "shell": "auto\|cmd\|powershell", "elevated": false}` |
| GET · POST | `/clients/{id}/processes` · `/processes/kill` | processes |
| GET | `/clients/{id}/files?path=` · `/metrics` · `/notes` | files, metrics, notes |
| POST | `/clients/bulk-exec` | command on several clients |
| POST | `/agents/{id}/update` · `/agents/{id}/uninstall` · `/agents/update-all` | agents |
| GET | `/hierarchy` | tenants / locations / folders |
| GET · POST | `/modules` · `/modules/{id}/enable` · `/disable` | modules |
| GET, PUT · PUT | `/modules/{id}/settings` · `/features` | module settings / sub-features |
| GET | `/apps` | apps of the active modules |
| GET, PUT | `/settings` | general settings |
| GET · POST | `/nodes` · `/nodes/{client}/enable\|disable\|update` | nodes |
| POST, DELETE | `/nodes/{client}/modules/{module}` | node modules |
| GET | `/audit` | audit log |
| GET · POST | `/system/update` · `/system/restart` | server update / restart |

### Bridge – every dashboard function
Every dashboard route `/api/<path>` is reachable as **`/api/v1/call/<path>`** – with the same rights:

```
/api/spaces/fs/list?path=My%20space    →   /api/v1/call/spaces/fs/list?path=My%20space
/api/tickets                            →   /api/v1/call/tickets
/api/admin/groups                       →   /api/v1/call/admin/groups
```

Only live functions that run over the live connection in the dashboard cannot be controlled via REST
(terminal session, live screen). Single commands go via `/clients/{id}/exec`.

---

## 5. Examples

### curl (secure)
```bash
API=https://rmm.company.com/api/v1
TOKEN=$(curl -s -X POST $API/auth/login -H "Content-Type: application/json" \
        -d '{"username":"apibot","api_key":"rmmak_…","label":"Shell"}' | jq -r .token)

curl -s -H "Authorization: Bearer $TOKEN" $API/clients | jq '.[] | {hostname, online}'
curl -s -H "Authorization: Bearer $TOKEN" -X POST $API/modules/spaces/enable
curl -s -H "Authorization: Bearer $TOKEN" -X POST $API/auth/logout
```

### PowerShell
```powershell
$api = "https://rmm.company.com/api/v1"
$login = Invoke-RestMethod -Method Post -Uri "$api/auth/login" -ContentType "application/json" `
         -Body (@{ username = "apibot"; api_key = "rmmak_…" } | ConvertTo-Json)
$h = @{ Authorization = "Bearer $($login.token)" }
Invoke-RestMethod -Uri "$api/clients" -Headers $h | Select-Object hostname, online
```

### Python
[`examples/rmm_api_client.py`](examples/rmm_api_client.py) detects the mode itself, signs in
and signs in again automatically when the code has expired.

```python
from pathlib import Path
from rmm_api_client import RmmApi, RmmApiError

KEY_FILE = Path("/etc/rmm/apibot.key")              # the key is in a file (chmod 600)

def save_key(new_key: str) -> None:                 # called on a key rotation
    KEY_FILE.write_text(new_key + "\n")

with RmmApi("https://rmm.company.com", "apibot", api_key=KEY_FILE.read_text().strip(),
            label="inventory", on_key_rotated=save_key) as rmm:
    # 1) all clients with status
    for c in rmm.clients():
        print(c["hostname"], "online" if c.get("online") else "offline")

    # 2) offline clients
    print("offline:", [c["hostname"] for c in rmm.offline_clients()])

    # 3) command on all Windows clients that are online (right "Terminal")
    for c in rmm.clients():
        if c.get("online") and c.get("platform") == "windows":
            try:
                print(c["hostname"], rmm.exec(c["id"], "Get-Date", shell="powershell"))
            except RmmApiError as e:
                print(c["hostname"], "→", e.detail)

    # 4) switch a module on (right "Manage modules")
    rmm.enable_module("spaces")

    # 5) create a new API account (right "Create users") - the key comes back ONCE
    new = rmm.post("/users", {"username": "monitoring", "display_name": "Monitoring", "role": "api"})
    print("Key for", new["username"], ":", new["api_key"])

    # 6) any dashboard function via the bridge
    print(rmm.call("GET", "/spaces/fs/list", path="My space"))
```

As a command line:
```bash
export RMM_SERVER=https://rmm.company.com RMM_USER=apibot RMM_API_KEY_FILE=/etc/rmm/apibot.key
python3 docs/examples/rmm_api_client.py clients     # a new key after a rotation lands in the file automatically
python3 docs/examples/rmm_api_client.py exec <client-id> "hostname"
python3 docs/examples/rmm_api_client.py routes
python3 docs/examples/rmm_api_client.py call GET /audit
```
(`RMM_API_KEY=rmmak_…` instead of a file works too – on a rotation the new key is then only shown.
`RMM_INSECURE=1` only with a self-signed certificate.)

---

## 6. Security notes
- Treat API keys and secure codes like passwords (not into the repository, not into logs).
- For automation create own API accounts with **only the required rights** instead of admin accounts.
- Run the server over **HTTPS**; “without user” only with an IP allow list.
- Let keys **rotate automatically** regularly (e.g. 35 days) and let scripts store `new_api_key`.
- On suspicion: generate a new key or block it under “API accounts”, “Expire all now”.
