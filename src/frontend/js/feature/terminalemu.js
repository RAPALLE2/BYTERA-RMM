// terminalemu.js
// --------------
// REAL terminal emulator for all shell/console windows of the dashboard.
//
// Under the hood runs xterm.js - bundled LOCALLY under /js/vendor/xterm/
// (no CDN, so it keeps working in an isolated LAN without internet).
// So everything a real terminal can do works:
//   * colours: 16/256 colours AND truecolor (htop, ls --color, vim themes ...)
//   * all keys: arrows, Home/End, PageUp/PageDown, F1-F12, Del, Ins,
//     Alt/Ctrl combinations - 1:1 like in a real xterm
//   * MOUSE: clicks, scroll wheel and dragging are reported to programs that
//     request mouse support (htop, mc, tmux, vim :set mouse=a ...)
//   * alternate screen, scrollback, cursor shapes, bracketed paste etc.
//
// Clipboard: select with the mouse; Ctrl+Shift+C copies, Ctrl+V /
// Ctrl+Shift+V pastes (Ctrl+C stays free for SIGINT in the shell).
// If a program took over the mouse (htop, mc ...), select with the
// Shift key PRESSED - exactly like in xterm/gnome-terminal.
//
// The class is a drop-in replacement for the old MiniTerm (same API:
// new Term(host, { onData, onResize }) / write / fit / focus / dispose /
// cols / rows). xterm.js loads asynchronously; until then write() is buffered.
// If xterm.js cannot be loaded (e.g. a half installed update without the
// vendor files), the old MiniTerm steps in automatically - the terminal
// stays usable in any case.

// Colour scheme = the previous MiniTerm colours (Tokyo Night palette).
const THEME = {
  background: "#0b0f14", foreground: "#c0caf5",
  cursor: "#c0caf5", cursorAccent: "#0b0f14",
  selectionBackground: "rgba(122,162,247,.35)",
  black: "#0b0f14", red: "#f7768e", green: "#9ece6a", yellow: "#e0af68",
  blue: "#7aa2f7", magenta: "#bb9af7", cyan: "#7dcfff", white: "#c0caf5",
  brightBlack: "#414868", brightRed: "#ff9e9e", brightGreen: "#b9f27c",
  brightYellow: "#ffc777", brightBlue: "#9fb4ff", brightMagenta: "#d7b9ff",
  brightCyan: "#a4e8ff", brightWhite: "#ffffff",
};

let _libPromise = null;
function _loadLib() {
  if (!_libPromise) {
    _libPromise = (async () => {
      // Include the xterm.js stylesheet once.
      if (!document.getElementById("xterm-vendor-css")) {
        const link = document.createElement("link");
        link.id = "xterm-vendor-css";
        link.rel = "stylesheet";
        link.href = "/js/vendor/xterm/xterm.css";
        document.head.appendChild(link);
      }
      const [x, f] = await Promise.all([
        import("/js/vendor/xterm/xterm.js"),
        import("/js/vendor/xterm/addon-fit.js"),
      ]);
      if (!x?.Terminal || !f?.FitAddon) throw new Error("xterm vendor files incomplete");
      return { Terminal: x.Terminal, FitAddon: f.FitAddon };
    })();
    // Do not freeze a failed load - the next attempt may load again.
    _libPromise.catch(() => { _libPromise = null; });
  }
  return _libPromise;
}

export class Term {
  constructor(host, opts = {}) {
    this.host = host;
    this.onData = opts.onData || (() => {});
    this.onResize = opts.onResize || (() => {});
    this.cols = 80;
    this.rows = 24;
    this._buf = [];          // write() buffer until xterm is ready
    this._dead = false;
    this._wantFocus = false;
    this._term = null;       // xterm.js instance
    this._fitAddon = null;
    this._fallback = null;   // old MiniTerm if xterm cannot be loaded
    this.windows = !!opts.windows;          // remote side is Windows (ConPTY)
    this.winBuild = parseInt(opts.winBuild, 10) || 0;
    // Refit whenever the host element changes size (window maximized,
    // resized, tiled ...). Without this, full-screen programs (htop, the
    // console TUI) kept the size the window had when they started.
    this._ro = null;
    if (typeof ResizeObserver === "function") {
      let raf = 0;
      this._ro = new ResizeObserver(() => {
        if (raf) return;
        raf = requestAnimationFrame(() => { raf = 0; if (!this._dead && host.offsetWidth) this.fit(); });
      });
      try { this._ro.observe(host); } catch { /* never mind */ }
    }
    this._init();
  }

