// autosave.js
// -----------
// Autosave for the text editors (Explorer file editor, Source, Spaces):
//   const as = attachAutosave(textarea, { save: async (text) => {...}, mount: el });
//   as.setBaseline(text)   after loading a file (= "saved" state)
//   await as.flush()       save pending changes now (before switching/closing)
//   as.isDirty()           unsaved changes?
//   as.setActive(false)    read-only / binary content: never save
//   as.destroy()           remove listeners
//
// The switch "Autosave" (shown in `mount`) is remembered per browser
// (localStorage "bytera-autosave", default ON). With autosave on, changes are
// written ~1.5 s after the last keystroke; Ctrl+S always saves immediately.
// The status next to the switch shows: unsaved / saving / saved hh:mm / failed.

const LS_KEY = "bytera-autosave";

export function autosaveEnabled() {
  try { return localStorage.getItem(LS_KEY) !== "0"; } catch { return true; }
}
function setAutosaveEnabled(on) {
  try { localStorage.setItem(LS_KEY, on ? "1" : "0"); } catch { /* ignore */ }
  try { window.dispatchEvent(new CustomEvent("autosave-changed", { detail: { on } })); } catch { /* ignore */ }
}

export function attachAutosave(textarea, { save, mount = null, delay = 1500 } = {}) {
  let baseline = textarea.value;
  let active = true;
  let timer = null;
  let saving = null;          // promise of the running save
  let again = false;          // changes arrived while saving
  let retryTimer = null;
  let destroyed = false;

  // --- UI: switch + status ---
  const box = document.createElement("span");
  box.className = "autosave-box";
  box.innerHTML = `<label class="autosave-toggle" title="Save automatically shortly after typing (Ctrl+S saves immediately)">
      <input type="checkbox" /> <span>Autosave</span></label>
    <span class="autosave-state"></span>`;
  const chk = box.querySelector("input");
  const stateEl = box.querySelector(".autosave-state");
  chk.checked = autosaveEnabled();
  if (mount) mount.prepend(box);

  const setState = (txt, kind = "") => {
    stateEl.textContent = txt;
    stateEl.dataset.kind = kind;
  };
  const isDirty = () => active && textarea.value !== baseline;
  const refresh = () => {
    if (!active) { setState(""); return; }
    if (saving) return;
    if (isDirty()) setState("● Unsaved changes", "dirty");
    else if (!stateEl.dataset.kind || stateEl.dataset.kind === "dirty") setState("");
  };

  async function doSave() {
    clearTimeout(timer); timer = null;
    clearTimeout(retryTimer); retryTimer = null;
    if (!active || destroyed) return true;
    if (saving) { again = true; return saving; }
    const text = textarea.value;
    if (text === baseline) { refresh(); return true; }
    setState("Saving…", "saving");
    saving = (async () => {
      try {
        await save(text);
        baseline = text;
        const tm = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        setState(`✓ Saved ${tm}`, "ok");
        return true;
      } catch (e) {
        setState("⚠ Save failed", "err");
        stateEl.title = String(e?.message || e || "");
        // one automatic retry while autosave is on
        if (chk.checked && !destroyed) retryTimer = setTimeout(() => { if (isDirty()) doSave(); }, 5000);
        return false;
      } finally {
        saving = null;
      }
    })();
    const ok = await saving;
    if (again) { again = false; if (isDirty()) return doSave(); }
    if (ok) refresh();
    return ok;
  }

  const onInput = () => {
    if (!active) return;
    refresh();
    if (chk.checked) {
      clearTimeout(timer);
      timer = setTimeout(doSave, delay);
    }
  };
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      e.stopPropagation();
      doSave();
    }
  };
  const onToggle = () => {
    setAutosaveEnabled(chk.checked);
    if (chk.checked && isDirty()) doSave();
  };
  // Editor removed from the page (tab/window closed) and nothing pending:
  // drop the window listeners (no leaks, no stale "unsaved" prompt).
  const gone = () => {
    if (textarea.isConnected || timer || saving) return false;
    api.destroy();
    return true;
  };
  const onGlobalToggle = (e) => { if (gone()) return; if (chk.checked !== !!e.detail?.on) chk.checked = !!e.detail?.on; };
  const onUnload = (e) => { if (gone()) return; if (isDirty()) { e.preventDefault(); e.returnValue = ""; } };

  textarea.addEventListener("input", onInput);
  textarea.addEventListener("keydown", onKey);
  chk.addEventListener("change", onToggle);
  window.addEventListener("autosave-changed", onGlobalToggle);
  window.addEventListener("beforeunload", onUnload);

  const api = {
    el: box,
    isDirty,
    enabled: () => chk.checked,
    setBaseline(text) {
      clearTimeout(timer); timer = null;
      clearTimeout(retryTimer); retryTimer = null;
      baseline = text ?? textarea.value;
      stateEl.title = "";
      setState("");
    },
    setActive(on) {
      active = !!on;
      box.style.display = active ? "" : "none";
      if (!active) { clearTimeout(timer); timer = null; setState(""); }
    },
    flush: () => doSave(),
    destroy() {
      destroyed = true;
      clearTimeout(timer); clearTimeout(retryTimer);
      textarea.removeEventListener("input", onInput);
      textarea.removeEventListener("keydown", onKey);
      chk.removeEventListener("change", onToggle);
      window.removeEventListener("autosave-changed", onGlobalToggle);
      window.removeEventListener("beforeunload", onUnload);
      box.remove();
    },
  };
  return api;
}
