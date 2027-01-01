// Facts.java - what the device reports: model, system, load, storage, battery, location.
package net.bytera.rmmagent;

import android.app.ActivityManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.TrafficStats;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Looper;
import android.os.StatFs;
import android.os.SystemClock;
import android.provider.Settings;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

final class Facts {
    private final Context c;
    private long rx, tx, at;

    Facts(Context c) { this.c = c; }

    static String model() {
        String m = Build.MODEL, v = Build.MANUFACTURER;
        return m.toLowerCase().startsWith(v.toLowerCase()) ? m : v.substring(0, 1).toUpperCase() + v.substring(1) + " " + m;
    }

    String name() {
        String n = Settings.Global.getString(c.getContentResolver(), "device_name");
        return n == null || n.trim().isEmpty() ? model() : n.trim();
    }

    private static boolean emulator() {
        return Build.FINGERPRINT.startsWith("generic") || Build.FINGERPRINT.contains("/sdk_") || Build.HARDWARE.equals("ranchu") || Build.HARDWARE.equals("goldfish");
    }

    JSONObject register() throws Exception {
        String name = Agent.prefs(c).getString("name", "");
        return new JSONObject().put("hostname", name.isEmpty() ? name() : name).put("platform", "Android")
                .put("arch", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "").put("release", "Android " + Build.VERSION.RELEASE)
                .put("ip", ip()).put("device_type", emulator() ? "vm" : "physical").put("device_kind", emulator() ? "vm" : "phone");
    }

    private static String ip() {
        String any = "";
        try {
            for (NetworkInterface n : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!n.isUp() || n.isLoopback()) continue;
                for (InetAddress a : Collections.list(n.getInetAddresses())) {
                    if (!(a instanceof Inet4Address) || a.isLinkLocalAddress()) continue;
                    if (n.getName().startsWith("wlan") || n.getName().startsWith("eth")) return a.getHostAddress();
                    any = a.getHostAddress();
                }
            }
        } catch (Exception ignored) { }
        return any;
    }

    private Intent battery() { return c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED)); }

    boolean plugged() { Intent b = battery(); return b != null && b.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0; }

    JSONObject metrics() throws Exception {
        ActivityManager.MemoryInfo m = new ActivityManager.MemoryInfo();
        ((ActivityManager) c.getSystemService(Context.ACTIVITY_SERVICE)).getMemoryInfo(m);
        StatFs s = new StatFs(Environment.getDataDirectory().getPath());
        long total = s.getTotalBytes(), used = total - s.getAvailableBytes();
        JSONObject r = new JSONObject();
        r.put("memTotal", m.totalMem).put("memUsed", m.totalMem - m.availMem).put("diskTotal", total).put("diskUsed", used);
        JSONArray disks = new JSONArray().put(new JSONObject().put("name", T.t("Internal storage", "Interner Speicher")).put("mount", "/data")
                .put("device", "/data").put("fstype", "").put("total", total).put("used", used).put("percent", total > 0 ? Math.round(100.0 * used / total) : 0));
        r.put("disks", disks);
        // The processor load of the whole device is hidden from apps since Android 8 - so it is left out, not guessed.
        int cores = Runtime.getRuntime().availableProcessors();
        r.put("cpuLoad", JSONObject.NULL).put("cpuPerCore", new JSONArray()).put("cpuCores", cores).put("cpuThreads", cores);
        long now = SystemClock.elapsedRealtime(), a = TrafficStats.getTotalRxBytes(), b = TrafficStats.getTotalTxBytes();
        double sec = Math.max(0.001, (now - at) / 1000.0);
        r.put("netIn", at == 0 ? 0 : Math.max(0, Math.round((a - rx) / sec))).put("netOut", at == 0 ? 0 : Math.max(0, Math.round((b - tx) / sec)));
        rx = a; tx = b; at = now;
        r.put("uptime", now / 1000).put("hostname", name()).put("arch", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "");
        String soc = "";
        if (Build.VERSION.SDK_INT >= 31) try {
            soc = Build.class.getField("SOC_MANUFACTURER").get(null) + " " + Build.class.getField("SOC_MODEL").get(null);
        } catch (Exception ignored) { }
        r.put("cpuModel", (model() + (soc.isEmpty() || soc.contains("unknown") ? "" : " (" + soc + ")")));
        Intent i = battery();
        if (i != null) {
            int level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            if (level >= 0 && i.getBooleanExtra(BatteryManager.EXTRA_PRESENT, true))
                r.put("battery", new JSONObject().put("percent", Math.round(100.0 * level / Math.max(1, scale)))
                        .put("plugged", i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0));
        }
        return r;
    }

    // ================================================================ location
    static boolean mayLocate(Context c) {
        return c.checkSelfPermission("android.permission.ACCESS_FINE_LOCATION") == PackageManager.PERMISSION_GRANTED
                || c.checkSelfPermission("android.permission.ACCESS_COARSE_LOCATION") == PackageManager.PERMISSION_GRANTED;
    }

    JSONObject locate(JSONObject d) {
        JSONObject r = new JSONObject();
        try {
            r.put("requestId", d.opt("requestId")).put("wifi", new JSONArray()).put("os", JSONObject.NULL).put("public_ip", JSONObject.NULL);
            if (!mayLocate(c)) return r;
            final LocationManager m = (LocationManager) c.getSystemService(Context.LOCATION_SERVICE);
            final Location[] best = {null};
            final CountDownLatch got = new CountDownLatch(1);
            final LocationListener l = new LocationListener() {
                @Override public void onLocationChanged(Location x) { best[0] = x; got.countDown(); }
                @Override public void onStatusChanged(String p, int s, Bundle b) { }
                @Override public void onProviderEnabled(String p) { }
                @Override public void onProviderDisabled(String p) { }
            };
            for (String p : m.getProviders(true)) {
                Location x = null;
                try { x = m.getLastKnownLocation(p); } catch (SecurityException ignored) { }
                if (x != null && (best[0] == null || x.getTime() > best[0].getTime())) best[0] = x;
            }
            if (best[0] == null || System.currentTimeMillis() - best[0].getTime() > 120000) {
                for (String p : m.getProviders(true)) try { m.requestSingleUpdate(p, l, Looper.getMainLooper()); } catch (SecurityException ignored) { }
                got.await(12, TimeUnit.SECONDS);
                m.removeUpdates(l);
            }
            if (best[0] != null) r.put("os", new JSONObject().put("lat", best[0].getLatitude()).put("lon", best[0].getLongitude())
                    .put("accuracy", best[0].getAccuracy()));
        } catch (Exception e) {
            Agent.note("[geo] " + e);
        }
        return r;
    }
}
