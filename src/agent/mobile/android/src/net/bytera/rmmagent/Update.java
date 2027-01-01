// Update.java - loads the new version from the RMM server and hands it to Android's installer.
// Android itself checks that it carries the same signature as the installed app.
package net.bytera.rmmagent;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;

import org.json.JSONObject;

import java.io.OutputStream;
import java.security.MessageDigest;

final class Update {
    static final String DONE = "net.bytera.rmmagent.UPDATED";

    static void run(Agent a) {
        a.action("update", "received", "update command received");
        try {
            String base = Link.base(a.get("url")), pin = a.get("pin");
            JSONObject info = new JSONObject(new String(Link.httpGet(base + "/agent-mobile/info", pin), "UTF-8")).optJSONObject("android");
            if (info == null) throw new Exception("The server has no Android agent package");
            if (info.optString("version").equals(Agent.version(a))) { a.action("update", "done", "already up to date (" + Agent.version(a) + ")"); return; }
            byte[] apk = Link.httpGet(base + info.getString("url"), pin);
            if (!Chan.toHex(MessageDigest.getInstance("SHA-256").digest(apk)).equals(info.getString("sha256"))) throw new Exception("The download is damaged");
            PackageInstaller pi = a.getPackageManager().getPackageInstaller();
            PackageInstaller.SessionParams p = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            p.setAppPackageName(a.getPackageName());
            // Android 12+: after the first update through the app itself the next ones need no question.
            if (Build.VERSION.SDK_INT >= 31) try { p.getClass().getMethod("setRequireUserAction", int.class).invoke(p, 2); } catch (Exception ignored) { }
            int id = pi.createSession(p);
            PackageInstaller.Session s = pi.openSession(id);
            OutputStream o = s.openWrite("agent.apk", 0, apk.length);
            o.write(apk);
            s.fsync(o);
            o.close();
            Intent i = new Intent(DONE).setClass(a, Boot.class);
            s.commit(PendingIntent.getBroadcast(a, id, i, Build.VERSION.SDK_INT >= 31 ? Agent.MUTABLE : 0).getIntentSender());
            s.close();
            a.action("update", "launched", "version " + info.optString("version") + " handed to Android's installer");
        } catch (Exception e) {
            a.action("update", "error", e.getMessage() == null ? e.toString() : e.getMessage());
        }
    }

    static void result(Context c, Intent i) {
        Agent a = Agent.me;
        int st = i.getIntExtra(PackageInstaller.EXTRA_STATUS, -1);
        if (a == null) return;
        if (st == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent ask = i.getParcelableExtra(Intent.EXTRA_INTENT);
            a.action("update", "waiting", "Android asks the user on the device to confirm the update");
            if (ask != null) a.ask(Agent.NOTE_UPDATE, ask, T.t("Update available", "Update verfügbar"),
                    T.t("Tap to update the BYTERA RMM Agent.", "Antippen, um den BYTERA RMM Agent zu aktualisieren."));
        } else if (st != PackageInstaller.STATUS_SUCCESS)
            a.action("update", "error", "Android: " + i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
    }
}
