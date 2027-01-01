// Touch.java - remote control through Android's accessibility service. The user has to switch it on in the settings.
// It works ONLY while a confirmed screen session is running.
package net.bytera.rmmagent;

import android.accessibilityservice.AccessibilityService;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.Path;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONObject;

public class Touch extends AccessibilityService {
    static volatile Touch me;
    private static final Handler UI = new Handler(Looper.getMainLooper());

    private Path path;                                         // finger is down
    private long downAt;
    private float x0, y0, x1, y1;
    private String button = "left";
    private float mx = -1, my = -1;                            // last position of the mouse, for scrolling

    @Override protected void onServiceConnected() { me = this; perms(); }
    @Override public void onAccessibilityEvent(AccessibilityEvent e) { }
    @Override public void onInterrupt() { }
    @Override public void onDestroy() { me = null; perms(); super.onDestroy(); }

    private static void perms() {
        Agent a = Agent.me;
        if (a != null && Screen.me != null) a.send("screen-session-perms", a.o("perms", Screen.perms()));
        MainActivity.refresh();
    }

    static void input(final JSONObject d) {
        if (Screen.me == null) return;                         // no confirmed session, no control
        UI.post(new Runnable() { public void run() {
            try {
                if (d.optString("type").equals("clipboard-set")) {
                    ((ClipboardManager) Screen.me.getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("BYTERA", d.optString("text")));
                    return;
                }
                Touch t = me;
                if (t != null && Screen.me != null) t.act(d);
            } catch (Exception e) { Agent.note("[input] " + e); }
        } });
    }

    private void act(JSONObject d) throws Exception {
        String k = d.optString("type");
        float x = (float) d.optDouble("x", 0), y = (float) d.optDouble("y", 0);
        if (k.equals("down")) {
            path = new Path();
            path.moveTo(Math.max(0, x), Math.max(0, y));
            x0 = x1 = x; y0 = y1 = y;
            downAt = System.currentTimeMillis();
            button = d.optString("button", "left");
        } else if (k.equals("move")) {
            mx = x; my = y;
            if (path != null && (Math.abs(x - x1) > 3 || Math.abs(y - y1) > 3)) { path.lineTo(Math.max(0, x), Math.max(0, y)); x1 = x; y1 = y; }
        } else if (k.equals("up")) {
            if (path == null) return;
            long ms = System.currentTimeMillis() - downAt;
            Path p = path;
            path = null;
            boolean moved = Math.abs(x1 - x0) > 12 || Math.abs(y1 - y0) > 12 || Math.abs(x - x0) > 12 || Math.abs(y - y0) > 12;
            if (!moved) tap(x0, y0, button, ms);
            else { p.lineTo(Math.max(0, x), Math.max(0, y)); gesture(p, Math.max(60, Math.min(ms, 4000)), 0); }
        } else if (k.equals("click")) tap(x, y, d.optString("button", "left"), 0);
        else if (k.equals("double")) { tap(x, y, "left", 0); final float a = x, b = y; UI.postDelayed(new Runnable() { public void run() { tap(a, b, "left", 0); } }, 120); }
        else if (k.equals("scroll")) {
            android.graphics.Point s = Screen.size(this);
            float cx = mx >= 0 ? mx : s.x / 2f, cy = my >= 0 ? my : s.y / 2f;
            float dy = Math.max(-0.3f, Math.min(0.3f, (float) d.optDouble("dy", 0) * 0.12f)) * s.y, dx = Math.max(-0.3f, Math.min(0.3f, (float) d.optDouble("dx", 0) * 0.12f)) * s.x;
            Path p = new Path();
            p.moveTo(cx, cy);
            p.lineTo(Math.max(0, Math.min(s.x - 1, cx + dx)), Math.max(0, Math.min(s.y - 1, cy + dy)));
            gesture(p, 180, 0);
        } else if (k.equals("text")) type(d.optString("text"));
        else if (k.equals("key")) key(d.optString("key"));
        else if (k.equals("combo")) {
            JSONArray a = d.optJSONArray("keys");
            String all = a == null ? "" : a.toString().toLowerCase();
            if (all.contains("\"tab\"")) performGlobalAction(GLOBAL_ACTION_RECENTS);
            else if (all.contains("\"v\"")) node(AccessibilityNodeInfo.ACTION_PASTE);
            else if (all.contains("\"c\"")) node(AccessibilityNodeInfo.ACTION_COPY);
            else if (all.contains("\"x\"")) node(AccessibilityNodeInfo.ACTION_CUT);
            else if (all.contains("\"a\"")) {
                AccessibilityNodeInfo n = focus();
                if (n != null && n.getText() != null) select(n, 0, n.getText().length());
            }
        }
    }

