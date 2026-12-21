# BYTERA RMM - Security

This document describes how BYTERA RMM protects connections, accounts, secrets and remote sessions, and where its limits are. It is written from the source code (`src/backend/app/security.py`, `sockets.py`, `auth.py`, `security_policy.py`, `agent/main.py`, `modules/passwords`).

> BYTERA RMM is a personal/homelab project (see the notice in [`README.md`](README.md)). It is not audited and not certified. Read section 10 (*Known limitations*) before exposing it to a network you do not control.

## Contents

1. [Trust model and key material](#1-trust-model-and-key-material)
2. [Agent handshake](#2-agent-handshake)
3. [Nodes and client apps](#3-nodes-and-client-apps)
4. [User sign-in and sessions](#4-user-sign-in-and-sessions)
5. [Rights model](#5-rights-model)
6. [Remote screen: request, consent and rights](#6-remote-screen-request-consent-and-rights)
7. [Other remote functions](#7-other-remote-functions)
8. [Password manager](#8-password-manager)
9. [Further protections](#9-further-protections)
10. [Known limitations](#10-known-limitations)
11. [Hardening checklist](#11-hardening-checklist)
12. [Reporting problems](#12-reporting-problems)

---

## 1. Trust model and key material

```
 Person at the device <--consent prompt/session window-- Agent (+ helper in the user session)
                                                            |  outbound only, end-to-end encrypted
 Admin in browser/client app --JWT--> Backend <-------------+
                                         |  decides who may do what (rights), audits, records
                                         +--- optional Node in a remote network (own token)
```

- The **backend** is the trust anchor: it authenticates users, checks rights, relays every command to agents and records what happens. Whoever controls the backend (or its database and `.env`) controls every enrolled device.
- **Agents** run with high privileges on the device and only connect *outbound*. They accept commands only through the established, authenticated channel.
- The **person at the device** is a security participant for remote-screen sessions (section 6).

| Secret / key | Where it lives | Purpose |
|---|---|---|
| `AGENT_TOKEN` | backend `data/.env`, agent `.env` | Shared secret an agent presents when connecting. Never sent in clear when end-to-end encryption is active. |
| `JWT_SECRET` | backend `data/.env` | Signs login tokens (HS256). Also the base for derived keys (API keys, a Fernet key for stored secrets). **Losing or changing it invalidates sessions and some stored module secrets.** |
| Server E2E key | `data/security/e2e_key.pem` (0600) | Long-term P-256 key of the backend. Its public half is pinned by devices. |
| TLS key and certificate | `data/security/tls_key.pem`, `tls_cert.pem` | Self-signed ECDSA P-256 certificate (20 years) for the own TLS port. Devices pin its SHA-256 fingerprint. |
| Enrollment token | database | Random, single-purpose token in the installer URL; preselects tenant, location and name. |
| Node token | database (SHA-256 hash only) | Authenticates a node (`secrets.token_urlsafe(32)`). |
| API key | database (SHA-256 hash only) | For API accounts, shown once. |
| Password hashes | database | bcrypt. |
| Password manager data | database | Ciphertext only; keys never leave the browser (section 8). |

Change the defaults: without your own values the built-in `AGENT_TOKEN` and `JWT_SECRET` are `change-me-super-secret` and `change-me-jwt-secret`.

## 2. Agent handshake

### 2.1 Enrollment

1. An administrator with the right `add_client` creates an enrollment token (`POST /api/enrollment/tokens`), optionally with tenant, location, device name and server address.
2. The new machine opens `/enroll/<token>` (landing page, `install.sh`, `install.ps1`, ZIP or prebuilt installer). These URLs need no login; their protection is the unguessable token. The generated installer writes the agent `.env` with `BACKEND_URL`, `AGENT_TOKEN` and, **pinned from the start**, `E2E_SERVER_KEY`, `E2E_KEY_ID`, `TLS_PIN` and `TLS_PORT`.
3. Alternatively an administrator can install over SSH from the dashboard; the host key fingerprint is shown and must be accepted first.
4. On its first registration the agent sends the enrollment token; the backend assigns tenant, location and name and marks the token used. Without a token the device lands in the "uncategorized" tenant.

Treat the installer URL as a secret: it contains the `AGENT_TOKEN`.

### 2.2 Choosing the transport

On every connect the agent decides, in this order:

1. If it knows the server key, the `cryptography` library is present, and the backend offered a TLS port and fingerprint: connect to **`https://<host>:<TLS_PORT>` and accept only the pinned certificate fingerprint** (no CA system involved, so a self-signed certificate is as safe as a bought one).
2. If the TLS port is unreachable or the fingerprint does not match, the agent falls back to the normal address for one hour and **keeps the end-to-end layer**, which does not depend on the transport.
3. If it does not know the server key yet (manual install without pinned values), it fetches the public key from `GET /api/security/info` once (*trust on first use*) and stores it. After that it is pinned.
4. If `cryptography` is missing the agent installs it and, until the next restart, connects unencrypted (older installations). An administrator can forbid that with **Require encryption** (section 2.5).

If the backend presents a **different** key than the pinned one, the agent does **not** accept it automatically. It logs the reason; after a server reinstall, remove `E2E_SERVER_KEY` and `TLS_PIN` from the agent `.env` or reinstall the agent.

### 2.3 The end-to-end handshake ("BXE1")

Everything between backend and agent is encrypted end to end, even over plain `http://`, behind a reverse proxy or Cloudflare.

```
Agent                                                                  Backend
  knows server public key S (P-256), key id kid = sha256(S)[:16]
  generates ephemeral key pair (e, E), random salt n (16 bytes)
  shared  = ECDH(e, S)
  keys    = HKDF-SHA256(shared, salt = n, info = "bytera-e2e-v1|" + kid) -> 64 bytes
            k_c2s = first 32 bytes, k_s2c = last 32 bytes
  t = AES-256-GCM(k_c2s, aad = "auth",
        {"client_id", "token": AGENT_TOKEN, "ts": now, ...})
  connect with auth = {"e2e": {"v":1, "kid", "epk": E, "n": n, "t": t}}  -------->
                                                                          checks kid == own key id
                                                                          derives the same keys with its private key
                                                                          decrypts t (fails -> "handshake failed")
                                                                          rejects if |ts - now| > 15 minutes
                                                                          compares token with AGENT_TOKEN
                                                                          admission gate (see 2.4)
  <------------------------------- connected; every message is event "x" with one encrypted binary argument
```

Properties:

- **Algorithms:** P-256 ECDH, HKDF-SHA256, AES-256-GCM. P-256 is used instead of X25519 so every Android version can implement it.
- **Two keys**, one per direction, so a message cannot be reflected.
- **Nonce** = 4-byte direction prefix + 8-byte counter. A message counter may be received **once**, inside a window of 4096; older or repeated messages are rejected (replay protection). Out-of-order delivery inside the window is tolerated.
- **Message format:** `pack(event, args)` = JSON header plus binary parts, sealed as one blob.
- **Injection guard:** once a connection is encrypted, plain (unsealed) events on it are dropped and logged (`[e2e] plain event ... dropped`).
- **Server authentication:** only the holder of the server private key can derive the keys, so only the real backend can read the token and answer. The pinned key (or, with TLS, the pinned certificate) is what a man-in-the-middle would have to forge.
- **Device authentication:** the ephemeral key is not an identity; the device proves itself by the `AGENT_TOKEN` (and its device ID) sent inside the encrypted blob.
- **REST envelope:** agents and client apps can send ordinary API requests as `POST /api/e2e`; the body (`BXE1` + kid + ephemeral key + salt + sealed request) carries method, path, headers (including `Authorization` / `X-Agent-Token`) and body, so a reverse proxy only sees ciphertext. Paths outside `/api/` and nested `/api/e2e` are refused; the request timestamp must be within 15 minutes.

### 2.4 Registration and admission

After the handshake the agent emits `register` (device ID, hostname, platform, versions, code hash, optional enrollment token).

- **Admission gate:** after a restart hundreds of agents reconnect at once. The backend lets only `AGENT_ADMISSION_SLOTS` agents (default 1) through at a time; others wait up to `AGENT_ADMISSION_WAIT_S` and are refused with "busy", then retry on their own. A held slot is released after `AGENT_ADMISSION_HOLD_S`.
- **Mandatory part:** create or update the client record, assign tenant/location, notify dashboards. If this fails the `register-ack` carries `ok: false` and the reason, so the agent retries instead of idling invisibly.
- **Optional part** (auto-update, notification rules, patch info, node check, crash report, offline queue) runs afterwards; a failure there never prevents registration.
- **Locks and quotas:** one registration per device ID at a time; heartbeats are processed in a limited number of parallel slots.
- After `register-ack` the backend sends the current public info (`security` for encrypted agents with TLS port and fingerprint, or `e2e-offer` with the server key to plain agents so an updated agent can switch to encryption).

### 2.5 Server policy and visibility

- The **Require encryption** setting (`security_require_e2e`, `PUT /api/security/settings`, administrators): refuse agents that connect without the end-to-end layer, even with the right token.
- `GET /api/security/status` (administrators) lists every device with *online*, *e2e*, *tls* and agent version, plus counts of encrypted and plain agents.
- Own TLS port: `RMM_TLS_PORT` (default 4443, `0` = off). If it cannot be opened (port in use, not published by Docker) nothing breaks; devices stay on the normal address, still end-to-end encrypted.

## 3. Nodes and client apps

- **Nodes** use the same BXE1 handshake and pinning (values in `node.json`: `e2e_key`, `tls_pin`, `tls_port`) but authenticate with their **own node token** (stored as SHA-256 hash on the backend), independent of the agent. The agent updates the node configuration when the server key changes. All processing stays in the backend; a node only runs enabled node modules.
- **Agents behind a node (agent gateway):** the node relays the agent's connection to the backend; the agent's end-to-end channel still ends at the backend, so the node cannot read it.
- **Client apps** (Windows, Linux, Android) use the same envelope. After sign-in (password, TOTP or AD) the app receives a **device token** (JWT with a device claim); the device must still be registered, so *Profile -> My devices -> remove* takes effect immediately for REST and the live connection. Tokens are stored in the Windows Credential Manager, the Linux keyring (otherwise a 0600 file) or private app storage.

## 4. User sign-in and sessions

- **Passwords:** bcrypt (limit 72 bytes, trimmed). Local login checks the database; API accounts can never sign in with a password.
- **Password policy** (server-side, adjustable): default minimum 12 characters, at least 3 of 4 character classes, no username inside, a short list of trivial words (also with `$`/`0`/`1`/`3`/`@` leetspeak), no password with 3 or fewer distinct characters. All violations are reported at once.
- **Lockout:** counted per username **and** per source IP. Default: 5 failures within 15 minutes lock for 15 minutes. The lock is checked before the password. State is in memory, so a restart clears locks. Administrators can unlock and see locked accounts. Failures are audited.
- **2FA (TOTP, RFC 6238):** standard-library implementation, constant-time comparison, each time window usable once, tolerance of one step, recovery codes stored hashed. Setup is only active after a valid code; disabling needs the password.
- **Sessions:** JWT (HS256) valid for 12 hours, sent as `Authorization: Bearer`. Directory accounts are rejected as soon as the `sso` module is off.
- **SSO:** LDAP/AD realms (module `sso`) with import of AD groups; rights come from RMM groups with the same names as the AD groups. The module can only be switched off while a local, active admin exists.
- **API accounts:** key `rmmak_<JWT>` shown once, only its SHA-256 stored, one key valid per account, optional rotation with a grace period; per call the same right as in the dashboard plus `use_api`.
- **Host lock:** requests are checked against the configured addresses (loopback always allowed). This is a hurdle against scanners and DNS rebinding, **not** access control, because the `Host` header can be forged.
- **Audit log:** logins, failed logins, 2FA events, screen sessions, rights changes and more are written to the audit log (`see_audit`).

## 5. Rights model

Resolution for a right `perm` on a device `c` for a user (own grants plus all groups):

1. Collect grants in the scopes *global*, *default device* (`*`), and the concrete device; for `pve_*` rights also *default Proxmox* (`pve:*`).
2. An explicit **deny** on the right, or on the `admin` wildcard, in any of those scopes wins over every allow.
3. Otherwise an **allow** on the right itself, on a right that implies it, or on the `admin` wildcard grants it.
4. Everything else is **denied** (default deny).

Device-related actions additionally require `access_clients` on that device (or globally): without access to the device, everything about it is forbidden and the device is not even listed. The role `admin` is always allowed. Implications: a stronger right covers weaker ones (e.g. `c_screen` covers `c_screen_view`, `c_explorer_edit` covers `c_explorer_view`); old keys (`use_screen`, `use_terminal`, ...) still resolve for stored grants.

Group membership, the org chart and AD group mapping feed the same resolver. Fine-grained rights for sensitive features: `c_screen_silent`, `c_screen_elevated`, `c_temp_admin`, `c_registry`, `c_vpn`, `manage_nodes`, `pve_api`, and so on (list in the **Permissions** app).

## 6. Remote screen: request, consent and rights

This is the flow when an administrator opens the remote screen of a device.

### 6.1 Step by step

1. **Request in the dashboard.** The admin opens the screen window; the dashboard emits `screen-start` (device, optional chosen user session, quality).
2. **Backend rights check.** The screen right of the requesting user for that device is checked (per-device `c_screen`, view-only `c_screen_view`; the socket handlers currently test the legacy key `use_screen`, see section 10, point 11). Without it the dashboard receives "No permission for the remote screen of this client." and nothing is sent to the device.
3. **Backend decides the consent mode** (`needs_consent`):
   - all devices need consent **except LXC containers** (nobody signs in graphically there). VMs *do* ask, for example when someone works in the VM over RDP;
   - **silent mode** (one-off) skips the prompt: the user must have switched it on in the profile **and** hold the right `screen_silent` (global) or `c_screen_silent` (on the device), or be an administrator. After the session starts the switch turns itself off again, so it covers exactly one session; the use is audited as `screen.silent_used` and dashboards are told (`silent-screen:consumed`).
4. **Backend decides the elevated mode.** Only administrators or users with `c_screen_elevated` get `elevated = true`; it lets the agent show admin windows and UAC prompts (secure desktop). Everyone else gets a normal view.
5. **Backend instructs the agent** (`screen-start` with quality, fps, `require_consent`, `requested_by`, user session, `elevated`), starts a recording if recording is enabled (`recording_enabled`, needs the `recordings` module), writes the audit entry `screen.session_started` and remembers the open session.
6. **Agent re-checks locally.**
   - If a stream is already running it is ended first, so **every new session needs fresh consent**.
   - LXC: never asks. Nobody logged in (Windows `quser`, Linux `who`/`loginctl`): nobody could consent, so the agent connects directly (typical for unattended machines). In an unclear situation the agent assumes somebody is there and asks.
   - If the Windows user session cannot be reached to show the prompt, the request is **not** silently granted: "no consent" means denied.
7. **Consent prompt on the device.** A dialog, shown in the user's own session (by a helper process on Windows, directly on Linux), names who is asking ("<user> would like to view and control the screen of this computer") and offers *Allow* / *Deny*. **No answer within 30 seconds counts as denied.** The dialog language follows the server language.
8. **Denied or timed out:** the agent reports `consent_denied`; the dashboard shows "The user at the device did not confirm remote screen access." and no frame is ever captured. A `screen-stop` during the prompt cancels it, and a late "Allow" after the session ended starts nothing.
9. **Allowed:** capture starts (10-60 fps while the screen changes, 5 fps when still, a priority frame after input), the clipboard watcher starts, and a **session window** opens on the device.
10. **Session end** by the admin closing the window, by the person clicking *Disconnect*, by device loss or by a new request. The audit entry `screen.session_ended` records who ended it and the duration; the recording is stopped.

### 6.2 What the person at the device controls

The session window (like AnyDesk) is shown whenever consent was required. It lets the person:

- **chat** with the administrator;
- **toggle permissions at any time**: *input* (mouse and keyboard control), *clipboard* (sync in both directions) and *files* (receive and send files). These are enforced **on the agent**: with *input* off, injected input is dropped; with *clipboard* off nothing is synced; with *files* off incoming chunks are answered with "blocked" and outgoing files are not sent. The administrator's window shows the current permissions live;
- **grant or revoke "administrator rights"**. The admin can ask for them (`screen-session-request-grant`, audited as `screen.admin_requested`); the person's answer is reported as `granted`, `denied` or `revoked` and audited (`screen.admin_granted`, `screen.admin_denied`, `screen.admin_revoked`). With consent required the flag starts as *not granted*; in silent mode it starts as granted and is marked *silent* in the audit. The flag is shown to the administrator and recorded; the feature toggles above are the part enforced by the agent;
- **disconnect** the session.

In silent mode no window is opened, because nobody is supposed to be disturbed; the administrator is audited as having used the silent right.

### 6.3 Input and the rights check

Every mouse/keyboard event from the dashboard is checked again for the screen right, in order, per device (the result is cached for 30 seconds per socket and device so input stays smooth). Clipboard reads, file chunks, session chat, grant requests, monitor changes and user list requests are all gated by the same screen right. On Windows the helper injects clicks with `SendInput`; the person's own mouse movement has priority over remote movement and scrolling, but not over clicks and keys.

### 6.4 Multi-user and headless devices

- If several Windows users are signed in, the administrator first **chooses a session**; **that** user receives the consent prompt and **that** user's screen is seen and controlled.
- Machines without a monitor can get a virtual display (module `headless-screen`; right `manage_headless_screen`). With nobody logged in the screen connects directly, as above.
- If screen capture is impossible (packages missing, no graphical display) the agent says so and opens a shell instead; it never streams from a different session than the chosen one.

### 6.5 Summary table

| Situation | Prompt on device? | Who may start | Notes |
|---|---|---|---|
| Physical device, someone logged in | Yes (30 s, default deny) | `c_screen` (view: `c_screen_view`) | Person can restrict input, clipboard, files and end the session |
| VM, someone logged in (e.g. RDP) | Yes | same | Same as a physical device |
| LXC container | No | same | Not graphical |
| Nobody logged in | No | same | Unattended access |
| Silent mode (profile switch + `screen_silent`/`c_screen_silent`, or admin) | No, no session window | same + silent right | One session only; the switch resets itself; audited |
| Admin windows / UAC (secure desktop) | as above | additionally `c_screen_elevated` (or admin) | Windows helper runs as SYSTEM in the user session and follows the input desktop |

### 6.6 Traceability

Every session leaves audit entries (`screen.session_started`, `screen.silent_used`, `screen.admin_requested/granted/denied/revoked`, `screen.file_sent`, `screen.file_received`, `screen.session_ended`) and, with the `recordings` module, a recording (`see_replay`, `delete_replay`). The `privacy` module enforces retention periods for them.

## 7. Other remote functions

- **Terminal:** requires the terminal right on the device; unlike screen events, terminal events carry the user's JWT, which the backend verifies. Sessions can be *user* mode (the agent starts a login prompt) or *admin* mode, can be shared with other admins, detach on reload and re-attach only for the same user on the same device. Terminal sessions can be recorded.
- **Explorer / task manager / services / event log / registry / power / Windows Update control:** separate per-device rights (`c_explorer_view/edit`, `c_taskmanager_view/kill`, `c_services_*`, `c_eventlog_view`, `c_registry`, `c_power`, `c_win_update`). Elevation on "access denied" is attempted by the agent.
- **Temporary admin rights** on a device: granted, revoked or approved with `c_temp_admin`, with expiry.
- **Port forwarding** (`c_portforward`) and **VPN** (`c_vpn`, `c_vpn_unlimited`) run over the encrypted agent connection.
- **Scripts, bulk actions, patching, software rollout** run as backend jobs; offline devices get them from the queue.
- **Maintenance mode:** all USB devices allowed, no alarms.

## 8. Password manager

Module `passwords` (right `use_passwords`). It is **zero-knowledge**: the backend stores ciphertext only. All cryptography runs in the browser (WebCrypto, `modules/passwords/frontend/crypto.js`, no third-party crypto library).

### 8.1 Keys

```
master password --PBKDF2-HMAC-SHA256, 600,000 iterations, 16-byte random salt--> userKey (AES-256-GCM, non-extractable)
userKey  encrypts:  RSA-OAEP private key (2048 bit) and a verifier ("BYTERA-PM-OK")
RSA public key:     stored in plaintext (needed for sharing)
each vault:         random vaultKey (AES-256-GCM)
vaultKey:           wrapped once per member with that member's RSA public key (wrapped_key)
every entry:        encrypted with the vaultKey (AES-256-GCM, 12-byte random IV per encryption)
```

- The **master password is required every time the vault is opened**; it, the derived key, the private key and all vault keys exist only in browser memory. **Locking** clears them and any pending clipboard timer.
- The backend stores per user: salt and iteration count, public key, the **encrypted private key** (the "encrypted master key") and the verifier. A wrong master password is detected by decrypting the verifier locally.
- **Changing the master password** re-encrypts only the private-key blob and verifier with a new salt and key; vault keys are untouched because they hang off the RSA key.
- **There is no recovery.** If the master password is lost, the vault cannot be decrypted by anyone, including the administrator.

### 8.2 What is encrypted and what is not

| Encrypted in the browser | Stored in plaintext (metadata) |
|---|---|
| entry name, username, password, URL, notes, custom fields, folder names, vault names | which user is member of which vault and their role, public keys, timestamps, entry and folder IDs, folder hierarchy by ID, optional link to a device or service (`client_id`, `service`, used for per-device suggestions) |

### 8.3 Vaults, folders and sharing

- Each user has a **personal vault**; additional vaults can be **shared**. Roles: *owner* (can delete the vault, cannot be removed), *admin* (manage members, rename), *member* (edit folders and entries).
- **Sharing is asymmetric:** the sharer unwraps the vault key locally and wraps it with the recipient's public key (looked up in the server's directory of users who have set up the manager); the server only stores the wrapped key. The recipient unwraps it with their own private key after entering their master password.
- **Folders** work like KeePass groups (nested), entries have a title, username, password, URL, notes, custom fields and an optional link to a device, IP or service.
- **Generator:** passwords (length, character classes, ambiguous characters avoided, at least one of each chosen class, Fisher-Yates shuffle) and passphrases, all with `crypto.getRandomValues`.
- **Clipboard:** copied values are cleared after 30 seconds.

### 8.4 KeePass import/export

KeePass `.kdbx` import, export and sync are a deliberate, documented exception to zero-knowledge: the `.kdbx` file and its KeePass password go to the backend (`/kdbx/parse`, `/kdbx/build`, using `pykeepass`), so entries exist **briefly in plaintext in backend memory** during parsing or building. After parsing, the browser re-encrypts every entry before it is stored; on export the browser decrypts first. Nothing is persisted in plaintext. If you do not accept that exception, do not use the import/export on an untrusted backend.

### 8.5 Limits of the design

- The code that does the encryption is delivered by the server. A malicious or compromised backend could serve modified JavaScript and capture the master password. Zero-knowledge protects against a database leak, not against a hostile server.
- Public keys come from the same server and are not verified out of band (no fingerprint check). A malicious server could substitute a key when you share a vault.
- **Removing a member** deletes their wrapped key but does **not** re-encrypt the vault with a new key. Anyone who already had access may still hold the vault key or copied data. For sensitive secrets, create a new vault and move the entries after removing someone, and change the secrets themselves.
- Metadata (membership, timestamps, device links) is visible to the backend and to administrators with database access.
- The master-password strength is up to the user; PBKDF2 with 600,000 iterations slows offline guessing but does not stop a weak password.

## 9. Further protections

- **TLS for the browser:** terminate HTTPS in front of the backend (reverse proxy, Cloudflare) or use the pinned TLS port with a client app; the dashboard itself is plain HTTP on port 4000 unless you put TLS in front.
- **Secure start:** `boot.js` and `app/frontend_guard.py` verify that all frontend scripts load and show a clear error page instead of a blank screen.
- **Crash isolation:** crashing modules are disabled automatically; no module can take the backend down.
- **USB control** (module `usbguard`): block mode authorizes new USB devices only after approval in the dashboard (Linux: kernel USB authorization, so the device is never activated; Windows: disabled through `pnputil` right after detection, a short gap is unavoidable). Trusted devices by VID:PID, optional serial, or a signed key file (`.bytera-usbkey`, Ed25519, per-device revocable).
- **Tenant pairing** (`tenants` / `tenant-link`): a tenant can require that the main RMM is approved before it can be embedded (one-time pairing code or approval of the request); active pairings set `frame-ancestors` for approved addresses; each user stores their own credentials per tenant.
- **Calls:** media is WebRTC with DTLS-SRTP end to end; the backend relays signaling only and signs each relay message with an HMAC so invitations cannot be forged.
- **Browser module:** TLS terminates in the user's browser; certificate problems show a warning page with *continue anyway* and are stored per host and port in the browser settings (removable); reaching internal pages through an agent needs the right `c_vpn`.
- **Canary tokens:** honeypot links and files that raise alarms when used.
- **VPN:** WireGuard tunnels with per-participant keys, run time limits and expiry; rights `use_vpn`, `vpn_unlimited`, `c_vpn`.
- **GDPR tools** (`privacy`): access, erasure and retention.
- **BSI IT-Grundschutz:** see [`docs/BSI-IT-Grundschutz.md`](docs/BSI-IT-Grundschutz.md) for the classification and the implemented technical measures (password policy, lockout, audit).

## 10. Known limitations

These are open points in the current code. They are listed so you can decide how to run the system.

1. **Dashboard socket events trust a username sent by the browser.** The terminal verifies the user's JWT, but the other dashboard socket events, including the remote-screen events (`screen-start`, `screen-input`, clipboard, file transfer, chat), read the *username from the event payload* and check the rights of that name. The code comment calls this "best effort"; the REST API stays the hard boundary. Practical effect: someone who can reach the dashboard socket and knows a valid username can try to act as that user on the socket. The consent prompt on the device still applies unless that user has silent mode armed. **Do not expose the backend to untrusted networks; put it behind a VPN or an authenticating proxy** until the socket is bound to the JWT.
2. **Default secrets.** `AGENT_TOKEN` and `JWT_SECRET` default to public `change-me-...` values and the default login is `admin`/`admin`. Change all three immediately. Anyone who knows `JWT_SECRET` can forge sessions and API keys.
3. **Trust on first use** applies to manually installed agents without pinned values; installers from the dashboard pin the key from the start. Prefer those, or set `E2E_SERVER_KEY`, `E2E_KEY_ID` and `TLS_PIN` yourself.
4. **No forward secrecy against theft of the server key.** The device key is ephemeral but the server key is long-term; an attacker who records traffic and later steals `data/security/e2e_key.pem` can decrypt it. Protect `data/security/`.
5. **Plain agents are accepted by default.** Switch on *Require encryption* once all agents are updated.
6. **Lockout state is in memory** and resets on restart.
7. **Host lock is not access control** (section 4).
8. **Admin-rights flag of a remote-screen session** is signalled and audited, while the person's input/clipboard/files toggles are enforced on the agent (section 6.2).
9. **Password manager:** see section 8.5, in particular member removal without key rotation and the `.kdbx` exception.
10. **Windows elevated screen mode, headless display driver, BMC and the agent route of the internal browser** have not been tested against all real-world setups.
11. **Untested right mapping.** Several socket handlers check the legacy keys `use_screen` / `use_terminal`, while the per-device keys are `c_screen` / `c_terminal`. In the implication map a legacy key covers the new ones but not the other way round, so a non-admin user holding only the new keys may be refused on those events. If you see unexplained refusals, grant the legacy key or tell the developer.

## 11. Hardening checklist

- [ ] Change the `admin` password; create named administrator accounts and enable 2FA for them.
- [ ] Set your own `AGENT_TOKEN` and `JWT_SECRET` (backend and agents), keep `.env` readable only by the service user.
- [ ] Put the dashboard behind HTTPS and, if possible, a VPN or an authenticating reverse proxy; restrict ports 4000/4443 with a firewall.
- [ ] Enroll agents with installers generated by the dashboard (pinned key); update old agents; enable **Require encryption**.
- [ ] Keep `data/` (database, `.env`, `data/security/`) in backups that are themselves protected.
- [ ] Grant `c_screen_silent`, `screen_silent`, `c_screen_elevated`, `c_temp_admin`, `c_registry`, `pve_api` and `admin` sparingly; prefer per-device rights and deny-rules over broad admin.
- [ ] Enable the `recordings` module and review the audit log for `screen.silent_used` and `screen.admin_*`.
- [ ] Tell users what the remote-screen prompt means and that they can restrict input, clipboard and files or disconnect.
- [ ] Keep the master password of the password manager long and unique; use a separate vault per audience.

## 12. Reporting problems

Open a ticket in the **Tickets** section of the dashboard or join the Discord community at https://dc.rapalle.net. For a vulnerability, describe it without posting exploit details publicly and ask for a private channel first.
