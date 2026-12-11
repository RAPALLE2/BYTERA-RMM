# Writing your own modules for the RMM

This guide belongs to the **example module** (`example`). It is small on purpose, but it uses
*every* possibility of the module system. Copy it as a template and change it.

> **In short:** A module is a folder with a `module.json`. You put it under
> `src/modules/<name>/`, switch it on in the **modules app** – done.
> An error in your module never brings the RMM down: it is disabled automatically and a
> crash report is stored.

---

## 1. Basic idea

| Rule | Meaning |
|---|---|
| **Core runs without modules** | Dashboard, clients, updates, settings, permissions, terminal, VNC, explorer … are core. Everything else is a module. |
| **Default: off** | New modules are disabled until an administrator switches them on in the modules app. |
| **Crash protection** | Every call into your code is protected (start, stop, routes, socket events, background tasks, hooks). |
| **Packages only on enabling** | Python packages are listed in `module.json`, not in the core's `requirements.txt`. |

## 2. Folder structure

```
src/modules/<name>/
  module.json            <- description of all parts (mandatory)
  backend/               Python part   (routes, logic, background tasks)
  frontend/              JavaScript part (apps/windows, settings menu)
  node/                  optional: part that runs on a node (Docker services)
```

A module can consist of **several parts**; all of them live in the same folder and share one
`module.json`. The modules app shows it as **one** module (e.g. `sso` with the parts
*backend* and *frontend*).

```
src/modules/example/
  module.json              <- description (mandatory)
  backend/
    module.py              <- entry point with hooks (optional)
    example_routes.py      <- a router (optional, as many as you like)
    example_crash_routes.py
    GUIDE.md               <- this guide
  frontend/
    example.js             <- an app
    GUIDE.md
  node/
    docker-compose.yml
```

## 3. My first module in 5 minutes

1. Create `src/modules/hello/backend/`.
2. `src/modules/hello/module.json`:
   ```json
   { "schema": 1, "id": "hello", "name": "Hello", "version": "1.0.0",
     "description": "My first module", "category": "Entwicklung", "icon": "👋",
     "routers": ["hello_routes"] }
   ```
3. `backend/hello_routes.py`:
   ```python
   from fastapi import APIRouter, Depends
   from app.auth import get_current_user

   router = APIRouter()

   @router.get("/api/hello")
   def hello(user: dict = Depends(get_current_user)):
       return {"text": f"Hello {user['username']}!"}
   ```
4. In the **modules app** click **↻ Rescan**, **enable** the module – `GET /api/hello` answers.
5. Crash test: add `raise RuntimeError("test")` → the module is switched off, a report appears.

## 4. `module.json` – all fields

```json
{
  "schema": 1,
  "id": "example",                  // mandatory. a-z, 0-9, _ and -, 2-32 characters, starting with a letter
  "name": "Example module",         // display name
  "version": "1.0.0",               // shown in the modules app
  "description": "…",
  "author": "BYTERA",
  "category": "Entwicklung",        // group key in the modules app (internal key, shown translated)
  "icon": "🧪",
  "available": true,                // false = cannot be enabled in the modules app
  "unavailable_reason": "…",        // text for it

  "requires": ["other-module"],     // other modules that must be active first
  "pip": ["paramiko>=3.4"],         // Python packages; installed on enabling

  "entry": "module",                // file (without .py) with the hook functions. Default: module.py, if present
  "routers": [                      // files with a variable `router` (FastAPI APIRouter)
    "example_routes",
    { "module": "example_crash_routes", "feature": "crash_demo" }   // only when the sub-feature is on
  ],
  "websockets": [                   // WebSocket endpoints
    { "module": "my_ws", "path": "/my/ws", "endpoint": "ws_endpoint" }
  ],
  "hooks": {                        // event -> function name in the entry file
    "startup": "on_startup",
    "client_online": "on_client_online"
  },
  "features": [                     // sub-features that can be switched individually
    { "id": "ticker", "label": "Background ticker", "description": "…", "default": true }
  ],
  "settings": [                     // simple settings -> the form is generated automatically
    { "key": "greeting", "label": "Greeting", "type": "string", "default": "Hello" }
  ]
}
```

**Setting types:** `string`, `text`, `number` (`min`/`max`), `bool`, `select` (`options`), `password`
(masked in the UI). Stored in `data/modules.json`.

> Files/routes/hooks refer to `backend/`, apps refer to `frontend/` (see the frontend guide).

## 5. The entry point `module.py`

All functions are optional. They may be normal or `async`.

