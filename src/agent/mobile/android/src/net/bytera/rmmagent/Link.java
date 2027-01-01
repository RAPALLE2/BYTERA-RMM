// Link.java - connection of the agent to the RMM backend. Pure Java.
// Socket.IO 5 over a WebSocket, namespace /agent. Every event travels inside the encrypted
// event "x" (Chan.java); a server without encryption is refused.
package net.bytera.rmmagent;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.Random;

final class Link implements Runnable {
    /** What the device around the connection provides. */
    interface Host {
        String get(String key);                               // stored settings
        void put(String key, String value);
        JSONObject register() throws Exception;               // name, model, system … (without id/keys)
        JSONObject metrics() throws Exception;
        void event(String name, JSONObject data);
        void state(String state, String detail);              // connected | waiting | offline
        void log(String line);
    }

    interface Ack { void done(); }

    // settings: url, token, key (server's public key), pin, tls_port, id, enroll, agent_key
    final Host host;
    final String version;
    volatile boolean stop = false, registered = false;
    private volatile Ws ws;
    private volatile Chan chan;
    private volatile long tlsBadUntil = 0;
    private int ackId = 0;
    private final Map<Integer, Ack> acks = new HashMap<Integer, Ack>();
    private final Object wake = new Object();

    Link(Host host, String version) { this.host = host; this.version = version; }

    String agent() { return "Mozilla/5.0 (compatible; BYTERA-RMM-Agent/" + version + ")"; }

    void close() {
        stop = true;
        drop();
        kick();
    }

    void drop() { Ws w = ws; if (w != null) w.close(); }

    /** Try again now (network is back, app opened). */
    void kick() { synchronized (wake) { wake.notifyAll(); } }

    @Override
    public void run() {
        Thread beat = new Thread(new Runnable() { public void run() { heartbeat(); } }, "bytera-heartbeat");
        beat.setDaemon(true);
        beat.start();
        double back = 3;
        while (!stop) {
            long t0 = System.nanoTime();
            String why;
            try {
                host.state("waiting", "");
                session();
                why = "";
            } catch (Exception e) {
                why = e.getMessage() == null ? e.toString() : e.getMessage();
            }
            registered = false;
            chan = null;
            drop();
            synchronized (acks) { acks.clear(); }
            if (stop) break;
            if ((System.nanoTime() - t0) / 1000000000L > 60) back = 3;
            host.log("[agent] disconnected: " + why);
            host.state("offline", why);
            long wait = (long) (1000 * (back + new Random().nextDouble() * Math.min(30, back)));
            back = Math.min(300, back * 1.6);
            synchronized (wake) { try { wake.wait(wait); } catch (InterruptedException e) { return; } }
        }
        host.state("offline", "");
    }

    private void heartbeat() {
        while (!stop) {
            try {
                Thread.sleep(5000 + new Random().nextInt(1500));
                if (registered) emit("heartbeat", new JSONObject().put("id", host.get("id")).put("metrics", host.metrics()));
            } catch (InterruptedException e) {
                return;
            } catch (Exception e) {
                host.log("[agent] metrics: " + e);
            }
        }
    }

    // ================================================================ connection
    static String base(String url) {
        String u = url == null ? "" : url.trim();
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        return u;
    }

    /** First contact without a built-in key: ask for the PUBLIC key and keep it from then on. */
    private void learnKey() throws Exception {
        if (!host.get("key").isEmpty()) return;
        JSONObject o = new JSONObject(new String(httpGet(base(host.get("url")) + "/api/security/info", host.get("pin")), "UTF-8"));
        if (o.optString("key").isEmpty()) throw new IOException("The server offers no encryption - please update the server");
        host.put("key", o.getString("key"));
        learnTls(o);
    }

    private void learnTls(JSONObject o) {
        if (!o.optString("tls_pin").isEmpty()) host.put("pin", o.optString("tls_pin").toLowerCase(java.util.Locale.ROOT));
        host.put("tls_port", String.valueOf(o.optInt("tls_port", 0)));
    }