    private void tap(float x, float y, String b, long ms) {
        if (b.equals("middle")) { performGlobalAction(GLOBAL_ACTION_HOME); return; }
        Path p = new Path();
        p.moveTo(Math.max(0, x), Math.max(0, y));
        gesture(p, b.equals("right") ? 700 : Math.max(50, Math.min(ms, 3000)), 0);                  // right button = long press
    }

    /** dispatchGesture exists since Android 7; the SDK this is built with does not know it yet. */
    private void gesture(Path p, long ms, long delay) {
        if (Build.VERSION.SDK_INT < 24) return;
        try {
            Class<?> stroke = Class.forName("android.accessibilityservice.GestureDescription$StrokeDescription");
            Class<?> build = Class.forName("android.accessibilityservice.GestureDescription$Builder");
            Class<?> desc = Class.forName("android.accessibilityservice.GestureDescription");
            Class<?> cb = Class.forName("android.accessibilityservice.AccessibilityService$GestureResultCallback");
            Object b = build.newInstance();
            build.getMethod("addStroke", stroke).invoke(b, stroke.getConstructor(Path.class, long.class, long.class).newInstance(p, delay, ms));
            AccessibilityService.class.getMethod("dispatchGesture", desc, cb, Handler.class).invoke(this, build.getMethod("build").invoke(b), null, null);
        } catch (Exception e) {
            Agent.note("[input] gesture: " + (e.getCause() == null ? e : e.getCause()));
        }
    }

    private AccessibilityNodeInfo focus() { return findFocus(AccessibilityNodeInfo.FOCUS_INPUT); }

    private void node(int action) { AccessibilityNodeInfo n = focus(); if (n != null) n.performAction(action); }

    private static void select(AccessibilityNodeInfo n, int from, int to) {
        Bundle b = new Bundle();
        b.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, from);
        b.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, to);
        n.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, b);
    }

    /** Replace the selection (or "back" characters before the cursor) in the focused field. */
    private void edit(String s, int back, int ahead) {
        AccessibilityNodeInfo n = focus();
        if (n == null || !n.isEditable()) return;
        String old = n.getText() == null ? "" : n.getText().toString();
        if (Build.VERSION.SDK_INT >= 26) try {
            if ((Boolean) AccessibilityNodeInfo.class.getMethod("isShowingHintText").invoke(n)) old = "";
        } catch (Exception ignored) { }
        int a = n.getTextSelectionStart(), b = n.getTextSelectionEnd();
        if (a < 0 || b < 0 || a > old.length() || b > old.length()) a = b = old.length();
        int from = Math.min(a, b), to = Math.max(a, b);
        if (from == to) { from = Math.max(0, from - back); to = Math.min(old.length(), to + ahead); }
        Bundle v = new Bundle();
        v.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, old.substring(0, from) + s + old.substring(to));
        n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, v);
        if (!n.isPassword()) select(n, from + s.length(), from + s.length());
    }

    private void type(String s) { edit(s, 0, 0); }

    private void move(int by) {
        AccessibilityNodeInfo n = focus();
        if (n == null || n.getText() == null) return;
        int max = n.getText().length(), at = Math.max(0, Math.min(max, by == Integer.MIN_VALUE ? 0 : by == Integer.MAX_VALUE ? max : n.getTextSelectionEnd() + by));
        select(n, at, at);
    }

    private void key(String k) {
        if (k.equals("Escape") || k.equals("BrowserBack")) performGlobalAction(GLOBAL_ACTION_BACK);
        else if (k.equals("Meta") || k.equals("OS") || k.equals("GoHome")) performGlobalAction(GLOBAL_ACTION_HOME);
        else if (k.equals("AppSwitch") || k.equals("ContextMenu")) performGlobalAction(GLOBAL_ACTION_RECENTS);
        else if (k.equals("Notifications")) performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS);
        else if (k.equals("Lock") && Build.VERSION.SDK_INT >= 28) performGlobalAction(8);
        else if (k.equals("Backspace")) edit("", 1, 0);
        else if (k.equals("Delete")) edit("", 0, 1);
        else if (k.equals("ArrowLeft")) move(-1);
        else if (k.equals("ArrowRight")) move(1);
        else if (k.equals("Home")) move(Integer.MIN_VALUE);
        else if (k.equals("End")) move(Integer.MAX_VALUE);
        else if (k.equals("Enter")) {
            AccessibilityNodeInfo n = focus();
            if (n == null) return;
            if (Build.VERSION.SDK_INT >= 30 && !n.isMultiLine()) n.performAction(0x01020054 /* accessibilityActionImeEnter */);
            else edit("\n", 0, 0);
        } else if (k.equals("Tab")) edit("\t", 0, 0);
        else if (k.length() == 1) type(k);
    }
}
