// Screen.java - remote screen. Android asks the person at the device before EVERY session; there is no way around that.
package net.bytera.rmmagent;

import android.app.Activity;
import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.graphics.Point;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.IBinder;
import android.view.Display;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

public class Screen extends Service {
    static volatile Screen me;
    static volatile int quality = 60, fps = 15, width = 0, inFlight = 0;
    static volatile long ackAt = 0;
    static volatile boolean force = false;
    static volatile int epoch = 0;                         // counts requests: a late answer to an old one is ignored
    static volatile boolean waiting = false;
    static String who = "";

    private MediaProjection projection;
    private volatile boolean on = false;

    // ================================================================ requests of the dashboard
    static void event(final Agent a, String ev, JSONObject d) {
        if (ev.equals("screen-users")) a.send(ev, a.o("users", new JSONArray(), "multi", false, "platform", "Android"));
        else if (ev.equals("screen-start")) {
            config(d);
            if (Build.VERSION.SDK_INT < 21) return;
            stop(a);
            final int my = ++epoch;
            waiting = true;
            who = d.optString("requested_by");
            a.send("screen-mode", a.o("mode", "consent", "reason", "Waiting for confirmation on the device", "code", "agent_mode_consent"));
            Intent i = new Intent(a, Consent.class).putExtra("epoch", my).putExtra("ask", d.optBoolean("require_consent", true));
            a.ask(Agent.NOTE_ASK, i, T.t("Remote screen requested", "Fernzugriff angefragt"),
                    T.t(who + " wants to see this screen. Tap to answer.", who + " möchte diesen Bildschirm sehen. Zum Antworten antippen."));
            a.ui.postDelayed(new Runnable() { public void run() { if (waiting && epoch == my) denied(my); } }, 60000);
        } else if (ev.equals("screen-stop")) { epoch++; waiting = false; a.notes().cancel(Agent.NOTE_ASK); Consent.close(); stop(a); }
        else if (ev.equals("screen-config")) config(d);
        else if (ev.equals("screen-refresh")) {
            force = true;
            inFlight = 0;
            if (me == null && !waiting) a.send("screen-status", a.o("state", "stopped", "code", "agent_screen_stopped"));
        } else if (ev.equals("screen-clipboard-get")) {
            // Android only shows the clipboard to the app in the foreground.
            CharSequence t = null;
            try {
                ClipData c = ((ClipboardManager) a.getSystemService(CLIPBOARD_SERVICE)).getPrimaryClip();
                if (c != null && c.getItemCount() > 0) t = c.getItemAt(0).coerceToText(a);
            } catch (Exception ignored) { }
            a.send("screen-clipboard", t == null ? a.o("error", "Android does not let the agent read the clipboard in the background")
                    : a.o("text", t.toString()));
        }
    }

    static void config(JSONObject d) {
        if (d.optInt("quality") > 0) quality = Math.max(10, Math.min(95, d.optInt("quality")));
        if (d.optInt("fps") > 0) fps = Math.max(1, Math.min(30, d.optInt("fps")));
        if (d.has("width")) width = d.optInt("width") <= 0 ? 0 : Math.max(320, Math.min(3840, d.optInt("width")));
    }

    static void stop(Context c) { c.stopService(new Intent(c, Screen.class)); }

    static void denied(int my) {
        Agent a = Agent.me;
        if (a == null || my != epoch || !waiting) return;
        waiting = false;
        a.notes().cancel(Agent.NOTE_ASK);
        Consent.close();
        a.send("screen-error", a.o("consent_denied", true, "error", "The user at the device did not confirm remote screen access.",
                "code", "agent_err_consent_denied", "params", new JSONObject()));
    }

    static void allowed(Context c, int my, int code, Intent data) {
        Agent a = Agent.me;
        if (a == null || my != epoch || !waiting) return;
        waiting = false;
        a.notes().cancel(Agent.NOTE_ASK);
        Intent i = new Intent(c, Screen.class).putExtra("code", code).putExtra("data", data);
        try {
            if (Build.VERSION.SDK_INT >= 26) Context.class.getMethod("startForegroundService", Intent.class).invoke(c, i);
            else c.startService(i);
        } catch (Exception e) { fail(e.toString()); }
    }