    static byte[] httpGet(String url, String pin) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        if (c instanceof javax.net.ssl.HttpsURLConnection) {
            final String p = pin;
            javax.net.ssl.HttpsURLConnection s = (javax.net.ssl.HttpsURLConnection) c;
            s.setSSLSocketFactory(Ws.context(p).getSocketFactory());
            final javax.net.ssl.HostnameVerifier d = javax.net.ssl.HttpsURLConnection.getDefaultHostnameVerifier();
            s.setHostnameVerifier(new javax.net.ssl.HostnameVerifier() {
                public boolean verify(String h, javax.net.ssl.SSLSession x) {
                    try { if (Ws.matches(x.getPeerCertificates()[0], p)) return true; } catch (Exception ignored) { }
                    return d.verify(h, x);
                }
            });
        }
        c.setConnectTimeout(15000);
        c.setReadTimeout(60000);
        c.setRequestProperty("User-Agent", "Mozilla/5.0 (compatible; BYTERA-RMM-Agent)");
        int code = c.getResponseCode();
        java.io.InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] b = new byte[16384];
        int n;
        while (in != null && (n = in.read(b)) > 0) out.write(b, 0, n);
        if (code >= 400) {
            String d = "HTTP " + code;
            try { d = new JSONObject(out.toString("UTF-8")).optString("detail", d); } catch (Exception ignored) { }
            throw new IOException(d);
        }
        return out.toByteArray();
    }

    private void session() throws Exception {
        learnKey();
        URL u = new URL(base(host.get("url")));
        boolean https = "https".equals(u.getProtocol());
        int tlsPort = 0;
        try { tlsPort = Integer.parseInt(host.get("tls_port")); } catch (NumberFormatException ignored) { }
        String path = "/socket.io/?transport=websocket&EIO=4";
        Ws w = null;
        // The backend's own TLS port with its pinned certificate first, then the normal address.
        if (!https && tlsPort > 0 && !host.get("pin").isEmpty() && System.currentTimeMillis() > tlsBadUntil) {
            try { w = new Ws(u.getHost(), tlsPort, true, host.get("pin"), path, agent()); }
            catch (Exception e) {
                tlsBadUntil = System.currentTimeMillis() + 3600000L;
                host.log("[agent] TLS port not usable (" + e.getMessage() + ") - using " + u + ", still end-to-end encrypted");
            }
        }
        if (w == null) w = new Ws(u.getHost(), u.getPort() > 0 ? u.getPort() : https ? 443 : 80, https, host.get("pin"), path, agent());
        ws = w;
        if (stop) throw new IOException("stopped");
        String open = str(w.read());
        if (!open.startsWith("0")) throw new IOException("Unexpected answer from the server");

        Chan ch = new Chan(Chan.unb64(host.get("key")));
        JSONObject inner = new JSONObject().put("token", host.get("token")).put("ts", System.currentTimeMillis() / 1000.0);
        if (!host.get("agent_key").isEmpty()) inner.put("cid", host.get("id")).put("key", host.get("agent_key"));
        byte[] box = ch.seal(inner.toString().getBytes("UTF-8"), "auth".getBytes("UTF-8"));
        JSONObject auth = new JSONObject().put("e2e", new JSONObject().put("v", 1).put("kid", ch.kid)
                .put("epk", Chan.b64(ch.epk)).put("n", Chan.b64(ch.salt)).put("t", Chan.b64(box)));
        w.text("40/agent," + auth);
        while (true) {
            String m = str(w.read());
            if (m.equals("2")) { w.text("3"); continue; }
            if (m.startsWith("40/agent")) break;
            if (m.startsWith("44/agent")) {
                String d = m.substring(m.indexOf(',') + 1);
                try { Object o = new org.json.JSONTokener(d).nextValue(); if (o instanceof JSONObject) d = ((JSONObject) o).optString("message", d); }
                catch (JSONException ignored) { }
                if (d.contains("unknown server key"))
                    d = "The server has a DIFFERENT key than the stored one. If it was reinstalled, please connect this device again.";
                throw new IOException(d);
            }
        }
        chan = ch;
        JSONObject r = host.register();
        r.put("id", host.get("id")).put("enrollment_token", host.get("enroll")).put("agent_version", version)
                .put("agent_code_hash", "mobile-android-" + version).put("agent_keys", 1).put("patch_protocol", 0)
                .put("patch_sources", new JSONArray()).put("screen_flow", 1);
        emit("register", r);
        loop(w, ch);
    }

    private static String str(Ws.Frame f) throws IOException {
        if (!f.text) throw new IOException("Unexpected binary message");
        return new String(f.data, "UTF-8");
    }

    private void loop(Ws w, Chan ch) throws Exception {
        boolean attachment = false;
        while (!stop) {
            Ws.Frame f = w.read();
            if (!f.text) {
                if (!attachment) continue;
                attachment = false;
                try { incoming(ch.open(f.data, null)); }
                catch (Exception e) { host.log("[agent] message rejected: " + e.getMessage()); }
                continue;
            }
            String m = new String(f.data, "UTF-8");
            if (m.equals("2")) { w.text("3"); continue; }
            if (m.startsWith("1") || m.startsWith("41")) throw new IOException("The server ended the connection");
            if (m.startsWith("43/agent,") || (m.startsWith("46") && m.contains("/agent,"))) {
                int i = m.indexOf(',') + 1, e = i;
                while (e < m.length() && Character.isDigit(m.charAt(e))) e++;
                Ack a = null;
                if (e > i) synchronized (acks) { a = acks.remove(Integer.parseInt(m.substring(i, e))); }
                if (a != null) a.done();
                continue;
            }
            // binary event with one attachment: 451-/agent,["x",{"_placeholder":true,"num":0}]
            // Everything that is not encrypted is ignored - it cannot come from the backend.
            attachment = m.startsWith("451-/agent,") && m.contains("[\"x\"");
        }
    }

    // ================================================================ events
    boolean emit(String event, JSONObject data) { return emit(event, data, null); }

    boolean emit(String event, JSONObject data, Ack ack) {
        Ws w = ws;
        Chan ch = chan;
        if (w == null || ch == null) return false;
        try {
            JSONArray a = new JSONArray();
            if (data != null) a.put(data);
            byte[] head = new JSONObject().put("e", event).put("a", a).put("b", new JSONArray()).toString().getBytes("UTF-8");
            byte[] body = ByteBuffer.allocate(4 + head.length).putInt(head.length).put(head).array();
            String id = "";
            if (ack != null) synchronized (acks) { acks.put(++ackId, ack); id = String.valueOf(ackId); }
            byte[] sealed;
            synchronized (this) {                                    // counter order = send order
                sealed = ch.seal(body, null);
                w.textAndBinary("451-/agent," + id + "[\"x\",{\"_placeholder\":true,\"num\":0}]", sealed);
            }
            return true;
        } catch (Exception e) {
            host.log("[agent] sending '" + event + "' failed: " + e.getMessage());
            w.close();
            return false;
        }
    }

    private void incoming(byte[] raw) throws Exception {
        int n = ByteBuffer.wrap(raw).getInt();
        JSONObject head = new JSONObject(new String(raw, 4, n, "UTF-8"));
        JSONArray sizes = head.optJSONArray("b");
        byte[][] blobs = new byte[sizes == null ? 0 : sizes.length()][];
        int pos = 4 + n;
        for (int i = 0; i < blobs.length; i++) {
            blobs[i] = java.util.Arrays.copyOfRange(raw, pos, pos + sizes.getInt(i));
            pos += sizes.getInt(i);
        }
        JSONArray args = head.optJSONArray("a");
        Object a0 = args != null && args.length() > 0 ? args.get(0) : null;
        JSONObject data = a0 instanceof JSONObject ? (JSONObject) a0 : new JSONObject();
        if (blobs.length > 0)                                        // binary fields arrive as base64
            for (java.util.Iterator<?> it = data.keys(); it.hasNext(); ) {
                String k = (String) it.next();
                Object v = data.get(k);
                if (v instanceof JSONObject && ((JSONObject) v).has("\u0000b")) data.put(k, Chan.b64(blobs[((JSONObject) v).getInt("\u0000b")]));
            }
        handle(head.getString("e"), data);
    }

    private void handle(String ev, JSONObject d) throws Exception {
        if (ev.equals("register-ack")) {
            registered = d.optBoolean("ok", true);
            if (registered) {
                host.put("enroll", "");
                host.state("connected", "");
                host.log("[agent] registered");
                host.event(ev, d);
            } else {
                String why = d.optString("reason", "?");
                host.log("[agent] registration rejected: " + why);
                throw new IOException("Registration rejected: " + why);
            }
        } else if (ev.equals("agent-key")) {
            String k = d.optString("key").trim();
            if (k.isEmpty()) return;
            host.put("agent_key", k);                                // store first, then confirm
            if (!d.optString("token").trim().isEmpty()) host.put("token", d.optString("token").trim());
            String hint = Chan.toHex(MessageDigest.getInstance("SHA-256").digest(("bytera-agent-key:" + k).getBytes("UTF-8"))).substring(0, 16);
            emit("agent-key-ack", new JSONObject().put("id", host.get("id")).put("hint", hint));
        } else if (ev.equals("security")) {
            learnTls(d);
        } else host.event(ev, d);
    }
}
