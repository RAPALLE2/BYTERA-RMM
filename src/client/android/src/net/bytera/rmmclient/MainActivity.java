// MainActivity.java - BYTERA RMM Client for Android (no third-party libraries)
// ------------------------------------------------------------------------------
// Flow as in the desktop app:
//   stored device token? -> POST /api/client/session -> dashboard (WebView)
//   otherwise             -> assets/login.html (sign-in incl. SSO + 2FA)
// The session goes to the dashboard via "#client-token=..." (removed from the
// address there immediately). Only the device token is stored - in the private
// app storage, which no other app can access. No password.
//
// Menu (top right): dashboard, remote shell, remote screen (Remote Desktop / VNC),
// relay access, sign out. Remote screen starts, via an intent, the app
// "Remote Desktop" (Microsoft) or a VNC viewer (e.g. bVNC) with a
// forward that is reachable only from this device.
//
// Built with src/client/build_installers.py (aapt, javac, dx, apksigner).

package net.bytera.rmmclient;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Menu;
import android.view.MenuItem;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSession;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

public class MainActivity extends Activity {
    static final String VERSION = "1.0.0";
    static final long REFRESH_MS = 6L * 3600 * 1000;
    static final int REQ_FILE = 42;
    static final int REQ_SAVE = 43;

    WebView web;
    SharedPreferences prefs;
    final Handler ui = new Handler(Looper.getMainLooper());
    String session = "";              // current JWT (in memory only)
    long sessionAt = 0;
    String loginMessage = "";
    ValueCallback<Uri[]> fileCallback;

    // ---- downloads (blob/data/API downloads from the dashboard) -------------
    // The dashboard hands each file over in base64 chunks (window.RMM.fileBegin/
    // fileChunk/fileEnd, see frontend js/app/mobilefiles.js). It is written to
    // the app cache first, then the user picks where to save it (system
    // "Save as" dialog - no storage permission needed).
    final java.util.Map<String, java.io.File> pendingFiles = new java.util.HashMap<String, java.io.File>();
    final java.util.Map<String, java.io.OutputStream> pendingOut = new java.util.HashMap<String, java.io.OutputStream>();
    java.io.File saveFile;          // file waiting for the "Save as" answer
    String saveMime = "application/octet-stream";

    // ---- "Via RMM (tunnel)" ----------------------------------------------------
    final List<CfTunnel> tunnels = new ArrayList<CfTunnel>();

    // ================================================================ Rename
    // Until version 1.7 the app was called "RAPALLE.net RMM" (package net.rapalle.rmmclient). Android
    // treats the new package name as a separate app - the old one stays installed alongside.
    // Offer once at startup to remove it (the sign-in happens here once again).
    static final String LEGACY_PACKAGE = "net.rapalle.rmmclient";

