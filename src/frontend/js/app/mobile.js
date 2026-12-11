// mobile.js
// ---------
// Controls the phone/portrait mode. Purely additive:
// - sets html.is-mobile via matchMedia (same condition as mobile.css)
// - the ☰ button in the top bar opens the sidebar as an off-canvas drawer
// - backdrop / selection in the tree / Escape / back gesture closes the drawer
// - windows are always full screen on mobile via CSS (mobile.css),
//   here it is only made sure that a newly focused window
//   does not stay minimized "invisibly".
// - On-screen keyboard: the focused input field is scrolled into view.
//
// NO changes to windowmanager/sidebar needed — the desktop stays 1:1.

const MQ = window.matchMedia(
  "(max-width: 900px), ((pointer: coarse) and (orientation: portrait))"
);

function isMobile() { return MQ.matches; }

function applyModeClass() {
  document.documentElement.classList.toggle("is-mobile", isMobile());
  if (!isMobile()) closeDrawer(); // when switching to desktop: drawer state gone
}

// ------------------------------------------------------------
// Open/close the drawer (sidebar)
// ------------------------------------------------------------
const el = {
  get sidebar()  { return document.getElementById("sidebar"); },
  get backdrop() { return document.getElementById("sidebar-backdrop"); },
  get btn()      { return document.getElementById("mobile-sidebar-btn"); },
};

function openDrawer() {
  if (!isMobile()) return;
  el.sidebar?.classList.add("mobile-open");
  el.backdrop?.classList.add("visible");
  // The phone's back gesture should close the drawer first instead of leaving the page
  try { history.pushState({ rmmDrawer: true }, ""); _pushedState = true; } catch (_) {}
}

let _pushedState = false;
function closeDrawer(fromPopstate = false) {
  const wasOpen = el.sidebar?.classList.contains("mobile-open");
  el.sidebar?.classList.remove("mobile-open");
  el.backdrop?.classList.remove("visible");
  if (wasOpen && _pushedState && !fromPopstate) {
    _pushedState = false;
    try { history.back(); } catch (_) {}
  } else if (fromPopstate) {
    _pushedState = false;
  }
}

function toggleDrawer() {
  el.sidebar?.classList.contains("mobile-open") ? closeDrawer() : openDrawer();
}

