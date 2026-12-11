# IT-Grundschutz (BSI) — classification and implementation status

## The most important thing first

**A piece of software cannot be “BSI compliant”.** Compliance with IT-Grundschutz
always refers to an *information domain* — an organization with
its processes, people, rooms and systems. Certification is done according to
*ISO 27001 on the basis of IT-Grundschutz*, audited by auditors certified by
the BSI. The subject of the audit is never a single program.

For products there are other procedures (Common Criteria, BSZ) — they are
elaborate, expensive and usually not the right way for a self-hosted RMM.

What this software can and should do: **make the technical requirements
achievable**, so it may be run in an information domain secured according to
IT-Grundschutz. That is exactly what this file documents.

## Basics and current status

- BSI standards 200-1 (ISMS), 200-2 (methodology: basic, core, standard protection),
  200-3 (risk analysis), 200-4 (business continuity)
- IT-Grundschutz Compendium, around 100 modules in ten layers
- Since January 2026 **IT-Grundschutz++** replaces the previous compendium:
  machine-readable rule set, clearly streamlined requirements, a transition
  period of several years. Existing models according to edition 2023/2024/2025 stay
  valid during the transition period.
- Source: <https://www.bsi.bund.de/DE/Themen/Unternehmen-und-Organisationen/Standards-und-Zertifizierung/IT-Grundschutz/it-grundschutz_node.html>

Check the current state before an audit — the reform is ongoing.

## Which modules are relevant for this RMM?

An RMM is an **administration application with a very high protection need**: whoever
controls it controls all managed clients. For the modeling
this is the decisive point — the protection need is inherited by the
maximum principle from the managed systems to the RMM, not the other way round.

| Module | Topic | Relevance |
| --- | --- | --- |
| APP.3.1 | Web applications | Dashboard and API |
| OPS.1.1.2 | Proper IT administration | Core topic: remote maintenance |
| OPS.1.1.5 | Logging | Audit log |
| OPS.1.1.3 | Patch and change management | Update function, agent updates |
| ORP.4 | Identity and access management | Users, groups, rights |
| CON.1 | Crypto concept | TLS, password hashing, stored secrets |
| CON.3 | Data backup | Database, recordings |
| SYS.1.6 | Containerization | Docker operation |
| DER.1 / DER.2.1 | Detection and handling of security incidents | Alarms, audit |
| NET.1.1 | Network architecture | Reachability of the server, agent connections |

## Implementation status

Legend: **[S]** provided by the software · **[T]** partly, configuration
needed · **[O]** purely organizational, outside the software

### ORP.4 — identities and permissions

- **[S]** Role and rights concept with fine-grained rights per user,
  group and client area; separation of global and client-related rights
- **[S]** Password hashing with bcrypt (no reversible procedure)
- **[S]** Password policy, enforced server-side —
  `app/security_policy.py`, adjustable in the settings
  (default: 12 characters, 3 character classes, no trivial passwords,
  the user name must not be contained)
- **[S]** Lock after several failed attempts, per account **and** per source IP
  (default: 5 attempts in 15 minutes → 15 minutes lock), audit entry
- **[S]** One-time password with an enforced change on the first login
- **[S]** Connection to Active Directory / LDAP (central identities)
- **[S]** **Two-factor login (TOTP, RFC 6238)** — every user sets it up
  in the profile via QR code; recovery codes in case of loss,
  every code usable only once. Fulfils the requirement for strong
  authentication for administrative access.
- **[O]** **Mandatory 2FA** for administrators has to be defined
  organizationally — the RMM does not enforce it technically yet.
- **[O]** Regular review of rights, four-eyes principle for admin rights,
  joiner and leaver processes

### OPS.1.1.5 — logging

- **[S]** Audit log for logins (successful, failed, locked),
  rights changes, script execution, file and database access,
  migration, update
- **[S]** Recording of remote sessions (replays)
- **[T]** Retention periods and evaluation have to be configured
- **[T]** **Forwarding to a central logging system (SIEM) is missing.**
  With a high protection need, Grundschutz requires that logs do not only
  lie where an attacker could change them. Until then: use the syslog export of the
  host or export the audit log regularly.
- **[O]** Define who evaluates logs, and involve the
  works council / data protection (employee monitoring!)

### OPS.1.1.2 — proper IT administration

- **[S]** All administrative actions run via traceable,
  logged ways; remote sessions can be recorded
- **[S]** Consent dialog on the client before access
- **[O]** Separate administration accounts, documented deputy rules,
  training of the administrators

### APP.3.1 — web applications

- **[S]** Authentication at every API interface, server-side
  rights check (not only in the UI)
- **[S]** Protection against path traversal in file and archive functions
- **[T]** **TLS for the dashboard is not enforced.** The dashboard port speaks HTTP; the
  encryption has to be provided by a reverse proxy in front
  (nginx, Caddy, Traefik) — including HSTS and current cipher suites according to
  BSI TR-02102-2. (Agents, nodes and clients can use the own encrypted
  endpoint on port 4443 with certificate pinning.)
- **[O]** Regular vulnerability checks, penetration test before
  productive operation

### CON.1 — crypto concept

- **[S]** bcrypt for passwords, encryption of stored relay credentials
- **[T]** `AGENT_TOKEN` and `JWT_SECRET` are in the `.env` — restrict the file
  rights, do not store the file in backups in plain text
- **[O]** Key change concept, definition of the permitted procedures
  (orientation: BSI TR-02102)

### CON.3 — data backup

- **[S]** Migration/backup function (Settings → Source → Migration):
  complete state including database, recordings, media
- **[S]** Consistent database dump during operation
- **[O]** **Regularity, off-site storage and restore tests have to be
  defined organizationally.** A backup that was never restored
  is no backup.

### SYS.1.6 — containerization

- **[S]** Image without unnecessary services, operation under an own UID possible
- **[T]** The supplied `docker-compose.yml` mounts the Docker socket so that the
  additional services can be switched on in the dashboard. That effectively
  removes the separation from the host — a deliberate risk decision that has to be
  documented. Whoever does not want that comments the line out.
- **[O]** Image origin, signature check, regular rebuilds

### DER.1 / DER.2.1 — detecting and handling incidents

- **[S]** Notifications on failed logins and other
  events (webhook, e-mail)
- **[O]** Reporting channels, responsibilities, recovery plans

## What else is needed for a certification

Purely organizational — no line of code helps here:

1. Security policy and named responsible persons (ISO)
2. Structure analysis: what belongs to the information domain?
3. Determination of the protection need for confidentiality, integrity, availability
4. Modeling: assign the matching modules
5. IT-Grundschutz check: target/actual comparison per requirement
6. Risk analysis according to BSI 200-3 for everything beyond “normal”
7. Implementation plan, implementation, internal audits
8. Certification audit by a certified auditor

## Open technical points

Prioritized by benefit for a Grundschutz-compliant operation:

1. **Enforceable mandatory 2FA** per role (the function itself is implemented)
2. **Log forwarding** to a SIEM (syslog/CEF)
3. Make the **session lifetime** and automatic logout configurable
   (currently fixed: 12 hours token lifetime)
4. **Enforced HTTPS** incl. HSTS when there is no proxy in front
5. **Signed agent packages** (supply chain security)

These points are deliberately documented openly instead of passed over silently —
an audit finds them anyway, and an honest gap list is part of a
working ISMS.