```python
async def on_startup(ctx):            # on every load (backend start AND enabling)
    ctx.spawn("ticker", lambda: _loop(ctx))

async def on_shutdown(ctx): ...       # on disabling and on shutdown
def on_enable(ctx): ...               # ONLY when the user switches the module on
def on_disable(ctx): ...              # ONLY when the user switches it off
def can_disable(ctx):                 # hook "before_disable": asked BEFORE switching off
    return "reason"                   #   text = refuse switching off (also after a crash),
                                      #   None = allowed. Example: the module "sso" requires a
                                      #   local admin, so somebody can still sign in afterwards.
async def on_client_online(ctx, data): ...   # event hooks: ctx + data
```

### Events (triggers)

The event hooks use **the same triggers as the webhook/mail notifications**.
`data = {"event": …, "client_id": …, "notification": …}`

`client_online`, `client_offline`, `client_new`, `agent_update`, `cpu_high`, `ram_high`, `disk_high`,
`temp_high`, `warranty_expiring`, `warranty_expired`, `website_up`, `website_down`, `user_login`,
`login_failed`

Also: `module.enabled` / `module.disabled` – *another* module was switched
(`data = {"module": "<id>"}`).

## 6. The context `ctx`

| Name | Purpose |
|---|---|
| `ctx.id`, `ctx.name`, `ctx.version` | Info about the module |
| `ctx.dir` | Folder of the backend part |
| `ctx.data_dir` | **Own** data folder (`data/modules/<id>/`) – store your own files here |
| `ctx.log("…")` | Line with the module name in the log |
| `ctx.setting("key", default)` | Read a setting |
| `ctx.feature("id")` | Is the sub-feature switched on? |
| `ctx.spawn("name", fn)` | Start an endless loop (`fn` is an `async def` without arguments). Stopped automatically on disabling. |
| `ctx.sio_on("event", handler)` | Register a Socket.IO event (removed on disabling) |
| `ctx.sio` / `ctx.api` | Socket.IO server / FastAPI app (rarely needed) |
| `ctx.is_enabled("id")`, `ctx.use("id", "file")` | Talk to other modules |
| `await ctx.emit("event", **data)` | Send an event to other modules |

### Outside the hooks (e.g. in routes)

```python
from app import modules
modules.setting("example", "greeting")      # setting
modules.feature("example", "ticker")        # sub-feature
```

## 7. Your own files in the module

All `.py` files in the backend folder are part of a package named `rmm_mod_<id>`. Import between them like this:

```python
from . import my_logic                       # relative (recommended)
from rmm_mod_example import my_logic         # absolute
```

Import the **core** normally: `from app import db`, `from app.auth import get_current_user`,
`from app.sockets import sio`, `from app.paths import DATA_DIR` …

## 8. The core uses a module optionally

The core must **never** depend hard on a module. It uses `modules.optional()`: if the module is off,
every call is a silent no-op.

```python
from app import modules
recording = modules.optional("recordings", "recording")
recording.record_frame(...)      # does nothing when 'recordings' is off
if recording: ...                # True when the module is active
```

## 9. Dependencies between modules

`"requires": ["recordings"]` → the module can only be enabled when `recordings` is active
(the modules app offers to enable it as well). If a required module is switched off, the app asks
whether the dependent modules should be switched off too.

## 10. What happens on a crash

Unhandled exception in …

* a **route** → answer `500` with a hint text, the module is disabled.
* a **hook / `startup`** → enabling is aborted or the module is switched off.
* a **background task** (`ctx.spawn`) or a **socket event** → the module is disabled.
* a **frontend app** (import/drawing) → only this window shows the error, the module is disabled.

Each time a **crash report** (with traceback) is stored under `logs/modules/<id>/` and shown in the
modules app in the tab *Crashes*. `HTTPException` does **not** count as a crash – use it to return
normal error messages (`raise HTTPException(400, "…")`).

The modules app lets you set after how many crashes (within 10 minutes) a module is switched off (default: 1).

## 11. Rules & tips

* **No changes to the core.** A module only adds. If you need something from the core that is missing, extend the core
  (and keep modules optional).
* **Database:** Best create your own tables in `on_startup` with `CREATE TABLE IF NOT EXISTS`. Data is kept when the module
  is disabled.
* **Do not block:** No long synchronous calls in `async` code (`time.sleep`, big files). Use
  `await asyncio.sleep()` or `await db.call(function, …)`.
* **Cleanup:** Everything you register via `ctx.spawn` / `ctx.sio_on` is cleaned up by the system. Close your own
  resources (sockets, files) in `on_shutdown`.
