// MainActivity.java - connect this device, see the state, grant the permissions.
package net.bytera.rmmagent;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ComponentName;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

public class MainActivity extends Activity {
    static volatile boolean visible = false;
    private static MainActivity me;
    private static final int BG = 0xff0c1420, CARD = 0xff141d2b, TEXT = 0xffdbe4f0, SUB = 0xff8fa3bd, OK = 0xff2dd4bf, BAD = 0xffe0af68;
    private LinearLayout box;

    static void refresh() {
        final MainActivity m = me;
        if (m != null) m.runOnUiThread(new Runnable() { public void run() { if (visible) m.draw(); } });
    }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        me = this;
        ScrollView s = new ScrollView(this);
        s.setBackgroundColor(BG);
        s.setFillViewport(true);
        box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(18), dp(24), dp(18), dp(24));
        s.addView(box);
        s.setFitsSystemWindows(true);
        setContentView(s);
        if (b == null) link(getIntent());
    }

    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); setIntent(i); link(i); }
    @Override protected void onResume() { super.onResume(); visible = true; if (Agent.me == null) Agent.start(this); draw(); }
    @Override protected void onPause() { visible = false; super.onPause(); }
    @Override protected void onDestroy() { if (me == this) me = null; super.onDestroy(); }
    @Override public void onRequestPermissionsResult(int r, String[] p, int[] g) { draw(); }

    // ================================================================ look
    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    private TextView text(LinearLayout to, String s, int size, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(color);
        if (bold) t.setTypeface(null, android.graphics.Typeface.BOLD);
        t.setPadding(0, dp(3), 0, dp(3));
        to.addView(t);
        return t;
    }

    private Button button(LinearLayout to, String s, boolean main, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(s);
        b.setAllCaps(false);
        b.setTextSize(15);
        b.setTextColor(main ? BG : TEXT);
        GradientDrawable g = new GradientDrawable();
        g.setCornerRadius(dp(9));
        g.setColor(main ? OK : 0xff243043);
        b.setBackground(g);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(46));
        p.topMargin = dp(10);
        b.setOnClickListener(l);
        to.addView(b, p);
        return b;
    }

    private LinearLayout card() {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(16), dp(13), dp(16), dp(15));
        GradientDrawable g = new GradientDrawable();
        g.setCornerRadius(dp(12));
        g.setColor(CARD);
        c.setBackground(g);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        p.topMargin = dp(14);
        box.addView(c, p);
        return c;
    }

    private void draw() {
        box.removeAllViews();
        LinearLayout head = new LinearLayout(this);
        head.setGravity(Gravity.CENTER_VERTICAL);
        ImageView icon = new ImageView(this);
        icon.setImageDrawable(getApplicationInfo().loadIcon(getPackageManager()));
        head.addView(icon, dp(44), dp(44));
        TextView title = new TextView(this);
        title.setText("BYTERA RMM Agent");
        title.setTextSize(20);
        title.setTextColor(TEXT);
        title.setPadding(dp(12), 0, 0, 0);
        head.addView(title);
        box.addView(head);
        if (!Agent.enrolled(this)) { connect(); return; }

        final Agent a = Agent.me;
        LinearLayout c = card();
        boolean on = Agent.state.equals("connected");
        text(c, on ? T.t("Connected", "Verbunden") : Agent.state.equals("waiting") ? T.t("Connecting ...", "Verbinde ...") : T.t("Not connected", "Nicht verbunden"),
                17, on ? OK : BAD, true);
        text(c, T.t("Server: ", "Server: ") + Agent.prefs(this).getString("url", ""), 14, SUB, false);
        text(c, T.t("This device: ", "Dieses Gerät: ") + new Facts(this).name() + " · Version " + Agent.version(this), 14, SUB, false);
        if (!on && !Agent.detail.isEmpty()) text(c, Agent.detail, 13, BAD, false);
        if (Screen.me != null) {
            text(c, T.t("The screen is being shared with ", "Der Bildschirm wird übertragen an ") + Screen.who, 14, BAD, true);
            button(c, T.t("End remote screen", "Fernzugriff beenden"), true, new View.OnClickListener() { public void onClick(View v) {
                startService(new Intent(MainActivity.this, Screen.class).setAction("stop"));
            } });
        }

        LinearLayout p = card();
        text(p, T.t("Permissions", "Berechtigungen"), 16, TEXT, true);
        text(p, T.t("All optional. Without them, only that function is missing.", "Alle freiwillig. Ohne sie fehlt nur die jeweilige Funktion."), 13, SUB, false);
        if (Build.VERSION.SDK_INT >= 33) row(p, T.t("Notifications", "Benachrichtigungen"), T.t("shows requests for the remote screen", "zeigt Anfragen für den Fernzugriff"),
                has("android.permission.POST_NOTIFICATIONS"), new Runnable() { public void run() { requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1); } });
        row(p, T.t("Run in the background", "Im Hintergrund laufen"), T.t("Android does not put the agent to sleep", "Android legt den Agenten nicht schlafen"),
                ((PowerManager) getSystemService(POWER_SERVICE)).isIgnoringBatteryOptimizations(getPackageName()), new Runnable() { public void run() {
                    open(new Intent("android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS", Uri.parse("package:" + getPackageName())), new Intent("android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS")); } });
        row(p, T.t("Remote control", "Fernsteuerung"), T.t("accessibility service: tap and type during a confirmed session", "Bedienungshilfe: tippen und schreiben während einer bestätigten Sitzung"),
                Touch.me != null, new Runnable() { public void run() { touch(); } });
        row(p, T.t("Files", "Dateien"), T.t("the administrator can open and change files", "der Administrator kann Dateien öffnen und ändern"), files(), new Runnable() { public void run() {
            if (Build.VERSION.SDK_INT >= 30) open(new Intent("android.settings.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION", Uri.parse("package:" + getPackageName())), new Intent("android.settings.MANAGE_ALL_FILES_ACCESS_PERMISSION"));
            else requestPermissions(new String[]{"android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE"}, 2);
        } });
        row(p, T.t("Location", "Standort"), T.t("position on the map in the dashboard", "Position auf der Karte im Dashboard"), Facts.mayLocate(this), new Runnable() { public void run() {
            requestPermissions(new String[]{"android.permission.ACCESS_FINE_LOCATION", "android.permission.ACCESS_COARSE_LOCATION"}, 3); } });
        final boolean awake = Agent.prefs(this).getBoolean("awake", false);
        row(p, T.t("Always reachable", "Immer erreichbar"), T.t("also with the screen off; uses more battery", "auch bei ausgeschaltetem Bildschirm; braucht mehr Akku"), awake, new Runnable() { public void run() {
            Agent.prefs(MainActivity.this).edit().putBoolean("awake", !awake).apply();
            if (Agent.me != null) Agent.me.awake();
            draw();
        } });

        LinearLayout e = card();
        button(e, T.t("Connect again", "Neu verbinden"), false, new View.OnClickListener() { public void onClick(View v) {
            if (a != null && a.link != null) a.reconnect(); else Agent.start(MainActivity.this); } });
        button(e, T.t("Show log", "Protokoll anzeigen"), false, new View.OnClickListener() { public void onClick(View v) {
            StringBuilder s = new StringBuilder();
            synchronized (Agent.LOG) { for (String x : Agent.LOG) s.append(x).append('\n'); }
            new AlertDialog.Builder(MainActivity.this).setTitle(T.t("Log", "Protokoll")).setMessage(s.length() == 0 ? "-" : s).setPositiveButton("OK", null).show(); } });
        button(e, T.t("Disconnect this device", "Dieses Gerät trennen"), false, new View.OnClickListener() { public void onClick(View v) {
            new AlertDialog.Builder(MainActivity.this).setTitle(T.t("Disconnect?", "Trennen?"))
                    .setMessage(T.t("The administrator can no longer see or manage this device.", "Der Administrator sieht und verwaltet dieses Gerät dann nicht mehr."))
                    .setNegativeButton(T.t("Cancel", "Abbrechen"), null)
                    .setPositiveButton(T.t("Disconnect", "Trennen"), new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) { Agent.forget(MainActivity.this); draw(); } }).show(); } });
    }

    private void row(LinearLayout to, String name, String why, boolean on, final Runnable r) {
        LinearLayout l = new LinearLayout(this);
        l.setGravity(Gravity.CENTER_VERTICAL);
        l.setPadding(0, dp(9), 0, dp(9));
        TextView dot = new TextView(this);
        dot.setText(on ? "✓" : "○");
        dot.setTextSize(19);
        dot.setTextColor(on ? OK : BAD);
        l.addView(dot, dp(30), ViewGroup.LayoutParams.WRAP_CONTENT);
        LinearLayout t = new LinearLayout(this);
        t.setOrientation(LinearLayout.VERTICAL);
        TextView n = text(t, name, 15, TEXT, false), w = text(t, why, 12, SUB, false);
        n.setPadding(0, 0, 0, 0);
        w.setPadding(0, 0, 0, 0);
        l.addView(t);
        l.setContentDescription(name + (on ? T.t(": on", ": an") : T.t(": off", ": aus")));
        l.setOnClickListener(new View.OnClickListener() { public void onClick(View v) { r.run(); } });
        to.addView(l);
    }

    // ================================================================ permissions
    private boolean has(String p) { return checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED; }

    private boolean files() {
        if (Build.VERSION.SDK_INT >= 30) try { return (Boolean) Environment.class.getMethod("isExternalStorageManager").invoke(null); } catch (Exception e) { return false; }
        return has("android.permission.WRITE_EXTERNAL_STORAGE");
    }

    private void open(Intent... tries) {
        for (Intent i : tries) try { startActivity(i); return; } catch (Exception ignored) { }
        try { startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))); } catch (Exception ignored) { }
    }

    private void touch() {
        String s = T.t("On the next page: Installed apps (or Downloaded apps) > BYTERA RMM Agent > switch on.\n\nThe administrator can then operate the device, but only during a session that you confirmed.",
                "Auf der nächsten Seite: Installierte Apps (oder Heruntergeladene Apps) > BYTERA RMM Agent > einschalten.\n\nDer Administrator kann das Gerät dann bedienen, aber nur während einer Sitzung, die du bestätigt hast.");
        if (Build.VERSION.SDK_INT >= 33) s += T.t("\n\nIf Android says \"Restricted setting\": open the app info, tap the three dots at the top right, \"Allow restricted settings\", then try again.",
                "\n\nMeldet Android \"Eingeschränkte Einstellung\": App-Info öffnen, oben rechts auf die drei Punkte, \"Eingeschränkte Einstellungen zulassen\", dann erneut versuchen.");
        AlertDialog.Builder b = new AlertDialog.Builder(this).setTitle(T.t("Remote control", "Fernsteuerung")).setMessage(s)
                .setNegativeButton(T.t("Cancel", "Abbrechen"), null)
                .setPositiveButton(T.t("Open settings", "Einstellungen öffnen"), new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) { open(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)); } });
        if (Build.VERSION.SDK_INT >= 33) b.setNeutralButton(T.t("App info", "App-Info"), new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) { open(); } });
        b.show();
    }

    // ================================================================ connect
    private void connect() {
        LinearLayout c = card();
        text(c, T.t("Connect this device", "Dieses Gerät verbinden"), 17, TEXT, true);
        text(c, T.t("Open the invitation link from your administrator on this device and tap \"Connect this device\" there. Or paste the link here:",
                "Öffne den Einladungslink deines Administrators auf diesem Gerät und tippe dort auf \"Dieses Gerät verbinden\". Oder füge den Link hier ein:"), 14, SUB, false);
        final EditText e = new EditText(this);
        e.setHint("https://rmm.example.com/enroll/...");
        e.setHintTextColor(0xff5b6b82);
        e.setTextColor(TEXT);
        e.setTextSize(15);
        e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        c.addView(e);
        button(c, T.t("Continue", "Weiter"), true, new View.OnClickListener() { public void onClick(View v) { enroll(e.getText().toString()); } });
    }

    /** bytera-agent://enroll?u=<server address>&t=<token> */
    private void link(Intent i) {
        Uri u = i == null ? null : i.getData();
        if (u == null || !"bytera-agent".equals(u.getScheme())) return;
        String base = u.getQueryParameter("u"), t = u.getQueryParameter("t");
        if (base != null && t != null) enroll(Link.base(base) + "/enroll/" + t);
    }

    private void enroll(String s) {
        String x = s.trim();
        if (!x.contains("://")) x = "https://" + x;
        int i = x.indexOf("/enroll/");
        final String base = i > 0 ? x.substring(0, i) : "", token = i > 0 ? x.substring(i + 8).replaceAll("[/?#].*", "") : "";
        if (!base.matches("https?://.+") || !token.matches("[A-Za-z0-9_-]{8,}")) {
            say(T.t("This is not an invitation link. It looks like https://server/enroll/...", "Das ist kein Einladungslink. Er sieht so aus: https://server/enroll/..."));
            return;
        }
        new Thread(new Runnable() { public void run() {
            try {
                final JSONObject o = new JSONObject(new String(Link.httpGet(base + "/enroll/" + token + "/mobile.json", ""), "UTF-8"));
                runOnUiThread(new Runnable() { public void run() { confirm(o); } });
            } catch (final Exception e) {
                runOnUiThread(new Runnable() { public void run() { say(T.t("Not possible: ", "Nicht möglich: ") + (e.getMessage() == null ? e.toString() : e.getMessage())); } });
            }
        } }).start();
    }

    private void say(String s) { if (!isFinishing()) new AlertDialog.Builder(this).setMessage(s).setPositiveButton("OK", null).show(); }

    private void confirm(final JSONObject o) {
        if (isFinishing()) return;
        String url = o.optString("url");
        boolean other = Agent.enrolled(this) && !Agent.prefs(this).getString("url", "").equals(url);
        new AlertDialog.Builder(this).setTitle(T.t("Connect this device?", "Dieses Gerät verbinden?"))
                .setMessage((other ? T.t("The connection to the previous server ends.\n\n", "Die Verbindung zum bisherigen Server endet.\n\n") : "")
                        + T.t("Server: " + url + "\n\nThe administrator of this server then sees model, system, battery, storage and network data, and can run commands with the rights of this app. "
                                + "Files, location and remote control only if you allow them here. The remote screen has to be confirmed by you every time.\n\nOnly continue if you know the administrator.",
                        "Server: " + url + "\n\nDer Administrator dieses Servers sieht dann Modell, System, Akku, Speicher und Netzwerkdaten und kann Befehle mit den Rechten dieser App ausführen. "
                                + "Dateien, Standort und Fernsteuerung nur, wenn du sie hier erlaubst. Den Fernbildschirm musst du jedes Mal bestätigen.\n\nFahre nur fort, wenn du den Administrator kennst."))
                .setNegativeButton(T.t("Cancel", "Abbrechen"), null)
                .setPositiveButton(T.t("Connect", "Verbinden"), new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) {
                    if (Agent.enrolled(MainActivity.this)) Agent.forget(MainActivity.this);
                    android.content.SharedPreferences p = Agent.prefs(MainActivity.this);
                    String base = Link.base(o.optString("url"));
                    p.edit().putString("agent_key", base.equals(p.getString("last_url", "")) ? p.getString("last_key", "") : "").putString("url", base).putString("token", o.optString("token"))
                            .putString("key", o.optString("key")).putString("pin", o.optString("pin")).putString("tls_port", String.valueOf(o.optInt("tls_port")))
                            .putString("enroll", o.optString("enroll")).commit();
                    box.postDelayed(new Runnable() { public void run() {                      // a previous service ends first
                        Agent.start(MainActivity.this);
                        if (Build.VERSION.SDK_INT >= 33 && !has("android.permission.POST_NOTIFICATIONS")) requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1);
                        draw();
                    } }, 400);
                } }).show();
    }
}
