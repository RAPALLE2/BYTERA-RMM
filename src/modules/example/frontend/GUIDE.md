# Frontend part of a module

The frontend part lives in `src/modules/<name>/frontend/` and belongs to the same module as the
backend part (see `src/modules/example/backend/GUIDE.md`). It is **only loaded when the module is active** – and an app
only when it is opened for the first time.

## module.json (frontend sections)

The frontend is described in the same `module.json` at the root of the module folder:

```json
{
  "schema": 1,
  "id": "example",
  "name": "Example module",
  "version": "1.0.0",
  "apps": [
    {
      "id": "example",              // unique app id
      "label": "Example",           // name in the start menu
      "icon": "🧪",
      "title": "Example module",    // window title
      "entry": "example.js",        // file of the module (in frontend/)
      "export": "renderExample",    // exported function (body, win) => …
      "w": 560, "h": 460,           // window size
      "perm": "use_example",        // optional: required right (admins are always allowed)
      "feature": "ticker",          // optional: only visible when the sub-feature is on
      "startmenu": false            // optional: do not show in the start menu
    }
  ],
  "init": { "entry": "index.js", "export": "init" },                 // optional: runs once on load
  "settings_ui": { "entry": "settings.js", "export": "renderSettings" }  // optional: own settings menu
}
```

## Writing an app

```js
import { moduleRequest } from "/js/app/modules.js";   // backend call (JSON, throws on errors)
import { esc } from "/js/app/utils.js";

export function renderExample(body, win) {
  body.innerHTML = `<button id="b">Go</button><pre id="o"></pre>`;
  body.querySelector("#b").onclick = async () => {
    const r = await moduleRequest("/api/example/hello");
    body.querySelector("#o").textContent = JSON.stringify(r);
  };
}
```

* **Import core files** always with an **absolute path**: `/js/app/…` or `/js/feature/…`.
* **Your own files** relatively: `import { x } from "./helper.js";`
* **Never import other modules** directly. Use `getModuleApi("id")` (see below) – it returns `null` when the module is off.
* The window option `props` comes from `openWindow({ …, props })` and is available as `win.props`.

## Helper functions from `/js/app/modules.js`

| Function | Purpose |
|---|---|
| `moduleRequest(path, opts)` | Authenticated backend call, returns JSON |
| `isModuleOn("id")` | Is a module active? |
| `moduleFeature("id", "feature")` | Is a sub-feature on? |
| `getModules()` | List of the active modules |
| `registerModuleApi("id", { … })` | Provide functions to other parts of the frontend (in the `init` script) |
| `getModuleApi("id")` | Get the functions of an active module (otherwise `null`) |
| `openWebsiteEntry({url})` | Example of a core function a module may use optionally |
| `reportModuleCrash(id, where, error, fatal)` | Report an error yourself |

## Settings menu

With `settings_ui` your module gets **its own settings menu** in the modules app (tab *Settings*) –
this keeps the general settings app lean. For simple values, `settings` in `module.json` is enough
(the form is generated automatically). For anything custom (e.g. container control):

```js
export async function renderSettings(root, ctx) {   // ctx = { module, req }
  root.innerHTML = `<button id="x">Restart</button>`;
  root.querySelector("#x").onclick = () => ctx.req("/api/my/module/restart", { method: "POST" });
}
```

Examples from the real code: `src/modules/guacamole/frontend/settings.js` (Docker monitoring with a restart button, manual connection),
`src/modules/recordings/frontend/settings.js`, `src/modules/relay/frontend/settings.js`.

## Start menu entries & favorites

Apps appear automatically in the start menu, in the quick search (Ctrl+K) and in the favorites dialog (`startmenu: false` hides them).
In the `init` script you can add more entries: `addCatalogEntry(id, icon, label)` from `/js/app/startmenu.js`
(example: `src/modules/browser/frontend/index.js`).

## When something crashes

* The `import` fails or the `render` function throws → the window shows the error, the module is disabled,
  a crash report appears in the modules app.
* Errors in click handlers/promises from your files are logged as **non-fatal** (visible under *Crashes*),
  but do not switch the module off.

## Testing

1. Enable the module in the modules app → the entry appears in the start menu.
2. Open the app. 3. Watch the browser's developer console for errors.
4. Add `throw new Error("x")` to `render` on purpose → check the crash behavior.

## Uniform controls (mandatory)

Look and size come exclusively from `/css/ui.css`. Please do **not** set inline styles
for color, size, border or padding on buttons, fields, dropdowns or tabs
(layout like `margin`, `flex`, `width` is allowed).

| Element | Class |
|---|---|
| Standard button | `btn` |
| Main action (save, create) | `btn-primary` |
| Delete / remove / stop | `btn btn-danger` |
| Risky action (restart …) | `btn btn-warn` |
| Without border | `btn btn-ghost` |
| Small icon button in a widget header | `btn-tool` |
| Sizes/states | `btn-sm`, `btn-icon`, `btn-block`, `active` |
| Tabs | `<div class="tab-bar"><button class="tab-btn active">…</button></div>` |
| Compact field/dropdown | `input-sm` |

Text fields, `select`, `textarea`, checkboxes and radios are styled automatically.
Emoji used as icons in labels are replaced by matching SVG icons automatically (`/js/app/icons.js`).

```js
root.innerHTML = `
  <div class="tab-bar"><button class="tab-btn active">Overview</button><button class="tab-btn">Settings</button></div>
  <input type="text" placeholder="Name"> <select><option>A</option></select>
  <button class="btn-primary">Save</button> <button class="btn btn-danger">Delete</button>`;
```
