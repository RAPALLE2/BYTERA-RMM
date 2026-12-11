// init.js (module "url-scheme") - wires the bytera:// scheme up at start.
//   * register the module API: getModuleApi("url-scheme").resolve/make/parse/copy
//     (the core search bar and the desktop client use it).
//   * intercept clicks on <a href="bytera://..."> in the whole dashboard.
//   * on load run ?go=bytera://... or #bytera://... once.
import { registerModuleApi } from "/js/app/modules.js";
import { resolveByteraUrl, parseByteraUrl, makeByteraUrl, copyByteraUrl, isByteraUrl } from "./urlscheme.js";

let linkHooked = false;

export function init() {
  registerModuleApi("url-scheme", {
    resolve: resolveByteraUrl,
    parse: parseByteraUrl,
    make: makeByteraUrl,
    copy: copyByteraUrl,
    isUrl: isByteraUrl,
  });

  // Intercept clicks on bytera:// links (once, globally).
  if (!linkHooked) {
    linkHooked = true;
    document.addEventListener("click", (ev) => {
      const a = ev.target?.closest?.("a[href^='bytera://']");
      if (!a) return;
      ev.preventDefault();
      resolveByteraUrl(a.getAttribute("href"));
    });
  }

  // Deep link on load: ?go=bytera://...  or  #bytera://...
  try {
    let target = null;
    const go = new URLSearchParams(location.search).get("go");
    if (isByteraUrl(go)) target = go;
    else {
      const hash = decodeURIComponent((location.hash || "").replace(/^#/, ""));
      if (isByteraUrl(hash)) target = hash;
    }
    if (target) {
      // Remove it from the address so a reload does not trigger it again.
      try {
        const url = new URL(location.href);
        url.searchParams.delete("go");
        if (isByteraUrl(decodeURIComponent((url.hash || "").replace(/^#/, "")))) url.hash = "";
        history.replaceState(null, "", url.toString());
      } catch { /* never mind */ }
      setTimeout(() => resolveByteraUrl(target), 400);
    }
  } catch { /* never mind */ }
}
