// Runs the pure Java part of the Android agent on a desktop JVM against a running backend:
//   java LinkTest <url> <agent token> <enrollment token>
package net.bytera.rmmagent;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;

public class LinkTest {
    static final Properties P = new Properties();

    static volatile boolean on = false;
    static volatile int flying = 0;

    static JSONObject obj(Object... kv) {
        try {
            JSONObject o = new JSONObject().put("id", P.getProperty("id"));
            for (int i = 0; i < kv.length; i += 2) o.put((String) kv[i], kv[i + 1]);
            return o;
        } catch (Exception e) { throw new RuntimeException(e); }
    }

    /** A drawn phone screen, with the same flow control as Screen.java. */
    static void screen(final Link l, JSONObject d) {
        System.out.println("screen-start " + d);
        l.emit("screen-mode", obj("mode", "consent", "code", "agent_mode_consent"));
        on = true;
        flying = 0;
        new Thread(new Runnable() { public void run() {
            try {
                Thread.sleep(1500);
                l.emit("screen-session-perms", obj("perms", new JSONObject().put("input", true).put("clipboard", true).put("files", false).put("admin", false)));
                for (int n = 0; on; n++) {
                    if (flying < 3) {
                        java.awt.image.BufferedImage b = new java.awt.image.BufferedImage(540, 1200, java.awt.image.BufferedImage.TYPE_INT_RGB);
                        java.awt.Graphics2D g = b.createGraphics();
                        g.setColor(new java.awt.Color(20, 60, 90)); g.fillRect(0, 0, 540, 1200);
                        g.setColor(java.awt.Color.WHITE); g.setFont(g.getFont().deriveFont(60f)); g.drawString("Frame " + n, 120, 600);
                        java.io.ByteArrayOutputStream o = new java.io.ByteArrayOutputStream();
                        javax.imageio.ImageIO.write(b, "jpg", o);
                        flying++;
                        l.emit("screen-frame", obj("image", Chan.b64(o.toByteArray()), "width", 1080, "height", 2400, "monitor_index", 1, "monitor_count", 1),
                                new Link.Ack() { public void done() { flying--; } });
                    }
                    Thread.sleep(100);
                }
            } catch (Exception e) { e.printStackTrace(); }
        } }).start();
    }

    public static void main(String[] a) throws Exception {
        P.setProperty("url", a[0]); P.setProperty("token", a[1]); P.setProperty("enroll", a.length > 2 ? a[2] : "");
        P.setProperty("id", a.length > 3 ? a[3] : java.util.UUID.randomUUID().toString());
        final Work[] w = new Work[1];
        final Link[] l = new Link[1];
        Link.Host h = new Link.Host() {
            public String get(String k) { return P.getProperty(k, ""); }
            public void put(String k, String v) { P.setProperty(k, v); }
            public JSONObject register() throws Exception {
                return new JSONObject().put("hostname", "Pixel-Test").put("platform", "Android").put("arch", "arm64-v8a")
                        .put("release", "Android 15").put("ip", "192.0.2.9").put("device_kind", "phone").put("device_type", "physical");
            }
            public JSONObject metrics() throws Exception {
                return new JSONObject().put("cpuLoad", 7).put("cpuPerCore", new JSONArray()).put("cpuCores", 8).put("cpuThreads", 8)
                        .put("memUsed", 3e9).put("memTotal", 8e9).put("diskUsed", 4e10).put("diskTotal", 1.2e11).put("disks", new JSONArray())
                        .put("netIn", 1).put("netOut", 1).put("uptime", 1000)
                        .put("battery", new JSONObject().put("percent", 81).put("plugged", false));
            }
            public void event(String n, JSONObject d) {
                if (n.equals("screen-start")) { screen(l[0], d); return; }
                if (n.equals("screen-stop")) { on = false; return; }
                if (n.equals("screen-users")) { l[0].emit(n, obj("users", new JSONArray(), "multi", false, "platform", "Android")); return; }
                if (!w[0].event(n, d)) System.out.println("event " + n + " " + d); }
            public void state(String s, String d) { System.out.println("state " + s + " " + d); }
            public void log(String s) { System.out.println(s); }
        };
        l[0] = new Link(h, "1.0.0");
        File home = new File("/tmp/agent-home");
        home.mkdirs();
        w[0] = new Work(l[0], new Work.Places() { public List<String[]> roots() {
            List<String[]> r = new ArrayList<String[]>(); r.add(new String[]{"Home", "/tmp/agent-home"}); return r; } }, "/bin/sh", home);
        l[0].run();
    }
}
