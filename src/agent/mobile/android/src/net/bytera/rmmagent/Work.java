// Work.java - commands, terminal, files and processes on the device. Pure Java.
// Everything runs with the rights of this app: Android gives no app more than that.
package net.bytera.rmmagent;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class Work {
    /** Start folders for the explorer: [name, path]. */
    interface Places { List<String[]> roots(); }

    private final Link link;
    private final Places places;
    final String shell;
    private final File home;
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private final ExecutorService serial = Executors.newSingleThreadExecutor();     // order of terminal input
    private final Map<String, Term> terms = new HashMap<String, Term>();
    private static final int MAX_READ = 25 * 1024 * 1024, MAX_OUT = 1000000;

    Work(Link link, Places places, String shell, File home) {
        this.link = link;
        this.places = places;
        this.shell = shell;
        this.home = home;
    }

    void end() {
        synchronized (terms) { for (Term t : terms.values()) t.kill(); terms.clear(); }
        pool.shutdownNow();
        serial.shutdownNow();
    }

    /** true = handled here */
    boolean event(final String ev, final JSONObject d) {
        if (ev.startsWith("term-")) {
            if (!ev.equals("term-open") && !ev.equals("term-input") && !ev.equals("term-resize") && !ev.equals("term-close")) return false;
            serial.execute(new Runnable() { public void run() { try { term(ev, d); } catch (Exception e) { link.host.log("[terminal] " + e); } } });
            return true;
        }
        if (!ev.equals("exec") && !ev.startsWith("fs-") && !ev.startsWith("proc-")) return refuse(ev, d);
        pool.execute(new Runnable() { public void run() {
            String answer = ev.equals("exec") ? "exec-result" : ev.equals("fs-list") ? "fs-result" : ev.equals("fs-read") ? "fs-read-result"
                    : ev.equals("proc-list") ? "proc-result" : ev.equals("proc-kill") ? "proc-kill-result" : "fs-op-result";
            JSONObject r = new JSONObject();
            try {
                r = one(ev, d);
            } catch (Exception e) {
                try {
                    String m = e.getMessage() == null ? e.toString() : e.getMessage();
                    r = new JSONObject().put("ok", false).put("error", m);
                    if (ev.equals("exec")) r.put("stdout", "").put("stderr", m).put("code", 1);
                } catch (Exception ignored) { }
            }
            try { r.put("requestId", d.opt("requestId")); } catch (Exception ignored) { }
            link.emit(answer, r);
        } });
        return true;
    }

    /** Requests that wait for an answer: say at once that this device cannot do it, instead of letting them time out. */
    private boolean refuse(String ev, JSONObject d) {
        try {
            JSONObject r = new JSONObject().put("ok", false).put("error", "Not available on Android");
            if (ev.equals("registry")) return link.emit("registry-result", r.put("id", link.host.get("id")).put("rid", d.opt("rid")).put("op", d.opt("op")));
            if (!d.has("requestId")) return false;
            r.put("requestId", d.opt("requestId"));
            boolean own = ev.startsWith("patch-") || ev.equals("alert-shot") || ev.equals("watchtower-test");
            return link.emit(own ? ev + "-result" : ev.equals("tempuser-create") ? "tempuser-result" : "fs-op-result", r);
        } catch (Exception e) { return false; }
    }

    private JSONObject one(String ev, JSONObject d) throws Exception {
        JSONObject r = new JSONObject();
        String path = d.optString("path");
        if (ev.equals("exec")) return exec(d.optString("command"));
        if (ev.equals("fs-list")) return r.put("entries", list(path));
        if (ev.equals("fs-read")) {
            File f = new File(path);
            if (f.length() > MAX_READ) throw new IOException("File too large (" + f.length() + " bytes, max. " + MAX_READ + ")");
            InputStream in = new FileInputStream(f);
            try { return r.put("name", f.getName()).put("data", Chan.b64(all(in, MAX_READ))); } finally { in.close(); }
        }
        if (ev.equals("fs-write")) {
            File f = new File(path);
            if (f.getParentFile() != null) f.getParentFile().mkdirs();
            byte[] b = Chan.unb64(d.optString("data"));
            FileOutputStream o = new FileOutputStream(f);
            try { o.write(b); } finally { o.close(); }
            return r.put("ok", true).put("path", path).put("size", b.length);
        }
        if (ev.equals("fs-mkdir")) {
            if (!new File(path).mkdirs()) throw new IOException("The folder could not be created: " + path);
            return r.put("ok", true).put("path", path);
        }
        if (ev.equals("fs-delete")) { delete(new File(path)); return r.put("ok", true).put("path", path); }
        if (ev.equals("fs-rename")) {
            if (!new File(d.optString("src")).renameTo(new File(d.optString("dst")))) throw new IOException("Renaming failed (no permission?)");
            return r.put("ok", true).put("src", d.optString("src")).put("dst", d.optString("dst"));
        }
        if (ev.equals("proc-list")) return r.put("delta", false).put("processes", processes());
        if (ev.equals("proc-kill")) {
            JSONObject x = exec("kill " + d.getInt("pid"));
            boolean ok = x.optInt("code") == 0;
            r.put("ok", ok);
            return ok ? r : r.put("error", "Android only lets an app end its own processes");
        }
        throw new IOException("Not supported on this device");
    }

    // ---------------------------------------------------------------- commands
    private static byte[] all(InputStream in, int max) throws IOException {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] b = new byte[16384];
        int n;
        while ((n = in.read(b)) > 0) if (o.size() < max) o.write(b, 0, Math.min(n, max - o.size()));
        return o.toByteArray();
    }

    private Process start(File cwd, String... cmd) throws IOException {
        ProcessBuilder p = new ProcessBuilder(cmd);
        p.directory(cwd != null && cwd.isDirectory() ? cwd : home);
        p.environment().put("HOME", home.getPath());
        p.environment().put("TMPDIR", home.getPath());
        return p.start();
    }

    JSONObject exec(String command) throws Exception {
        final Process p = start(null, shell, "-c", command);
        p.getOutputStream().close();
        final byte[][] got = new byte[2][];
        final InputStream[] in = {p.getInputStream(), p.getErrorStream()};
        Thread[] t = new Thread[2];
        for (int i = 0; i < 2; i++) {
            final int k = i;
            t[i] = new Thread(new Runnable() { public void run() {
                try { got[k] = all(in[k], MAX_OUT); } catch (IOException e) { got[k] = new byte[0]; }
            } });
            t[i].start();
        }
        final boolean[] late = {false};
        Thread guard = new Thread(new Runnable() { public void run() {
            try { Thread.sleep(600000); late[0] = true; p.destroy(); } catch (InterruptedException ignored) { }
        } });
        guard.setDaemon(true);
        guard.start();
        int code = p.waitFor();
        guard.interrupt();
        for (Thread x : t) x.join(2000);
        String err = got[1] == null ? "" : new String(got[1], "UTF-8");
        return new JSONObject().put("stdout", got[0] == null ? "" : new String(got[0], "UTF-8"))
                .put("stderr", late[0] ? err + "\nStopped after 10 minutes" : err).put("code", code);
    }

    private JSONArray processes() throws Exception {
        JSONArray out = new JSONArray();
        String[] lines = exec("ps -A -o PID,USER,%CPU,%MEM,NAME 2>/dev/null || ps").optString("stdout").split("\n");
        for (int i = 1; i < lines.length && out.length() < 100; i++) {
            String[] c = lines[i].trim().split("\\s+", 5);
            if (c.length < 5) continue;
            try {
                out.put(new JSONObject().put("pid", Integer.parseInt(c[0])).put("username", c[1])
                        .put("cpu", num(c[2])).put("mem", num(c[3])).put("name", c[4]));
            } catch (NumberFormatException ignored) { }
        }
        return out;
    }

    private static double num(String s) { try { return Double.parseDouble(s); } catch (NumberFormatException e) { return 0; } }

    // ---------------------------------------------------------------- files
    private JSONArray list(String path) throws Exception {
        JSONArray out = new JSONArray();
        if (path.isEmpty()) {
            for (String[] r : places.roots())
                out.put(new JSONObject().put("name", r[0]).put("path", r[1]).put("isDir", true).put("size", 0).put("mtime", 0));
            return out;
        }
        File[] fs = new File(path).listFiles();
        if (fs == null) throw new IOException(new File(path).isDirectory() ? "No access to this folder. In the agent app on the device: allow access to all files."
                : "Folder not found");
        Arrays.sort(fs, new Comparator<File>() { public int compare(File a, File b) {
            boolean x = a.isDirectory(), y = b.isDirectory();
            return x != y ? (x ? -1 : 1) : a.getName().compareToIgnoreCase(b.getName());
        } });
        for (File f : fs) {
            boolean dir = f.isDirectory();
            out.put(new JSONObject().put("name", f.getName()).put("path", f.getPath()).put("isDir", dir).put("size", dir ? 0 : f.length())
                    .put("mtime", f.lastModified()).put("perms", (dir ? "d" : "-") + (f.canRead() ? "r" : "-") + (f.canWrite() ? "w" : "-") + (f.canExecute() ? "x" : "-"))
                    .put("owner", "").put("group", "").put("mode", "").put("is_link", false));
        }
        return out;
    }

    private static void delete(File f) throws IOException {
        // A link is removed, never what it points to.
        boolean link = !f.getCanonicalFile().equals(new File(f.getAbsoluteFile().getParentFile().getCanonicalFile(), f.getName()));
        File[] kids = link ? null : f.listFiles();
        if (kids != null) for (File k : kids) delete(k);
        if (!f.delete()) throw new IOException((f.exists() ? "Could not be deleted (no permission?): " : "Not found: ") + f.getPath());
    }

    // ---------------------------------------------------------------- terminal
    // An app gets no real terminal device: this one reads a line, runs it and shows the output.
    private final class Term {
        final String id;
        Process p;
        OutputStream in;
        String cwd = home.getPath();
        final StringBuilder line = new StringBuilder();
        final List<String> history = new ArrayList<String>();
        int at = 0;
        String esc = "";
        volatile boolean closed = false;

        Term(String id) { this.id = id; }

        void out(String s) {
            try { link.emit("term-output", new JSONObject().put("id", link.host.get("id")).put("session", id).put("data", s)); }
            catch (Exception ignored) { }
        }

        void open() throws IOException {
            final Process me = start(new File(cwd), shell);
            p = me;
            in = me.getOutputStream();
            Thread t = new Thread(new Runnable() { public void run() { pump(me); } }, "bytera-terminal");
            t.setDaemon(true);
            t.start();
            send("exec 2>&1");
            mark();
        }

        void send(String s) throws IOException { in.write((s + "\n").getBytes("UTF-8")); in.flush(); }

        void mark() throws IOException { send("printf '\\001%s\\002' \"$PWD\""); }       // "ready again" + current folder

        void pump(Process me) {
            java.io.Reader r = null;
            try {
                r = new java.io.InputStreamReader(me.getInputStream(), "UTF-8");
                char[] b = new char[8192];
                StringBuilder dir = null;
                int n;
                while ((n = r.read(b)) > 0) {
                    StringBuilder o = new StringBuilder();
                    for (int i = 0; i < n; i++) {
                        char c = b[i];
                        if (dir != null) {
                            if (c == 2) {
                                cwd = dir.toString();
                                dir = null;
                                o.append("\u001b[32m").append(cwd).append("\u001b[0m $ ");
                            } else dir.append(c);
                        } else if (c == 1) dir = new StringBuilder();
                        else if (c == '\n') o.append("\r\n");
                        else o.append(c);
                    }
                    if (o.length() > 0) out(o.toString());
                }
            } catch (IOException ignored) { }
            if (closed || p != me) return;                                 // Ctrl+C has already started a new one
            synchronized (terms) { terms.remove(id); }
            try { link.emit("term-exit", new JSONObject().put("id", link.host.get("id")).put("session", id)); } catch (Exception ignored) { }
        }

        void kill() { closed = true; Process x = p; if (x != null) x.destroy(); }

        void show(String s) {                                              // replace the typed line (history)
            StringBuilder o = new StringBuilder();
            for (int i = 0; i < line.length(); i++) o.append("\b \b");
            line.setLength(0);
            line.append(s);
            out(o.append(s).toString());
        }

        void type(String s) throws IOException {
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                if (!esc.isEmpty()) {
                    esc += c;
                    if (esc.length() == 2 && c == '[' || esc.length() == 2 && c == 'O') continue;
                    if (c >= '@' && c <= '~' || esc.length() > 12) {
                        if (c == 'A' && at > 0) show(history.get(--at));
                        else if (c == 'B' && at < history.size()) { at++; show(at < history.size() ? history.get(at) : ""); }
                        esc = "";
                    }
                } else if (c == 27) esc = "\u001b";
                else if (c == '\r' || c == '\n') {
                    if (c == '\n' && i > 0 && s.charAt(i - 1) == '\r') continue;
                    String cmd = line.toString();
                    line.setLength(0);
                    out("\r\n");
                    if (!cmd.trim().isEmpty()) history.add(cmd);
                    at = history.size();
                    if (cmd.trim().equals("exit")) { p.destroy(); continue; }
                    send(cmd);
                    mark();
                } else if (c == 127 || c == 8) {
                    if (line.length() > 0) { line.setLength(line.length() - 1); out("\b \b"); }
                } else if (c == 3) {
                    line.setLength(0);
                    out("^C\r\n");
                    Process old = p;
                    open();
                    if (old != null) old.destroy();
                } else if (c == 21) show("");
                else if (c >= 32 || c == 9) { line.append(c); out(String.valueOf(c)); }
            }
        }
    }

    private void term(String ev, JSONObject d) throws Exception {
        String id = d.optString("session");
        Term t;
        synchronized (terms) { t = terms.get(id); }
        if (ev.equals("term-open")) {
            if (id.isEmpty()) return;
            if (t != null) t.kill();
            t = new Term(id);
            synchronized (terms) { terms.put(id, t); }
            t.out("\u001b[90m[Android: commands run with the rights of the agent app]\u001b[0m\r\n");
            t.open();
        } else if (t == null) {
            if (ev.equals("term-input")) link.emit("term-exit", new JSONObject().put("id", link.host.get("id")).put("session", id));
        } else if (ev.equals("term-input")) {
            t.type(d.optString("data"));
        } else if (ev.equals("term-close")) {
            t.kill();
            synchronized (terms) { terms.remove(id); }
        }
    }
}
