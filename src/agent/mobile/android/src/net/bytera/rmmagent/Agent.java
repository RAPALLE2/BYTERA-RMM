// Agent.java - the agent itself: a foreground service that keeps the connection to the RMM server.
package net.bytera.rmmagent;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public class Agent extends Service implements Link.Host {
    static volatile Agent me;
    static volatile String state = "offline", detail = "";
    static final ArrayDeque<String> LOG = new ArrayDeque<String>();
    static final int NOTE = 1, NOTE_ASK = 2, NOTE_UPDATE = 3;

    final Handler ui = new Handler(Looper.getMainLooper());
    SharedPreferences prefs;
    Link link;
    Work work;
    Facts facts;
    private Thread thread;
    private PowerManager.WakeLock lock;
    private BroadcastReceiver power;
    private ConnectivityManager.NetworkCallback net;
    private volatile boolean console = false;

    // ================================================================ control
    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("agent", MODE_PRIVATE); }

    static boolean enrolled(Context c) { return !prefs(c).getString("url", "").isEmpty(); }

    static void start(Context c) {
        if (!enrolled(c)) return;
        Intent i = new Intent(c, Agent.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) Context.class.getMethod("startForegroundService", Intent.class).invoke(c, i);
            else c.startService(i);
        } catch (Exception e) {
            note("[agent] start refused by Android: " + (e.getCause() == null ? e : e.getCause()));
        }
    }

    /** Forget the server. Id and own key stay, so connecting to the same server again gives the same device. */
    static void forget(Context c) {
        SharedPreferences p = prefs(c);
        String id = p.getString("id", ""), url = p.getString("url", ""), key = p.getString("agent_key", "");
        p.edit().clear().putString("id", id).putString("last_url", url).putString("last_key", key).commit();
        c.stopService(new Intent(c, Agent.class));
        c.stopService(new Intent(c, Screen.class));
    }

    static void note(String line) {
        String s = new java.text.SimpleDateFormat("HH:mm:ss ", java.util.Locale.ROOT).format(new java.util.Date()) + line;
        synchronized (LOG) { LOG.addLast(s); while (LOG.size() > 300) LOG.removeFirst(); }
        android.util.Log.i("BYTERA", line);
        Agent a = me;
        if (a != null && a.console) a.send("agent-console", a.o("data", s + "\r\n"));
    }

    // ================================================================ service
    @Override public IBinder onBind(Intent i) { return null; }

    @Override
    public void onCreate() {
        super.onCreate();
        me = this;
        prefs = prefs(this);
        if (prefs.getString("id", "").isEmpty()) prefs.edit().putString("id", UUID.randomUUID().toString()).apply();
        startForeground(NOTE, notification());
        facts = new Facts(this);
        lock = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "bytera:agent");
        lock.setReferenceCounted(false);
        power = new BroadcastReceiver() { @Override public void onReceive(Context c, Intent i) { awake(); } };
        IntentFilter f = new IntentFilter(Intent.ACTION_POWER_CONNECTED);
        f.addAction(Intent.ACTION_POWER_DISCONNECTED);
        registerReceiver(power, f);
        awake();
    }

    /** On the charger (or if switched on in the app) the processor stays awake, so the device never drops out. */
    void awake() {
        boolean on = prefs.getBoolean("awake", false) || facts.plugged();
        if (on && !lock.isHeld()) lock.acquire();
        else if (!on && lock.isHeld()) lock.release();
    }

    @Override
    public int onStartCommand(Intent i, int flags, int id) {
        if (!enrolled(this)) { stopSelf(); return START_NOT_STICKY; }
        if (link == null) {
            link = new Link(this, version(this));
            work = new Work(link, new Work.Places() { public List<String[]> roots() { return Agent.this.roots(); } }, "/system/bin/sh", getFilesDir());
            thread = new Thread(link, "bytera-link");
            thread.start();
            net = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network n) { Link l = link; if (l != null) l.kick(); }
                @Override public void onLost(Network n) { Link l = link; if (l != null) l.drop(); }
            };
            try {
                ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).registerNetworkCallback(
                        new NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), net);
            } catch (Exception e) { net = null; }
        } else link.kick();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        me = null;
        if (net != null) try { ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(net); } catch (Exception ignored) { }
        try { unregisterReceiver(power); } catch (Exception ignored) { }
        final Link l = link;
        link = null;
        if (l != null) new Thread(new Runnable() { public void run() { l.close(); } }).start();     // no network on the main thread
        if (work != null) work.end();
        sender.shutdown();
        if (lock.isHeld()) lock.release();
        state = "offline"; detail = "";
        super.onDestroy();
    }

    static String version(Context c) {
        try { return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName; } catch (Exception e) { return "0"; }
    }

    private List<String[]> roots() {
        List<String[]> r = new ArrayList<String[]>();
        r.add(new String[]{T.t("Internal storage", "Interner Speicher"), Environment.getExternalStorageDirectory().getPath()});
        for (java.io.File f : getExternalFilesDirs(null)) {
            if (f == null) continue;
            int i = f.getPath().indexOf("/Android/data/");
            String root = i > 0 ? f.getPath().substring(0, i) : f.getPath();
            if (!root.equals(r.get(0)[1])) r.add(new String[]{T.t("SD card", "SD-Karte"), root});
        }
        r.add(new String[]{T.t("Agent app", "Agent-App"), getFilesDir().getPath()});
        return r;
    }

    // ================================================================ notifications
    static final int IMMUTABLE = 0x04000000, MUTABLE = 0x02000000;

    /** Notification builder with a channel (Android 8+; not known to the SDK this is built with). */
    static Notification.Builder builder(Context c, String channel, String name, boolean loud) {
        if (Build.VERSION.SDK_INT >= 26) try {
            Class<?> ch = Class.forName("android.app.NotificationChannel");
            Object x = ch.getConstructor(String.class, CharSequence.class, int.class).newInstance(channel, name, loud ? 4 : 2);
            NotificationManager.class.getMethod("createNotificationChannel", ch).invoke(c.getSystemService(NOTIFICATION_SERVICE), x);
            return Notification.Builder.class.getConstructor(Context.class, String.class).newInstance(c, channel);
        } catch (Exception ignored) { }
        return new Notification.Builder(c).setPriority(loud ? Notification.PRIORITY_MAX : Notification.PRIORITY_LOW);
    }

    private Notification notification() {
        String text = state.equals("connected") ? T.t("Connected to ", "Verbunden mit ") + host()
                : state.equals("waiting") ? T.t("Connecting ...", "Verbinde ...") : T.t("Not connected", "Nicht verbunden");
        return builder(this, "agent", T.t("Connection", "Verbindung"), false)
                .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth).setContentTitle("BYTERA RMM Agent").setContentText(text)
                .setOngoing(true).setShowWhen(false)
                .setContentIntent(PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), IMMUTABLE)).build();
    }

    String host() {
        try { return new java.net.URL(prefs.getString("url", "")).getHost(); } catch (Exception e) { return prefs.getString("url", ""); }
    }

    NotificationManager notes() { return (NotificationManager) getSystemService(NOTIFICATION_SERVICE); }

    /** Bring a window of the app to the front - Android only allows that directly in a few cases, so there is a notification too. */
    void ask(int id, Intent i, String title, String text) {
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent p = PendingIntent.getActivity(this, id, i, PendingIntent.FLAG_UPDATE_CURRENT | IMMUTABLE);
        notes().notify(id, builder(this, "ask", T.t("Requests", "Anfragen"), true).setSmallIcon(android.R.drawable.stat_sys_warning)
                .setContentTitle(title).setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(p).setFullScreenIntent(p, true).setAutoCancel(true).setDefaults(Notification.DEFAULT_ALL).build());
        Touch t = Touch.me;                                            // an accessibility service may open windows
        if (t != null || MainActivity.visible)
            try { if (t != null) t.startActivity(i); else startActivity(i); } catch (Exception ignored) { }
    }

    // ================================================================ Link.Host
    @Override public String get(String k) { return prefs.getString(k, ""); }
    @Override public void put(String k, String v) { prefs.edit().putString(k, v).commit(); }
    @Override public JSONObject register() throws Exception { return facts.register(); }
    @Override public JSONObject metrics() throws Exception { return facts.metrics(); }
    @Override public void log(String line) { note(line); }

    @Override
    public void state(String s, String d) {
        if (s.equals(state) && d.equals(detail)) return;
        state = s; detail = d;
        ui.post(new Runnable() { public void run() {
            if (me != Agent.this) return;
            notes().notify(NOTE, notification());
            MainActivity.refresh();
        } });
    }

    JSONObject o(Object... kv) {
        JSONObject r = new JSONObject();
        try {
            r.put("id", get("id"));
            for (int i = 0; i + 1 < kv.length; i += 2) r.put((String) kv[i], kv[i + 1]);
        } catch (Exception ignored) { }
        return r;
    }

    private final java.util.concurrent.ExecutorService sender = java.util.concurrent.Executors.newSingleThreadExecutor();

    /** Android forbids network access on the main thread, so everything goes through one sending thread (keeps the order). */
    void send(final String event, final JSONObject d) {
        try { sender.execute(new Runnable() { public void run() { Link l = link; if (l != null) l.emit(event, d); } }); }
        catch (java.util.concurrent.RejectedExecutionException ignored) { }
    }

    /** Drop the connection and connect again at once. */
    void reconnect() {
        final Link l = link;
        if (l != null) new Thread(new Runnable() { public void run() { l.drop(); l.kick(); } }).start();
    }

    void action(String kind, String stage, String text) {
        send("agent-action-log", o("kind", kind, "stage", stage, "detail", text, "agent_version", version(this)));
    }

    @Override
    public void event(final String ev, final JSONObject d) {
        if (ev.equals("screen-input")) { Touch.input(d); return; }
        if (ev.startsWith("screen-")) { ui.post(new Runnable() { public void run() { Screen.event(Agent.this, ev, d); } }); return; }
        if (ev.equals("geo-locate")) { new Thread(new Runnable() { public void run() { send("geo-result", facts.locate(d)); } }).start(); return; }
        if (ev.equals("agent-console-open")) {
            StringBuilder s = new StringBuilder();
            synchronized (LOG) { for (String x : LOG) s.append(x).append("\r\n"); }
            console = true;
            send("agent-console-history", o("data", s.toString()));
        } else if (ev.equals("agent-console-close")) console = false;
        else if (ev.equals("update-agent")) new Thread(new Runnable() { public void run() { Update.run(Agent.this); } }).start();
        else if (ev.equals("uninstall-agent")) {
            action("uninstall", "launched", "Connection removed. Android asks the user to confirm removing the app itself.");
            ui.postDelayed(new Runnable() { public void run() {
                ask(NOTE_UPDATE, new Intent(Intent.ACTION_DELETE, android.net.Uri.parse("package:" + getPackageName())),
                        T.t("Remove the agent app?", "Agent-App entfernen?"),
                        T.t("The administrator has removed this device. The app is no longer needed.",
                                "Der Administrator hat dieses Gerät entfernt. Die App wird nicht mehr gebraucht."));
                forget(Agent.this);
                MainActivity.refresh();
            } }, 1500);
        } else work.event(ev, d);
    }
}