    void offerLegacyRemoval() {
        try {
            getPackageManager().getPackageInfo(LEGACY_PACKAGE, 0);
        } catch (Exception notInstalled) {
            return;
        }
        if (prefs.getBoolean("legacy_dismissed", false)) return;
        new AlertDialog.Builder(this)
            .setTitle("Remove old app?")
            .setMessage("The app is now called BYTERA RMM. The old app \"RAPALLE.net RMM\" is still installed "
                    + "and is no longer needed. Uninstall it now?")
            .setPositiveButton("Uninstall", new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface d, int w) {
                    try {
                        startActivity(new Intent(Intent.ACTION_DELETE, Uri.parse("package:" + LEGACY_PACKAGE)));
                    } catch (Exception ignored) { }
                }
            })
            .setNegativeButton("Later", null)
            .setNeutralButton("Do not ask again", new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface d, int w) {
                    prefs.edit().putBoolean("legacy_dismissed", true).apply();
                }
            })
            .show();
    }

    // ================================================================ Start
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("rmm", Context.MODE_PRIVATE);
        offerLegacyRemoval();
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setUserAgentString(s.getUserAgentString() + " ByteraClient/" + VERSION);
        web.addJavascriptInterface(new Bridge(), "RMM");
        web.setWebViewClient(new WebViewClient() {
            // (String variant: runs on all Android versions, including the newest)
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, String url) {
                Uri u = Uri.parse(url);
                String server = prefs.getString("server", "");
                if (url.startsWith("file:") || url.startsWith("blob:") || (!server.isEmpty() && url.startsWith(server))) {
                    return false;                       // own pages in the app
                }
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;                            // foreign links in the browser
            }

            @Override
            public void onReceivedSslError(WebView v, SslErrorHandler h, SslError e) {
                // the backend's own (self-signed) certificate: accepted by its pinned fingerprint
                String pin = secPin();
                if (!pin.isEmpty()) {
                    try {
                        android.os.Bundle b = android.net.http.SslCertificate.saveState(e.getCertificate());
                        byte[] der = b == null ? null : b.getByteArray("x509-certificate");
                        if (der != null && E2E.sha256Hex(der).equals(pin)) { h.proceed(); return; }
                    } catch (Exception ignored) { }
                }
                if (prefs.getBoolean("insecure", false)) h.proceed(); else h.cancel();
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                // Upload: always offer the system file picker for ANY file type.
                // p.createIntent() narrows to the accept= types (".zip", ".ps1" …),
                // which most phones cannot map to an app -> nothing happened.
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                if (p != null && p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE)
                    pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(pick, "Choose file"), REQ_FILE);
                } catch (ActivityNotFoundException e) {
                    try { startActivityForResult(p.createIntent(), REQ_FILE); }
                    catch (Exception e2) { fileCallback = null; return false; }
                }
                return true;
            }
        });
        // Plain downloads (links/navigations with Content-Disposition): the
        // system download manager, with the session as Authorization header.
        web.setDownloadListener(new android.webkit.DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String disposition, String mime, long length) {
                if (url.startsWith("blob:") || url.startsWith("data:")) {
                    // handled by the page script (mobilefiles.js); ask it to send the data
                    web.evaluateJavascript("window.__rmmSaveUrl && window.__rmmSaveUrl(" + JSONObject.quote(url) + ","
                            + JSONObject.quote(android.webkit.URLUtil.guessFileName(url, disposition, mime)) + ")", null);
                    return;
                }
                try {
                    android.app.DownloadManager.Request r = new android.app.DownloadManager.Request(Uri.parse(url));
                    String name = android.webkit.URLUtil.guessFileName(url, disposition, mime);
                    r.setMimeType(mime);
                    if (!session.isEmpty()) r.addRequestHeader("Authorization", "Bearer " + session);
                    String cookies = android.webkit.CookieManager.getInstance().getCookie(url);
                    if (cookies != null) r.addRequestHeader("Cookie", cookies);
                    r.addRequestHeader("User-Agent", userAgent);
                    r.setTitle(name);
                    r.setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    r.setDestinationInExternalFilesDir(MainActivity.this, android.os.Environment.DIRECTORY_DOWNLOADS, name);
                    ((android.app.DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE)).enqueue(r);
                    toast("Downloading " + name + " …");
                } catch (Exception e) {
                    message("Download", "Download failed: " + e.getMessage());
                }
            }
        });
        startFlow();
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_FILE && fileCallback != null) {
            Uri[] result = null;
            if (res == RESULT_OK && data != null) {
                if (data.getClipData() != null) {                  // several files
                    android.content.ClipData cd = data.getClipData();
                    result = new Uri[cd.getItemCount()];
                    for (int i = 0; i < cd.getItemCount(); i++) result[i] = cd.getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    result = new Uri[] { data.getData() };
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
            return;
        }
        if (req == REQ_SAVE) {
            final java.io.File f = saveFile;
            saveFile = null;
            if (f == null) return;
            if (res != RESULT_OK || data == null || data.getData() == null) { f.delete(); return; }
            final Uri target = data.getData();
            new Thread(new Runnable() { public void run() {
                try {
                    InputStream in = new java.io.FileInputStream(f);
                    OutputStream out = getContentResolver().openOutputStream(target);
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    out.close(); in.close();
                    ui.post(new Runnable() { public void run() { toast("Saved: " + f.getName()); }});
                } catch (final Exception e) {
                    ui.post(new Runnable() { public void run() { message("Download", "Could not save: " + e.getMessage()); }});
                } finally { f.delete(); }
            }}).start();
            return;
        }
        super.onActivityResult(req, res, data);
    }

    void toast(String text) {
        android.widget.Toast.makeText(this, text, android.widget.Toast.LENGTH_LONG).show();
    }

    /** "Save as" (Storage Access Framework) for a file prepared in the cache. */
    void askSave(java.io.File f, String mime) {
        saveFile = f;
        saveMime = mime == null || mime.isEmpty() ? "application/octet-stream" : mime;
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType(saveMime);
        i.putExtra(Intent.EXTRA_TITLE, f.getName());
        try { startActivityForResult(i, REQ_SAVE); }
        catch (ActivityNotFoundException e) { saveFile = null; message("Download", "No file manager available to save " + f.getName()); }
    }

    // ---------------------------------------------------------------- tunnel
    /** Start "Via RMM (tunnel)": local port -> Cloudflare -> agent, then open the app. */
    void startTunnel(final JSONObject fw, final String proto, final String user) {
        new Thread(new Runnable() { public void run() {
            try {
                final CfTunnel t = new CfTunnel(fw.getString("hostname"), fw.getString("token_id"),
                        fw.getString("token_secret"), fw.optString("lease"), new CfTunnel.Listener() {
                    public void onError(final String m) { ui.post(new Runnable() { public void run() {
                        toast("Tunnel: " + m); }}); }
                });
                final int port = t.start();
                t.probe();                                       // token/hostname ok? (clear error otherwise)
                synchronized (tunnels) { tunnels.add(t); }
                startLeasePing(t);
                ui.post(new Runnable() { public void run() {
                    toast("Tunnel active: " + t.describe());
                    invalidateOptionsMenu();
                    openRemote(proto, "127.0.0.1", port, user);
                }});
            } catch (final Exception e) {
                ui.post(new Runnable() { public void run() { message("Remote access", "Tunnel could not be opened: " + e.getMessage()); }});
            }
        }}).start();
    }

    /** Keep the server-side lease alive while the tunnel is open (like the desktop app). */
    void startLeasePing(final CfTunnel t) {
        Thread th = new Thread(new Runnable() { public void run() {
            while (!t.closed) {
                try { Thread.sleep(60000); } catch (InterruptedException e) { return; }
                if (t.closed || t.lease.isEmpty()) return;
                try { http("POST", "/api/client/tunnel/" + URLEncoder.encode(t.lease, "UTF-8") + "/ping", "{}", true); }
                catch (HttpError e) {
                    if (e.status == 404) { closeTunnel(t, false); return; }
                } catch (Exception ignored) { }
            }
        }}, "cf-tunnel-lease");
        th.setDaemon(true);
        th.start();
    }

    void closeTunnel(final CfTunnel t, final boolean release) {
        t.close();
        synchronized (tunnels) { tunnels.remove(t); }
        if (release && !t.lease.isEmpty()) {
            new Thread(new Runnable() { public void run() {
                try { http("DELETE", "/api/client/tunnel/" + URLEncoder.encode(t.lease, "UTF-8"), null, true); }
                catch (Exception ignored) { }
            }}).start();
        }
        ui.post(new Runnable() { public void run() { invalidateOptionsMenu(); }});
    }

    @Override
    protected void onDestroy() {
        List<CfTunnel> copy;
        synchronized (tunnels) { copy = new ArrayList<CfTunnel>(tunnels); }
        for (CfTunnel t : copy) closeTunnel(t, true);
        super.onDestroy();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!session.isEmpty() && System.currentTimeMillis() - sessionAt > REFRESH_MS) refreshSession(false);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    void startFlow() {
        if (prefs.getString("server", "").isEmpty() || prefs.getString("device_token", "").isEmpty()) {
            showLogin("");
            return;
        }
        refreshSession(true);
    }

    void showLogin(String message) {
        loginMessage = message == null ? "" : message;
        session = "";
        invalidateOptionsMenu();
        web.loadUrl("file:///android_asset/login.html");
    }

    void showDashboard(String solo, String clientId) {
        String server = prefs.getString("server", "");
        String q = "";
        try {
            if ("console".equals(solo)) q = "?solo=console&via=client";      // RMM console, without a device
            else if (solo != null) q = "?solo=" + URLEncoder.encode(solo, "UTF-8") + "&client=" + URLEncoder.encode(clientId, "UTF-8");
        } catch (Exception ignored) { }
        web.loadUrl(server + "/" + q + "#client-token=" + session);
        invalidateOptionsMenu();
    }

    /** Exchange the device token for a fresh session. */
    void refreshSession(final boolean thenShowDashboard) {
        new Thread(new Runnable() {
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    body.put("device_token", prefs.getString("device_token", ""));
                    body.put("app_version", VERSION);
                    JSONObject r = new JSONObject(http("POST", "/api/client/session", body.toString(), false));
                    session = r.getString("access_token");
                    sessionAt = System.currentTimeMillis();
                    ui.post(new Runnable() { public void run() {
                        if (prefs.getBoolean("auto_update", true)
                                && System.currentTimeMillis() - prefs.getLong("update_checked", 0) > REFRESH_MS) checkUpdate(false);
                        if (thenShowDashboard) showDashboard(null, null);
                        else web.evaluateJavascript("localStorage.setItem('rmm_token'," + JSONObject.quote(session) + ")", null);
                    }});
                } catch (final HttpError e) {
                    ui.post(new Runnable() { public void run() {
                        if (e.status == 401) {
                            prefs.edit().remove("device_token").remove("device_id").apply();
                            showLogin("Please sign in again: " + e.getMessage());
                        } else showLogin("Server not reachable: " + e.getMessage());
                    }});
                } catch (final Exception e) {
                    ui.post(new Runnable() { public void run() { showLogin("Server not reachable: " + e.getMessage()); }});
                }
            }
        }).start();
    }

    // ================================================================ JavaScript bridge (login page)
    class Bridge {
        /** Dashboard (module "client"): redeem the launch ticket and open RDP/VNC/SSH externally
         *  or show the RMM terminal. The ticket belongs to the signed-in user. */
        @JavascriptInterface
        public void launch(final String ticket) {
            new Thread(new Runnable() { public void run() {
                try {
                    final JSONObject p = new JSONObject(http("POST", "/api/client/launch/" + URLEncoder.encode(ticket, "UTF-8"), "{}", true));
                    final String proto = p.optString("protocol");
                    if (proto.equals("shell")) {
                        ui.post(new Runnable() { public void run() { showDashboard("terminal", p.optString("client_id")); }});
                        return;
                    }
                    final JSONObject fw = new JSONObject(http("POST", "/api/client/connect", p.toString(), true));
                    if (fw.optBoolean("tunnel")) {           // "Via RMM (tunnel)": own WebSocket tunnel (CfTunnel)
                        startTunnel(fw, proto, fw.optString("user", p.optString("user")));
                        return;
                    }
                    ui.post(new Runnable() { public void run() {
                        openRemote(proto, fw.optString("host"), fw.optInt("port"), fw.optString("user", p.optString("user")));
                    }});
                } catch (final Exception e) {
                    ui.post(new Runnable() { public void run() { message("Remote access", e.getMessage()); }});
                }
            }}).start();
        }

        /** VPN (module "vpn"): hand your own tunnel to the WireGuard app.
         *  The file comes via a dedicated ContentProvider (name = tunnelname.conf);
         *  Android shows the "Open with" chooser -> WireGuard -> "Import". */
        @JavascriptInterface
        public void wgImport(final String tunnelId) {
            new Thread(new Runnable() { public void run() {
                try {
                    JSONObject my = new JSONObject(http("GET", "/api/vpn/my", null, true));
                    org.json.JSONArray arr = my.optJSONArray("tunnels");
                    JSONObject t = null;
                    for (int i = 0; arr != null && i < arr.length(); i++) {
                        if (arr.getJSONObject(i).optString("tunnel").equals(tunnelId)) { t = arr.getJSONObject(i); break; }
                    }
                    if (t == null) throw new Exception("The VPN tunnel was not found or has expired.");
                    final String name = t.optString("iface");
                    java.io.File dir = new java.io.File(getCacheDir(), "wg");
                    dir.mkdirs();
                    java.io.File f = new java.io.File(dir, name + ".conf");
                    java.io.FileOutputStream out = new java.io.FileOutputStream(f);
                    out.write(t.optString("conf").getBytes("UTF-8"));
                    out.close();
                    ui.post(new Runnable() { public void run() { openWireGuard(name); }});
                } catch (final Exception e) {
                    ui.post(new Runnable() { public void run() { message("VPN", e.getMessage()); }});
                }
            }}).start();
        }

        /** Switch the tunnel on/off in the WireGuard app (the WireGuard setting
         *  "Allow remote control from apps" must be enabled once). */
        @JavascriptInterface
        public void wgSet(final String name, final boolean up) {
            ui.post(new Runnable() { public void run() {
                Intent i = new Intent(up ? "com.wireguard.android.action.SET_TUNNEL_UP" : "com.wireguard.android.action.SET_TUNNEL_DOWN");
                i.setPackage("com.wireguard.android");
                i.putExtra("tunnel", name);
                sendBroadcast(i);
                android.widget.Toast.makeText(MainActivity.this, up ? "WireGuard: connecting " + name + " …"
                    : "WireGuard: disconnecting " + name + " …", android.widget.Toast.LENGTH_LONG).show();
            }});
        }

        /** Download from the dashboard, part 1: announce a file -> id. */
        @JavascriptInterface
        public String fileBegin(String name, String mime) {
            try {
                String safe = (name == null || name.trim().isEmpty() ? "download" : name.trim())
                        .replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
                if (safe.length() > 120) safe = safe.substring(0, 120);
                java.io.File dir = new java.io.File(getCacheDir(), "downloads");
                dir.mkdirs();
                String id = Long.toHexString(System.nanoTime());
                java.io.File f = new java.io.File(dir, safe);
                synchronized (pendingFiles) {
                    pendingFiles.put(id, f);
                    pendingOut.put(id, new java.io.FileOutputStream(f));
                }
                saveMime = mime;
                return id;
            } catch (Exception e) { return ""; }
        }

        /** Part 2: one base64 chunk. */
        @JavascriptInterface
        public boolean fileChunk(String id, String b64) {
            try {
                OutputStream o;
                synchronized (pendingFiles) { o = pendingOut.get(id); }
                if (o == null) return false;
                o.write(android.util.Base64.decode(b64, android.util.Base64.DEFAULT));
                return true;
            } catch (Exception e) { return false; }
        }

        /** Part 3: done -> system "Save as" dialog. */
        @JavascriptInterface
        public void fileEnd(final String id, final String mime) {
            final java.io.File f;
            synchronized (pendingFiles) {
                f = pendingFiles.remove(id);
                OutputStream o = pendingOut.remove(id);
                try { if (o != null) o.close(); } catch (Exception ignored) { }
            }
            if (f == null) return;
            ui.post(new Runnable() { public void run() { askSave(f, mime); }});
        }

        /** The page asks whether it runs inside this app (download/upload path). */
        @JavascriptInterface
        public int features() { return 1; }

        @JavascriptInterface
        public boolean wgInstalled() {
            try { getPackageManager().getPackageInfo("com.wireguard.android", 0); return true; }
            catch (Exception e) { return false; }
        }

        @JavascriptInterface
        public String prefill() {
            try {
                JSONObject o = new JSONObject();
                o.put("server", prefs.getString("server", ""));
                o.put("username", prefs.getString("username", ""));
                o.put("device_name", prefs.getString("device_name", deviceName()));
                o.put("insecure", prefs.getBoolean("insecure", false));
                o.put("message", loginMessage);
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface
        public String realms(String server, boolean insecure) {
            try {
                prefs.edit().putString("server", normalize(server)).putBoolean("insecure", insecure).apply();
                return http("GET", "/api/auth/realms", null, false);
            } catch (Exception e) { return "[]"; }
        }

        @JavascriptInterface
        public String login(String server, String user, String pass, String realm, String code, String name, boolean insecure) {
            JSONObject out = new JSONObject();
            try {
                prefs.edit().putString("server", normalize(server)).putBoolean("insecure", insecure).apply();
                JSONObject b = new JSONObject();
                b.put("username", user); b.put("password", pass); b.put("realm", realm == null || realm.isEmpty() ? "local" : realm);
                b.put("code", code == null ? "" : code);
                JSONObject lr = new JSONObject(http("POST", "/api/auth/login", b.toString(), false));
                session = lr.getString("token");
                JSONObject d = new JSONObject();
                d.put("name", name == null || name.isEmpty() ? deviceName() : name);
                d.put("platform", "android");
                d.put("os", "Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")");
                d.put("app_version", VERSION);
                JSONObject reg = new JSONObject(http("POST", "/api/client/register", d.toString(), true));
                session = reg.getString("access_token");
                sessionAt = System.currentTimeMillis();
                prefs.edit().putString("username", user).putString("device_name", d.getString("name"))
                        .putString("device_token", reg.getString("device_token"))
                        .putString("device_id", reg.getJSONObject("device").getString("id")).apply();
                ui.post(new Runnable() { public void run() { showDashboard(null, null); }});
                out.put("ok", true);
            } catch (HttpError e) {
                try { out.put("ok", false); out.put("error", e.getMessage()); } catch (Exception ignored) { }
            } catch (Exception e) {
                try { out.put("ok", false); out.put("error", "Server not reachable: " + e.getMessage()); } catch (Exception ignored) { }
            }
            return out.toString();
        }
    }

    // ================================================================ Menu
    static final int M_HOME = 1, M_SHELL = 2, M_RDP = 3, M_VNC = 4, M_RELAY = 5, M_LOGOUT = 6, M_UPDATE = 7, M_AUTOUPD = 8, M_CONSOLE = 9, M_TUNNELS = 10;

    @Override
    public boolean onCreateOptionsMenu(Menu m) {
        m.clear();
        if (session.isEmpty()) return true;
        m.add(0, M_HOME, 0, "Dashboard");
        m.add(0, M_SHELL, 1, "Remote shell …");
        m.add(0, M_CONSOLE, 1, "RMM console");
        m.add(0, M_RDP, 2, "Remote screen (Remote Desktop) …");
        m.add(0, M_VNC, 3, "Remote screen (VNC) …");
        m.add(0, M_RELAY, 4, "Relay access");
        m.add(0, M_UPDATE, 5, "Check for updates (" + VERSION + ")");
        m.add(0, M_AUTOUPD, 6, "Check for updates automatically").setCheckable(true)
                .setChecked(prefs.getBoolean("auto_update", true));
        int nt;
        synchronized (tunnels) { nt = tunnels.size(); }
        if (nt > 0) m.add(0, M_TUNNELS, 7, "Close tunnels (" + nt + ")");
        m.add(0, M_LOGOUT, 8, "Sign out this device");
        return true;
    }

    @Override
    public boolean onPrepareOptionsMenu(Menu m) { return onCreateOptionsMenu(m); }

    @Override
    public boolean onOptionsItemSelected(MenuItem item) {
        switch (item.getItemId()) {
            case M_HOME: showDashboard(null, null); return true;
            case M_TUNNELS: {
                List<CfTunnel> copy;
                synchronized (tunnels) { copy = new ArrayList<CfTunnel>(tunnels); }
                for (CfTunnel t : copy) closeTunnel(t, true);
                toast("Tunnels closed");
                return true;
            }
            case M_CONSOLE: showDashboard("console", ""); return true;
            case M_SHELL: chooseClient("Remote shell", true, new OnClient() { public void chosen(JSONObject c) {
                showDashboard("terminal", c.optString("id")); }}); return true;
            // Remote screen: also offline agents - a direct connection (local IP / VPN) needs no agent
            case M_RDP: chooseClient("Remote screen via Remote Desktop", false, new OnClient() { public void chosen(JSONObject c) {
                screen(c, "rdp"); }}); return true;
            case M_VNC: chooseClient("Remote screen via VNC", false, new OnClient() { public void chosen(JSONObject c) {
                screen(c, "vnc"); }}); return true;
            case M_RELAY: relayInfo(); return true;
            case M_LOGOUT: logout(); return true;
            case M_UPDATE: checkUpdate(true); return true;
            case M_AUTOUPD:
                boolean on = !prefs.getBoolean("auto_update", true);
                prefs.edit().putBoolean("auto_update", on).apply();
                item.setChecked(on);
                return true;
        }
        return super.onOptionsItemSelected(item);
    }

    interface OnClient { void chosen(JSONObject c); }

    void chooseClient(final String title, final boolean onlineOnly, final OnClient cb) {
        new Thread(new Runnable() { public void run() {
            try {
                JSONArray all = new JSONArray(http("GET", "/api/clients", null, true));
                final List<JSONObject> online = new ArrayList<JSONObject>();
                for (int i = 0; i < all.length(); i++)
                    if (!onlineOnly || all.getJSONObject(i).optBoolean("online")) online.add(all.getJSONObject(i));
                Collections.sort(online, new Comparator<JSONObject>() { public int compare(JSONObject a, JSONObject b) {
                    boolean oa = a.optBoolean("online"), ob = b.optBoolean("online");
                    if (oa != ob) return oa ? -1 : 1;
                    return a.optString("hostname").compareToIgnoreCase(b.optString("hostname")); }});
                ui.post(new Runnable() { public void run() {
                    if (online.isEmpty()) { message(title, onlineOnly ? "No device online." : "No devices visible."); return; }
                    String[] labels = new String[online.size()];
                    for (int i = 0; i < labels.length; i++)
                        labels[i] = (online.get(i).optBoolean("online") ? "● " : "○ ") + online.get(i).optString("hostname")
                                + "  (" + online.get(i).optString("platform", "?") + ")"
                                + (online.get(i).optBoolean("online") ? "" : " - offline");
                    new AlertDialog.Builder(MainActivity.this).setTitle(title + " - choose a device")
                            .setItems(labels, new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) {
                                cb.chosen(online.get(w)); }})
                            .setNegativeButton("Cancel", null).show();
                }});
            } catch (final Exception e) {
                ui.post(new Runnable() { public void run() { message(title, e.getMessage()); }});
            }
        }}).start();
    }

    // Remote screen: choose target + port (RMM gateway, local IP, last, custom), default per user+device
    void screen(final JSONObject client, final String protocol) {
        new Thread(new Runnable() { public void run() {
            try {
                final JSONObject info = new JSONObject(http("GET", "/api/client/targets/"
                        + URLEncoder.encode(client.optString("id"), "UTF-8") + "?protocol=" + protocol, null, true));
                ui.post(new Runnable() { public void run() { connectDialog(client, protocol, info); }});
            } catch (final Exception e) {
                ui.post(new Runnable() { public void run() { message("Remote screen", e.getMessage()); }});
            }
        }}).start();
    }

    int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density + 0.5f); }

    void connectDialog(final JSONObject client, final String protocol, final JSONObject info) {
        final int std = info.optInt("standard_port", protocol.equals("rdp") ? 3389 : 5900);
        final JSONObject def = info.optJSONObject("default") == null ? new JSONObject() : info.optJSONObject("default");
        final JSONObject last = info.optJSONObject("last");
        final String localIp = info.optString("local_ip", "");
        final boolean gw = info.optBoolean("gateway_available");

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(20), dp(8), dp(20), 0);
        TextView h1 = new TextView(this); h1.setText("Target"); box.addView(h1);
        final RadioGroup hosts = new RadioGroup(this);
        final RadioButton rGw = new RadioButton(this); rGw.setText("RMM gateway (reachable only from this device)"); rGw.setEnabled(gw);
        final RadioButton rLocal = new RadioButton(this); rLocal.setText("Local IP: " + (localIp.isEmpty() ? "unknown" : localIp));
        rLocal.setEnabled(!localIp.isEmpty());
        final RadioButton rLast = new RadioButton(this);
        final RadioButton rCustom = new RadioButton(this); rCustom.setText("Custom address");
        rGw.setId(1); rLocal.setId(2); rLast.setId(3); rCustom.setId(4);
        hosts.addView(rGw); hosts.addView(rLocal);
        if (last != null) { rLast.setText("Last connection: " + last.optString("display")); hosts.addView(rLast); }
        hosts.addView(rCustom);
        box.addView(hosts);
        final EditText eHost = new EditText(this);
        eHost.setHint("e.g. 10.8.0.25 or pc.company.lan");
        eHost.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        eHost.setText(def.optString("host", ""));
        box.addView(eHost);

        TextView h2 = new TextView(this); h2.setText("Port"); h2.setPadding(0, dp(10), 0, 0); box.addView(h2);
        final RadioGroup ports = new RadioGroup(this);
        ports.setOrientation(RadioGroup.HORIZONTAL);
        final RadioButton pStd = new RadioButton(this); pStd.setText("Standard (" + std + ")"); pStd.setId(11);
        final RadioButton pGw = new RadioButton(this); pGw.setText("Gateway"); pGw.setId(12); pGw.setEnabled(false);
        final RadioButton pCu = new RadioButton(this); pCu.setText("Custom"); pCu.setId(13);
        ports.addView(pStd); ports.addView(pGw); ports.addView(pCu);
        box.addView(ports);
        final EditText ePort = new EditText(this);
        ePort.setHint("Port"); ePort.setInputType(InputType.TYPE_CLASS_NUMBER);
        if (def.optInt("port", 0) > 0) ePort.setText(String.valueOf(def.optInt("port")));
        box.addView(ePort);
        final CheckBox remember = new CheckBox(this); remember.setText("Remember as default for this device");
        box.addView(remember);

        // preselection: stored default, otherwise local IP (or gateway if no IP is known)
        String hm = def.optString("host_mode", localIp.isEmpty() ? "gateway" : "local");
        if (hm.equals("gateway") && !gw) hm = localIp.isEmpty() ? "custom" : "local";
        if (hm.equals("local") && localIp.isEmpty()) hm = gw ? "gateway" : "custom";
        hosts.check(hm.equals("gateway") ? 1 : hm.equals("custom") ? 4 : 2);
        ports.check(def.optString("port_mode", "standard").equals("custom") ? 13 : 11);
        final Runnable sync = new Runnable() { public void run() {
            int h = hosts.getCheckedRadioButtonId();
            boolean fixed = h == 1 || h == 3;
            if (h == 1) ports.check(12); else if (ports.getCheckedRadioButtonId() == 12) ports.check(11);
            pStd.setEnabled(!fixed); pCu.setEnabled(!fixed); ePort.setEnabled(!fixed);
            eHost.setEnabled(h == 4);
        }};
        hosts.setOnCheckedChangeListener(new RadioGroup.OnCheckedChangeListener() {
            public void onCheckedChanged(RadioGroup g, int id) { sync.run(); }});
        sync.run();

        ScrollView sv = new ScrollView(this);
        sv.addView(box);
        new AlertDialog.Builder(this)
                .setTitle((protocol.equals("rdp") ? "Remote Desktop: " : "VNC: ") + client.optString("hostname"))
                .setView(sv)
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Connect", new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) {
                    int h = hosts.getCheckedRadioButtonId();
                    String hostMode = h == 1 ? "gateway" : h == 3 ? "last" : h == 4 ? "custom" : "local";
                    String portMode = ports.getCheckedRadioButtonId() == 13 ? "custom" : "standard";
                    doConnect(client, protocol, hostMode, eHost.getText().toString().trim(), portMode,
                              ePort.getText().toString().trim(), remember.isChecked());
                }})
                .show();
    }

    /** Open RDP / VNC / SSH in the matching app (intent with a URI). */
    void openRemote(String protocol, String h, int port, String user) {
        String uri = protocol.equals("rdp") ? "rdp://full%20address=s:" + h + ":" + port
                : protocol.equals("ssh") ? "ssh://" + (user == null || user.isEmpty() ? "" : Uri.encode(user) + "@") + h + ":" + port
                : "vnc://" + h + ":" + port;
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (ActivityNotFoundException e) {
            String app = protocol.equals("rdp") ? "\"Remote Desktop\" (Microsoft) or \"Windows App\""
                    : protocol.equals("ssh") ? "an SSH client (e.g. \"Termius\" or \"JuiceSSH\")" : "\"bVNC\"";
            message("Remote access", "No matching app found. Please install " + app + " from the Play Store.\n\n"
                    + "Connection: " + h + ":" + port);
        }
    }

    void doConnect(final JSONObject client, final String protocol, final String hostMode, final String host,
                   final String portMode, final String portText, final boolean remember) {
        new Thread(new Runnable() { public void run() {
            try {
                JSONObject b = new JSONObject();
                b.put("client_id", client.optString("id")); b.put("protocol", protocol);
                b.put("host_mode", hostMode); b.put("host", host); b.put("port_mode", portMode);
                if (portMode.equals("custom")) {
                    try { b.put("port", Integer.parseInt(portText)); } catch (NumberFormatException e) { b.put("port", 0); }
                }
                b.put("remember", remember);
                final JSONObject fw = new JSONObject(http("POST", "/api/client/connect", b.toString(), true));
                if (fw.optBoolean("tunnel")) { startTunnel(fw, protocol, ""); return; }
                ui.post(new Runnable() { public void run() {
                    openRemote(protocol, fw.optString("host"), fw.optInt("port"), "");
                }});
            } catch (final Exception e) {
                ui.post(new Runnable() { public void run() { message("Remote screen", e.getMessage()); }});
            }
        }}).start();
    }

    // ================================================================ Updates
    static int[] vt(String v) {
        String[] p = (v == null ? "0" : v).split("\\.");
        int[] out = new int[3];
        for (int i = 0; i < 3 && i < p.length; i++) { try { out[i] = Integer.parseInt(p[i].trim()); } catch (Exception e) { out[i] = 0; } }
        return out;
    }

    static boolean newer(String a, String b) {          // a > b ?
        int[] x = vt(a), y = vt(b);
        for (int i = 0; i < 3; i++) if (x[i] != y[i]) return x[i] > y[i];
        return false;
    }

    /** Check the newest APK on the server; offer it if newer (download via the browser). */
    void checkUpdate(final boolean manual) {
        new Thread(new Runnable() { public void run() {
            try {
                JSONObject info = new JSONObject(http("GET", "/client-dist/info", null, false));
                JSONArray files = info.optJSONArray("files");
                JSONObject best = null;
                for (int i = 0; files != null && i < files.length(); i++) {
                    JSONObject f = files.getJSONObject(i);
                    if (!"android".equals(f.optString("platform")) || !".apk".equals(f.optString("ext"))) continue;
                    if (best == null || newer(f.optString("version"), best.optString("version"))) best = f;
                }
                prefs.edit().putLong("update_checked", System.currentTimeMillis()).apply();
                final JSONObject apk = best;
                ui.post(new Runnable() { public void run() {
                    if (apk == null || !newer(apk.optString("version"), VERSION)) {
                        if (manual) message("Update", apk == null ? "No Android app is available on the server."
                                : "The app is up to date (version " + VERSION + ").");
                        return;
                    }
                    final String url = prefs.getString("server", "") + apk.optString("url");
                    new AlertDialog.Builder(MainActivity.this).setTitle("Update available")
                            .setMessage("Version " + apk.optString("version") + " is available (installed: " + VERSION + ").\n\n"
                                    + "The new app is downloaded; then open the file and choose \"Update\".")
                            .setPositiveButton("Download", new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) {
                                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); }
                                catch (Exception e) { message("Update", "Download could not be started: " + url); }
                            }})
                            .setNegativeButton("Later", null).show();
                }});
            } catch (final Exception e) {
                if (manual) ui.post(new Runnable() { public void run() { message("Update", "Search failed: " + e.getMessage()); }});
            }
        }}).start();
    }

    void relayInfo() {
        message("Relay access",
                "Android does not allow apps to mount network drives. Use the explorer in the dashboard (relay or Spaces) "
                + "or a file app with WebDAV (e.g. \"Material Files\"):\n\n"
                + prefs.getString("server", "") + "/dav/\nUser: " + prefs.getString("username", "")
                + "\nPassword: your normal password");
    }

    void logout() {
        new AlertDialog.Builder(this).setTitle("Sign out")
                .setMessage("Sign out this device? The stored sign-in will be deleted.")
                .setPositiveButton("Sign out", new DialogInterface.OnClickListener() { public void onClick(DialogInterface d, int w) {
                    final String id = prefs.getString("device_id", "");
                    new Thread(new Runnable() { public void run() {
                        try { if (!id.isEmpty()) http("DELETE", "/api/client/devices/" + URLEncoder.encode(id, "UTF-8"), null, true); }
                        catch (Exception ignored) { }
                        ui.post(new Runnable() { public void run() {
                            prefs.edit().remove("device_token").remove("device_id").apply();
                            web.evaluateJavascript("localStorage.removeItem('rmm_token')", null);
                            showLogin("Signed out.");
                        }});
                    }}).start();
                }})
                .setNegativeButton("Cancel", null).show();
    }

    void message(String title, String msg) {
        new AlertDialog.Builder(this).setTitle(title).setMessage(msg).setPositiveButton("OK", null).show();
    }

    // ================================================================ HTTP
    static class HttpError extends Exception {
        final int status;
        HttpError(String m, int s) { super(m); status = s; }
    }

    static String normalize(String s) {
        s = s == null ? "" : s.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        if (!s.isEmpty() && !s.contains("://")) s = "https://" + s;
        return s;
    }

    String deviceName() {
        String m = (Build.MANUFACTURER + " " + Build.MODEL).trim();
        return m.isEmpty() ? "Android device" : Character.toUpperCase(m.charAt(0)) + m.substring(1);
    }

    // ---------------------------------------------------------------- encryption (E2E.java)
    // The server's PUBLIC key and TLS fingerprint are learned on first contact and pinned.
    String secKey() { return prefs.getString("sec_key|" + prefs.getString("server", ""), ""); }
    String secPin() { return prefs.getString("sec_pin|" + prefs.getString("server", ""), ""); }

    void learnSecurity(String server) {
        if (!prefs.getString("sec_key|" + server, "").isEmpty()) return;
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(server + "/api/security/info").openConnection();
            secureTls(c);
            c.setConnectTimeout(10000);
            c.setReadTimeout(10000);
            if (c.getResponseCode() != 200) return;
            JSONObject o = new JSONObject(new String(readAll(c.getInputStream()), "UTF-8"));
            String k = o.optString("key", "");
            if (!k.isEmpty()) prefs.edit().putString("sec_key|" + server, k)
                    .putString("sec_pin|" + server, o.optString("tls_pin", "")).apply();
        } catch (Exception ignored) { }
    }

    /** https: normal CA check OR the pinned fingerprint of the backend's own certificate. */
    void secureTls(HttpURLConnection conn) throws Exception {
        if (!(conn instanceof HttpsURLConnection)) return;
        HttpsURLConnection c = (HttpsURLConnection) conn;
        final String pin = secPin();
        if (pin.isEmpty()) {
            if (prefs.getBoolean("insecure", false)) trustAll(c);
            return;
        }
        javax.net.ssl.TrustManagerFactory tmf = javax.net.ssl.TrustManagerFactory.getInstance(
                javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm());
        tmf.init((java.security.KeyStore) null);
        final X509TrustManager system = (X509TrustManager) tmf.getTrustManagers()[0];
        TrustManager[] tm = new TrustManager[]{ new X509TrustManager() {
            public void checkClientTrusted(X509Certificate[] a, String b) throws java.security.cert.CertificateException {
                system.checkClientTrusted(a, b);
            }
            public void checkServerTrusted(X509Certificate[] a, String b) throws java.security.cert.CertificateException {
                try { if (a.length > 0 && E2E.sha256Hex(a[0].getEncoded()).equals(pin)) return; }
                catch (Exception ignored) { }
                system.checkServerTrusted(a, b);
            }
            public X509Certificate[] getAcceptedIssuers() { return system.getAcceptedIssuers(); }
        }};
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tm, new java.security.SecureRandom());
        c.setSSLSocketFactory(ctx.getSocketFactory());
        final HostnameVerifier dflt = HttpsURLConnection.getDefaultHostnameVerifier();
        c.setHostnameVerifier(new HostnameVerifier() { public boolean verify(String h, SSLSession s) {
            try {
                java.security.cert.Certificate[] chain = s.getPeerCertificates();
                if (chain.length > 0 && E2E.sha256Hex(chain[0].getEncoded()).equals(pin)) return true;
            } catch (Exception ignored) { }
            return dflt.verify(h, s);
        }});
    }

    static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        if (in == null) return new byte[0];
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
        in.close();
        return bo.toByteArray();
    }

    /** One API call inside the encrypted envelope (POST /api/e2e). */
    String httpE2E(String server, String key, String method, String path, String body, boolean auth) throws Exception {
        JSONObject h = new JSONObject();
        h.put("Accept", "application/json");
        if (auth && !session.isEmpty()) h.put("Authorization", "Bearer " + session);
        if (body != null) h.put("Content-Type", "application/json");
        JSONObject req = new JSONObject();
        req.put("m", method);
        req.put("p", path);
        req.put("h", h);
        req.put("ts", System.currentTimeMillis() / 1000.0);
        if (body != null) req.put("b", android.util.Base64.encodeToString(body.getBytes("UTF-8"), android.util.Base64.NO_WRAP));
        E2E env = new E2E(android.util.Base64.decode(key, android.util.Base64.DEFAULT));
        HttpURLConnection c = (HttpURLConnection) new URL(server + "/api/e2e").openConnection();
        secureTls(c);
        c.setRequestMethod("POST");
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/octet-stream");
        c.setRequestProperty("User-Agent", "ByteraClient-Android/" + VERSION);
        OutputStream os = c.getOutputStream();
        os.write(env.request(req.toString().getBytes("UTF-8")));
        os.close();
        int code = c.getResponseCode();
        if (code == 409) throw new HttpError("The server presents a DIFFERENT key than the one stored - possible attack. "
                + "If the server was reinstalled: remove the server in the app and add it again.", 409);
        if (code == 404) throw new HttpError("The server no longer accepts encrypted requests - possible attack.", 404);
        if (code >= 400) throw new HttpError("Encrypted request failed (HTTP " + code + ")", code);
        JSONObject out = new JSONObject(new String(env.response(readAll(c.getInputStream())), "UTF-8"));
        int status = out.optInt("s", 0);
        String text = new String(android.util.Base64.decode(out.optString("b", ""), android.util.Base64.DEFAULT), "UTF-8");
        if (status >= 400) {
            String detail = "HTTP " + status;
            try { detail = new JSONObject(text).optString("detail", detail); } catch (Exception ignored) { }
            throw new HttpError(detail, status);
        }
        return text.isEmpty() ? "null" : text;
    }

    String http(String method, String path, String body, boolean auth) throws Exception {
        String server = prefs.getString("server", "");
        if (server.isEmpty()) throw new HttpError("Please enter the server address", 0);
        learnSecurity(server);
        String key = secKey();
        if (!key.isEmpty()) return httpE2E(server, key, method, path, body, auth);
        HttpURLConnection c = (HttpURLConnection) new URL(server + path).openConnection();
        secureTls(c);
        c.setRequestMethod(method);
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setRequestProperty("Accept", "application/json");
        c.setRequestProperty("User-Agent", "ByteraClient-Android/" + VERSION);
        if (auth && !session.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + session);
        if (body != null) {
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            OutputStream os = c.getOutputStream();
            os.write(body.getBytes("UTF-8"));
            os.close();
        }
        int code = c.getResponseCode();
        InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        String text = "";
        if (in != null) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            in.close();
            text = bo.toString("UTF-8");
        }
        if (code >= 400) {
            String detail = "HTTP " + code;
            try { detail = new JSONObject(text).optString("detail", detail); } catch (Exception ignored) { }
            throw new HttpError(detail, code);
        }
        return text.isEmpty() ? "null" : text;
    }

    static void trustAll(HttpsURLConnection c) throws Exception {
        TrustManager[] tm = new TrustManager[]{ new X509TrustManager() {
            public void checkClientTrusted(X509Certificate[] a, String b) { }
            public void checkServerTrusted(X509Certificate[] a, String b) { }
            public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        }};
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tm, new java.security.SecureRandom());
        c.setSSLSocketFactory(ctx.getSocketFactory());
        c.setHostnameVerifier(new HostnameVerifier() { public boolean verify(String h, SSLSession s) { return true; } });
    }

    /** Hand the configuration to WireGuard: first "Open with" (WireGuard imports .conf files),
     *  otherwise "Share". If WireGuard is missing, go to the Play Store. */
    void openWireGuard(String name) {
        boolean wg = false;
        try { getPackageManager().getPackageInfo("com.wireguard.android", 0); wg = true; } catch (Exception e) { /* missing */ }
        if (!wg) {
            message("VPN", "Please install the \"WireGuard\" app first, then tap again.");
            try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=com.wireguard.android"))); }
            catch (Exception e) { /* no store */ }
            return;
        }
        Uri uri = Uri.parse("content://net.bytera.rmmclient.conf/" + name + ".conf");
        Intent view = new Intent(Intent.ACTION_VIEW);
        view.setDataAndType(uri, "application/x-wireguard-config");
        view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        view.setPackage("com.wireguard.android");
        try {
            startActivity(view);
            return;
        } catch (ActivityNotFoundException e) { /* next way */ }
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("application/octet-stream");
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivity(Intent.createChooser(send, "Hand tunnel \"" + name + "\" to WireGuard"));
            android.widget.Toast.makeText(this, "In WireGuard choose \"Import\"; then \"Connect\" in the RMM.",
                android.widget.Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            message("VPN", "WireGuard could not accept the file. Alternatively scan the QR code in the dashboard with WireGuard.");
        }
    }

    /** Serves the tunnel files from the cache to WireGuard (read-only, only via sharing). */
    public static class ConfProvider extends android.content.ContentProvider {
        @Override public boolean onCreate() { return true; }
        private java.io.File file(Uri uri) {
            String n = uri.getLastPathSegment();
            if (n == null || n.contains("/") || n.contains("..")) return null;
            return new java.io.File(new java.io.File(getContext().getCacheDir(), "wg"), n);
        }
        @Override public android.database.Cursor query(Uri uri, String[] proj, String sel, String[] args, String sort) {
            java.io.File f = file(uri);
            android.database.MatrixCursor c = new android.database.MatrixCursor(
                new String[] {android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE});
            if (f != null && f.exists()) c.addRow(new Object[] {f.getName(), f.length()});
            return c;
        }
        @Override public String getType(Uri uri) { return "application/x-wireguard-config"; }
        @Override public android.os.ParcelFileDescriptor openFile(Uri uri, String mode) throws java.io.FileNotFoundException {
            java.io.File f = file(uri);
            if (f == null || !f.exists()) throw new java.io.FileNotFoundException();
            return android.os.ParcelFileDescriptor.open(f, android.os.ParcelFileDescriptor.MODE_READ_ONLY);
        }
        @Override public Uri insert(Uri uri, android.content.ContentValues v) { return null; }
        @Override public int delete(Uri uri, String s, String[] a) { return 0; }
        @Override public int update(Uri uri, android.content.ContentValues v, String s, String[] a) { return 0; }
    }
}