* **Rights:** Protect endpoints like in the core: `Depends(get_current_user)`, `require_admin(user)`, `require_perm(user, "…")`.
* **Reload:** After code changes, switch the module off and on again in the modules app.
* **Tasks are ALWAYS backend jobs (mandatory).** Everything that takes longer than a moment
  or "does" something (scan, update, installation, script, build, import, sync …) never runs in the
  browser session but via `app/bgjobs.py`. Reloading, closing the window or another
  user changes nothing about the job; everyone allowed sees it live in the task view
  (taskbar), result and errors are kept in the history – even after a restart.

  ```python
  from app import bgjobs

  @router.post("/{cid}/scan")
  async def scan(cid: str, background: bool = False, user: dict = Depends(get_current_user)):
      require_perm(user, "my_right")                     # check rights BEFORE the job
      async def work(job):
          job.update(phase="scan", pct=10, detail="running …")  # progress (live)
          job.log("a line")                                      # log (task view)
          job.check_cancel()                                     # respect cancelling
          return {"result": 42}                                  # -> result
      return await bgjobs.run("mymodule.scan", cid, title="Scan …", user=user, work=work,
                              background=background, perm="my_right", client_id=cid)
  ```

  * `?background=1` (the dashboard does this automatically): the job returns immediately. Without it (scripts,
    REST API): waits for the result as usual – the work still runs on in the job.
  * Visibility: `perm`, `client_id`/`client_perm`, `may_see` or `private=True`. A job without
    these is only visible to the starter and admins.
  * Same `key` + same title → a second start attaches; another operation → 409.
  * Frontend: `api.js`/`moduleRequest` wait for the job automatically on changing calls.
    Own fetch helpers: `withBackground()` + `resolveJob()` from `/js/app/bgjobs.js`.
    Show running jobs again when an app opens: `watchJobs({kind, key}, cb)`.

## 12. Node part (Docker services on a client)

A **node** is a separate process on a client (`src/node/main.py`) that runs **independently of the agent**.
It checks Docker (or reports that it has to be installed) and runs **node modules**. The node part of a module lives in
`src/modules/<name>/node/` and is **sent to the node** by the backend.

```
src/modules/example/
  module.json          <- section "node" describes HOW the node runs it
  node/
    docker-compose.yml <- started with `docker compose -p rmm-<id> up -d`
```

### module.json (section "node")

```json
{
  "schema": 1, "id": "example", "version": "1.0.0",
  "node": {
    "kind": "compose",                 // "compose" (docker-compose.yml) or "python" (node_module.py)
    "compose": "docker-compose.yml",
    "requires_docker": true,
    "autostart": true,                 // start right after deployment
    "actions": ["up", "down", "restart", "status", "logs"],   // allowed actions
    "params": [ { "key": "port", "label": "Port on the node", "type": "number", "default": 18080 } ]
  }
}
```

* **Parameters** (`params`) end up as `KEY=value` in a `.env` next to the compose file → in the compose file as `${PORT:-18080}`.
* **kind `python`:** the node loads `node_module.py` and calls `start(ctx)`, `stop(ctx)` and `action(ctx, name, data)`
  (`ctx.run([...])`, `ctx.log()`, `ctx.params`, `ctx.data_dir`) – e.g. for things that are not a container.
* **Only** the actions allowed in `actions` are run. The node has no free shell.

### Controlling it from the backend (`ctx.nodes`)

```python
await ctx.nodes.deploy(client_id, {"port": 18080})   # install the node part of this module (+ start)
await ctx.nodes.action(client_id, "restart")          # up | down | restart | status | logs
await ctx.nodes.remove(client_id)
await ctx.nodes.list()                                # all nodes with state (online, docker, modules)
```

The node part is only sent when the module is **active**. If the module is switched off, the backend removes its
node part from all nodes automatically. There are also the hooks `node_online`, `node_offline`, `node_removed`
(`data = {"client_id"}`). Even without code an administrator can deploy node modules in the **node UI**
(client panel → update button → "Manage node").

### How it works

```
Backend ──node-install──> Agent ──loads src/node/ as ZIP, sets up a service──> node process (own service)
Backend <──own connection /node (own token)────────────────────────────────  node process
Backend ──module-install (files from src/modules/<id>/node/)──> node ──docker compose up -d──> container
```

## 13. Frontend

See `src/modules/example/frontend/GUIDE.md`.

## 14. Checklist before sharing

- [ ] `module.json` is valid JSON, the `id` matches the folder name
- [ ] The module can be switched on and off without errors in the log
- [ ] After switching off, the routes are gone (404)
- [ ] Intentional error → the module is switched off, a report appears, the RMM keeps running
- [ ] Python packages are listed in `pip`, not in the core
- [ ] Node part: only allowed `actions`, parameters instead of hard-wired values, `docker compose config` is valid
