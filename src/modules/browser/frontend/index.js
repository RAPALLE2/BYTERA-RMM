// Browser module: init script. Runs once after the module has been loaded.
// Provides the functions the core needs (sidebar, dashboard,
// start menu), and adds stored web apps to the start menu.

import { registerModuleApi } from "/js/app/modules.js";
import { addCatalogEntry } from "/js/app/startmenu.js";
import { openWindow } from "/js/app/windowmanager.js";
import { getWebApps, openWebsiteEntry } from "./webbrowser.js";

export function init() {
  registerModuleApi("browser", {
    openWebsiteEntry,
    getWebApps,
    // Open a stored web app ("webapp:<id>") from the start menu.
    openWebApp(appKey) {
      const wa = getWebApps().find((a) => `webapp:${a.id}` === appKey);
      if (wa) openWindow({ key: appKey, appId: "webapp", title: `${wa.icon} ${wa.name}`,
                           props: { url: wa.url, name: wa.name, icon: wa.icon }, w: 1020, h: 720 });
    },
  });
  for (const wa of getWebApps()) addCatalogEntry(`webapp:${wa.id}`, wa.icon, wa.name);
}