  async _init() {
    let lib = null;
    try {
      lib = await _loadLib();
    } catch (e) {
      console.warn("[terminal] xterm.js cannot be loaded - using the MiniTerm fallback:", e);
    }
    if (this._dead) return;

    if (!lib) {
      // ---- fallback: old built-in MiniTerm ----
      const { MiniTerm } = await import("./miniterm.js");
      if (this._dead) return;
      this._fallback = new MiniTerm(this.host, {
        onData: (d) => this.onData(d),
        onResize: (c, r) => { this.cols = c; this.rows = r; this.onResize(c, r); },
      });
      this.cols = this._fallback.cols;
      this.rows = this._fallback.rows;
      const buf = this._buf; this._buf = null;
      for (const d of buf) this._fallback.write(d);
      if (this._wantFocus) this._fallback.focus();
      return;
    }

    // ---- normal case: xterm.js ----
    const { Terminal, FitAddon } = lib;
    const termOpts = {
      allowProposedApi: true,
      cursorBlink: true,
      scrollback: 8000,
      fontSize: 13,
      fontFamily: "Menlo, Consolas, 'DejaVu Sans Mono', monospace",
      theme: THEME,
      // Line editing: Alt+click puts the cursor at the clicked position of the
      // command line (bash/readline, PowerShell, cmd) - like in a real terminal.
      altClickMovesCursor: true,
      // Alt works as Meta (Alt+B/F/D word jumps in readline, Alt+. last argument).
      macOptionIsMeta: true,
      // Bold text in the bright colour variant, like xterm/gnome-terminal.
      drawBoldTextInBrightColors: true,
      // Shift+wheel scrolls fast through the scrollback.
      fastScrollModifier: "shift",
      // Paste with the right mouse button on a selection-free terminal is
      // NOT enabled - right click stays the browser menu (copy/paste there).
      rightClickSelectsWord: false,
    };
    // Windows ConPTY re-draws lines itself; xterm.js must know that, otherwise
    // wrapped long lines and resizing produce garbled output (PowerShell, cmd).
    if (this.windows) termOpts.windowsPty = { backend: "conpty", buildNumber: this.winBuild || 19045 };
    const term = new Terminal(termOpts);
    this._fitAddon = new FitAddon();
    term.loadAddon(this._fitAddon);
    this.host.style.background = THEME.background;
    term.open(this.host);

    // Ctrl+Shift+C copies the selection (Ctrl+C goes to the shell as SIGINT),
    // Ctrl+Shift+V pastes. Ctrl+V runs via the normal
    // browser paste event that xterm.js handles itself.
    // Clipboard like Windows Terminal / gnome-terminal:
    //   Ctrl+C       with a selection = copy (and clear it), without = SIGINT
    //   Ctrl+Shift+C / Ctrl+Insert = copy
    //   Ctrl+V / Ctrl+Shift+V / Shift+Insert = paste
    // Over plain HTTP the async clipboard API is missing: Ctrl+V still works
    // through the browser's own paste event (xterm.js handles it), so the
    // shortcut is then handed to the browser instead of being swallowed.
    const copySel = () => {
      const sel = term.getSelection();
      if (!sel) return false;
      const done = () => term.clearSelection();
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(sel).then(done, () => {});
      else {
        const ta = document.createElement("textarea");
        ta.value = sel; ta.style.cssText = "position:fixed;left:-9999px;opacity:0";
        document.body.appendChild(ta); ta.select();
        try { document.execCommand("copy"); done(); } catch { /* never mind */ } finally { ta.remove(); term.focus(); }
      }
      return true;
    };
    const asyncPaste = () => {
      if (!(navigator.clipboard?.readText && window.isSecureContext)) return false;
      navigator.clipboard.readText().then((txt) => { if (txt) term.paste(txt); }).catch(() => {});
      return true;
    };
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const k = (ev.key || "").toLowerCase();
      if (ev.ctrlKey && !ev.altKey && k === "c") {
        if (ev.shiftKey || term.hasSelection()) { if (copySel()) { ev.preventDefault(); return false; } }
        return true;                       // Ctrl+C without selection -> SIGINT
      }
      if (ev.ctrlKey && !ev.shiftKey && k === "insert") { if (copySel()) { ev.preventDefault(); return false; } return true; }
      if ((ev.ctrlKey && ev.shiftKey && k === "v") || (ev.shiftKey && !ev.ctrlKey && k === "insert")) {
        if (asyncPaste()) { ev.preventDefault(); return false; }
        return true;
      }
      // Plain Ctrl+V: let the browser fire its paste event (xterm pastes it,
      // with bracketed paste for shells that support it).
      if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && k === "v") return false;
      return true;
    });

    term.onData((d) => this.onData(d));
    // Mouse reports and similar partly come in binary - pass them through 1:1.
    term.onBinary((d) => this.onData(d));
    term.onResize(({ cols, rows }) => {
      this.cols = cols; this.rows = rows;
      this.onResize(cols, rows);
    });

    this._term = term;
    this.fit();
    const buf = this._buf; this._buf = null;
    for (const d of buf) term.write(d);
    if (this._wantFocus) term.focus();
  }

  /** Feed output from the server. */
  write(data) {
    if (this._buf) { this._buf.push(data); return; }
    if (this._fallback) { this._fallback.write(data); return; }
    this._term?.write(data);
  }

  /** Fit the terminal to the size of the host (triggers onResize). */
  fit() {
    if (this._fallback) { try { this._fallback.fit(); } catch { /* never mind */ } return; }
    if (!this._term || !this._fitAddon) return;
    // Skip invisible/0-pixel hosts - otherwise FitAddon computes with NaN.
    if (!this.host.clientWidth || !this.host.clientHeight) return;
    try { this._fitAddon.fit(); } catch { /* never mind */ }
  }

  focus() {
    this._wantFocus = true;
    if (this._fallback) this._fallback.focus();
    else this._term?.focus();
  }

  /** Clear the complete cell content (for replays/logs). */
  clear() {
    if (this._fallback) { this._fallback.write("\x1b[2J\x1b[H"); return; }
    if (this._buf) { this._buf.length = 0; return; }
    this._term?.reset();
  }

  dispose() {
    this._dead = true;
    try { this._ro?.disconnect(); } catch { /* never mind */ }
    try { this._fallback?.dispose(); } catch { /* never mind */ }
    try { this._term?.dispose(); } catch { /* never mind */ }
    this._fallback = null;
    this._term = null;
  }
}

// Drop-in alias: callers that imported `MiniTerm` so far can
// simply change the import path to this file.
export { Term as MiniTerm };