// ------------------------------------------------------------
// Init
// ------------------------------------------------------------
function init() {
  applyModeClass();
  MQ.addEventListener?.("change", applyModeClass);
  window.addEventListener("orientationchange", () => setTimeout(applyModeClass, 60));

  el.btn?.addEventListener("click", toggleDrawer);
  el.backdrop?.addEventListener("click", () => closeDrawer());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });
  window.addEventListener("popstate", (e) => {
    if (el.sidebar?.classList.contains("mobile-open")) closeDrawer(true);
  });

  // Selection in the tree => drawer closed. Delegated so that it also applies to
  // tree entries loaded later via JS. Expanding/collapsing (caret/expander) and
  // header buttons leave the drawer open.
  el.sidebar?.addEventListener("click", (e) => {
    if (!isMobile()) return;
    const t = e.target;
    if (t.closest(".sidebar-header")) return;                 // ⚙️ / « stay open
    if (t.closest(".tree-caret, .caret, .expander, .fav-caret, .sidebar-fav-header")) return;
    // Navigation targets: dashboard entry, clients, favourites, tenants/locations
    if (t.closest("[data-nav], .tree-client, .tree-node, .fav-item, .sidebar-nav-item")) {
      // small delay so that the click handler of the sidebar fires first
      setTimeout(() => closeDrawer(), 120);
    }
  });

  // "+ Add client" opens a window => drawer closed
  document.getElementById("btn-add-client")
    ?.addEventListener("click", () => setTimeout(() => closeDrawer(), 120));

  // ----------------------------------------------------------
  // On-screen keyboard: keep the focused field visible
  // ----------------------------------------------------------
  if (window.visualViewport) {
    let t = null;
    window.visualViewport.addEventListener("resize", () => {
      if (!isMobile()) return;
      clearTimeout(t);
      t = setTimeout(() => {
        const a = document.activeElement;
        if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA")) {
          a.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      }, 120);
    });
  }

  // ----------------------------------------------------------
  // Option bars in windows (terminal/VNC/Guacamole): the ⚙️ toggle
  // at the top left folds ALL options of the window in/out (class
  // "opts-open" on the window, mobile.css does the rest). Delegated so that it
  // applies to every window (also those opened later).
  // ----------------------------------------------------------
  document.addEventListener("click", (e) => {
    const btn = e.target.closest(".bar-opts-toggle");
    if (!btn) return;
    btn.closest(".rmm-window")?.classList.toggle("opts-open");
  });

  // ----------------------------------------------------------
  // On-screen keyboard = maximum space: as soon as an input field in the
  // app is focused, hide top bar/taskbar/sidebar (html.kbd-open,
  // mobile.css does the rest). Show them again when leaving.
  // ----------------------------------------------------------
  // Only fields that really open the on-screen keyboard - checkboxes, radios,
  // sliders etc. NOT (otherwise the bars disappeared when tapping them).
  const NO_KBD = new Set(["checkbox", "radio", "range", "color", "file", "button", "submit", "reset", "image"]);
  const isEditable = (el) => el && (
    (el.tagName === "INPUT" && !NO_KBD.has((el.type || "").toLowerCase())) ||
    el.tagName === "TEXTAREA" || el.isContentEditable ||
    el.closest?.(".xterm")   // xterm.js terminals catch the keyboard via a hidden textarea
  );
  // The on-screen keyboard only comes when the USER tapped the field.
  // If an app sets the focus by itself (e.g. a restored terminal
  // or task manager window with autofocus), the phone opens NO keyboard -
  // previously all bars including the four buttons still disappeared then, and
  // you only got back to the controls after a tap into nowhere.
  let lastUserTap = 0;
  for (const ev of ["pointerdown", "touchstart", "keydown"]) {
    document.addEventListener(ev, () => { lastUserTap = Date.now(); }, { capture: true, passive: true });
  }
  document.addEventListener("focusin", (e) => {
    if (!isMobile()) return;
    if (!e.target.closest?.("#app")) return;        // login etc. untouched
    if (!isEditable(e.target)) return;
    if (Date.now() - lastUserTap > 1200) return;    // the focus did not come from the user
    closeDrawer();
    document.documentElement.classList.add("kbd-open");
  });
  document.addEventListener("focusout", () => {
    if (!isMobile()) return;
    // small delay: do not let a focus change between two fields flicker
    setTimeout(() => {
      if (!isEditable(document.activeElement)) {
        document.documentElement.classList.remove("kbd-open");
      }
    }, 150);
  });
  // Safety net + viewport fix: --vvh = height of the VISIBLE area
  // (without keyboard). mobile.css sets the app in kbd-open mode exactly to
  // this height -> nothing is pushed out of view at the top any more, the
  // prompt stays visible. Additionally the scroll offset that
  // the browser creates when opening the keyboard is reset at once.
  if (window.visualViewport) {
    const vv = window.visualViewport;
    let lastH = vv.height;
    const applyVvh = () => {
      document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
      if (document.documentElement.classList.contains("kbd-open")) {
        // Neutralize the browser offset (offsetTop/pageYOffset)
        if (window.scrollY || vv.offsetTop) window.scrollTo(0, 0);
      }
    };
    vv.addEventListener("resize", () => {
      applyVvh();
      const h = vv.height;
      if (h > lastH + 80 && !isEditable(document.activeElement)) {
        document.documentElement.classList.remove("kbd-open");
      }
      lastH = h;
    });
    vv.addEventListener("scroll", applyVvh);
    applyVvh();
  }

  // ----------------------------------------------------------
  // Prevent double-tap zoom on buttons/title bars
  // (pinch zoom stays allowed — accessibility)
  // ----------------------------------------------------------
  let lastTouch = 0;
  document.addEventListener("touchend", (e) => {
    if (!isMobile()) return;
    if (!e.target.closest("button, .rmm-window-titlebar, .taskbar")) return;
    const now = Date.now();
    if (now - lastTouch < 320) e.preventDefault();
    lastTouch = now;
  }, { passive: false });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
