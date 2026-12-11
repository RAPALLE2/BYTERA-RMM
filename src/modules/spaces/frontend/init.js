// init.js (module "spaces") - runs once per page load
// --------------------------------------------------------
// Provides the spaces functions to other parts
// (getModuleApi("spaces")): explorer tab, images in chat/tickets,
// music in the audio player. Also opens share links (#space-share=<token>).

import { registerModuleApi } from "/js/app/modules.js";
import { renderSpacesBrowser, uploadAttachment, blobUrl, openShareLink, sreq, openSpaceSettings, createSpace } from "./spaces.js";

export function init() {
  registerModuleApi("spaces", { renderSpacesBrowser, uploadAttachment, blobUrl, openShareLink, request: sreq,
                                openSpaceSettings, createSpace });
  const check = () => {
    const m = /space-share=([A-Za-z0-9_-]+)/.exec(location.hash || "");
    if (!m) return;
    history.replaceState(null, "", location.pathname + location.search);
    openShareLink(m[1]);
  };
  check();
  window.addEventListener("hashchange", check);
}