    static void fail(String why) {
        Agent a = Agent.me;
        Agent.note("[screen] " + why);
        if (a != null) a.send("screen-error", a.o("error", why));
    }

    // ================================================================ session
    @Override public IBinder onBind(Intent i) { return null; }

    @Override
    public int onStartCommand(Intent i, int flags, int id) {
        if (i != null && "stop".equals(i.getAction())) { ended(); return START_NOT_STICKY; }
        PendingIntent end = PendingIntent.getService(this, 1, new Intent(this, Screen.class).setAction("stop"), Agent.IMMUTABLE);
        Notification n = Agent.builder(this, "screen", T.t("Remote screen", "Fernbildschirm"), false).setSmallIcon(android.R.drawable.ic_menu_view)
                .setContentTitle(T.t("This screen is being shared", "Dieser Bildschirm wird übertragen")).setContentText(who).setOngoing(true)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, T.t("End", "Beenden"), end).build();
        try {
            if (Build.VERSION.SDK_INT >= 29)
                Service.class.getMethod("startForeground", int.class, Notification.class, int.class).invoke(this, 4, n, 0x20);   // mediaProjection
            else startForeground(4, n);
            Intent data = i == null ? null : (Intent) i.getParcelableExtra("data");
            if (data == null) throw new Exception("no permission");
            projection = ((MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE)).getMediaProjection(i.getIntExtra("code", 0), data);
            me = this;
            on = true;
            projection.registerCallback(new MediaProjection.Callback() { @Override public void onStop() { ended(); } }, null);
            Thread t = new Thread(new Runnable() { public void run() { capture(); } }, "bytera-screen");
            t.start();
            Agent a = Agent.me;
            if (a != null) {
                a.send("screen-session-perms", a.o("perms", perms()));
                a.log("[screen] session with " + who + (Touch.me == null ? " (view only: accessibility service is off)" : ""));
                if (Touch.me == null) a.send("screen-mode", a.o("mode", "info", "reason",
                        "View only: for remote control, switch on \"BYTERA RMM Agent\" under Accessibility on the device."));
            }
        } catch (Exception e) {
            fail("Screen capture not possible: " + (e.getCause() == null ? e : e.getCause()));
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    static JSONObject perms() {
        JSONObject p = new JSONObject();
        try { p.put("input", Touch.me != null).put("clipboard", true).put("files", false).put("admin", false); } catch (Exception ignored) { }
        return p;
    }

    /** Ended at the device: tell the dashboard, otherwise it would ask again on its own. */
    private void ended() {
        if (on) {
            on = false;
            epoch++;
            Agent a = Agent.me;
            if (a != null) a.send("screen-error", a.o("consent_denied", true, "error", "The session was ended on the device.",
                    "code", "agent_err_consent_denied", "params", new JSONObject()));
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        on = false;
        me = null;
        if (projection != null) try { projection.stop(); } catch (Exception ignored) { }
        super.onDestroy();
    }

    static Point size(Context c) {
        Point p = new Point();
        Display d = ((WindowManager) c.getSystemService(WINDOW_SERVICE)).getDefaultDisplay();
        d.getRealSize(p);
        return p;
    }

    private void capture() {
        VirtualDisplay vd = null;
        ImageReader reader = null;
        Point real = null;
        int w = 0, h = 0, wanted = -1;
        byte[] last = null;
        long sentAt = 0;
        inFlight = 0;
        try {
            while (on) {
                long t0 = System.currentTimeMillis();
                Point now = size(this);
                int max = width > 0 ? width : quality >= 70 ? 1920 : 1280;
                if (real == null || !real.equals(now) || max != wanted) {               // start, rotated or other resolution
                    real = now;
                    wanted = max;
                    float f = Math.min(1f, max / (float) Math.max(now.x, now.y));
                    w = Math.max(2, Math.round(now.x * f)) & ~1;
                    h = Math.max(2, Math.round(now.y * f)) & ~1;
                    ImageReader fresh = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3);
                    int dpi = getResources().getDisplayMetrics().densityDpi;
                    if (vd == null) vd = projection.createVirtualDisplay("bytera", w, h, dpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, fresh.getSurface(), null, null);
                    else { vd.resize(w, h, dpi); vd.setSurface(fresh.getSurface()); }
                    if (reader != null) reader.close();
                    reader = fresh;
                }
                if (inFlight > 0 && t0 - ackAt > 8000) inFlight = 0;                    // answers lost
                Image im = inFlight < 3 ? reader.acquireLatestImage() : null;
                if (im != null) {
                    try { last = jpeg(im, w, h); } finally { im.close(); }
                }
                if (inFlight < 3 && last != null && (im != null || force || t0 - sentAt > 3000)) {
                    force = false;
                    Agent a = Agent.me;
                    Link l = a == null ? null : a.link;
                    if (l != null) {
                        inFlight++;
                        ackAt = t0;
                        if (!l.emit("screen-frame", a.o("image", Chan.b64(last), "width", real.x, "height", real.y, "monitor_index", 1, "monitor_count", 1),
                                new Link.Ack() { public void done() { inFlight = Math.max(0, inFlight - 1); ackAt = System.currentTimeMillis(); } })) inFlight = 0;
                    }
                    sentAt = t0;
                }
                long rest = 1000 / Math.max(1, fps) - (System.currentTimeMillis() - t0);
                if (rest > 0) Thread.sleep(rest);
            }
        } catch (Exception e) {
            if (on) fail("Screen capture stopped: " + e);
        } finally {
            if (vd != null) vd.release();
            if (reader != null) reader.close();
            stopSelf();
        }
    }

    private static byte[] jpeg(Image im, int w, int h) {
        Image.Plane p = im.getPlanes()[0];
        int px = p.getPixelStride(), row = p.getRowStride(), pad = (row - px * w) / px;
        ByteBuffer b = p.getBuffer();
        Bitmap bm = Bitmap.createBitmap(w + pad, h, Bitmap.Config.ARGB_8888);
        bm.copyPixelsFromBuffer(b);
        if (pad > 0) { Bitmap cut = Bitmap.createBitmap(bm, 0, 0, w, h); bm.recycle(); bm = cut; }
        ByteArrayOutputStream o = new ByteArrayOutputStream(120000);
        bm.compress(Bitmap.CompressFormat.JPEG, quality, o);
        bm.recycle();
        return o.toByteArray();
    }

    // ================================================================ the question on the device
    public static class Consent extends Activity {
        private static Consent open;
        private int my;
        private boolean answered = false;

        static void close() { if (open != null) { open.answered = true; open.finish(); } }

        @Override
        protected void onCreate(android.os.Bundle b) {
            super.onCreate(b);
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
            open = this;
            my = getIntent().getIntExtra("epoch", -1);
            if (my != epoch || !waiting) { answered = true; finish(); return; }
            if (b != null) return;                                         // rotated while Android's question is open
            if (!getIntent().getBooleanExtra("ask", true)) { system(); return; }
            new android.app.AlertDialog.Builder(this).setTitle(T.t("Allow remote screen?", "Fernzugriff erlauben?"))
                    .setMessage(T.t(who + " wants to see this screen" + (Touch.me != null ? " and control the device" : "") + ".",
                            who + " möchte diesen Bildschirm sehen" + (Touch.me != null ? " und das Gerät bedienen" : "") + "."))
                    .setCancelable(false)
                    .setPositiveButton(T.t("Allow", "Zulassen"), new android.content.DialogInterface.OnClickListener() {
                        public void onClick(android.content.DialogInterface d, int w) { system(); } })
                    .setNegativeButton(T.t("Deny", "Ablehnen"), new android.content.DialogInterface.OnClickListener() {
                        public void onClick(android.content.DialogInterface d, int w) { finish(); } })
                    .show();
        }

        private void system() {
            startActivityForResult(((MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE)).createScreenCaptureIntent(), 7);
        }

        @Override
        protected void onActivityResult(int req, int code, Intent data) {
            if (code == RESULT_OK && data != null) { answered = true; allowed(getApplicationContext(), my, code, data); }
            finish();
        }

        @Override
        protected void onDestroy() {
            if (open == this) open = null;
            if (!answered && isFinishing()) denied(my);
            super.onDestroy();
        }
    }
}
