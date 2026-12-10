// CfTunnel.java - "Via RMM (tunnel)" on Android, without cloudflared
// ------------------------------------------------------------------------------
// The desktop app starts "cloudflared access tcp". That binary does not exist
// for Android, so this class does the same in plain Java:
//
//   local app (Remote Desktop / VNC / SSH)  ->  127.0.0.1:<port>  (ServerSocket)
//        -> per connection a WebSocket  wss://<hostname>/  with the Cloudflare
//           Access service token (Cf-Access-Client-Id / -Secret headers)
//        -> raw TCP bytes as binary WebSocket frames, both directions
//
// This is exactly the protocol of cloudflared's "access tcp" (carrier):
// one WebSocket per TCP connection, binary messages carry the stream.
// No third-party libraries (RFC 6455 client implemented below).
package net.bytera.rmmclient;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

public class CfTunnel {
    public interface Listener { void onError(String message); }

    final String hostname, tokenId, tokenSecret;
    final String lease;
    final Listener listener;
    ServerSocket server;
    volatile boolean closed = false;
    final List<Socket> open = new ArrayList<Socket>();
    final SecureRandom rnd = new SecureRandom();
    volatile long lastUse = System.currentTimeMillis();

    public CfTunnel(String hostname, String tokenId, String tokenSecret, String lease, Listener listener) {
        this.hostname = hostname;
        this.tokenId = tokenId;
        this.tokenSecret = tokenSecret;
        this.lease = lease;
        this.listener = listener;
    }

    /** Opens the local port (127.0.0.1 only) and returns it. */
    public int start() throws IOException {
        server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        Thread t = new Thread(new Runnable() { public void run() { acceptLoop(); } }, "cf-tunnel-accept");
        t.setDaemon(true);
        t.start();
        return server.getLocalPort();
    }

    public int port() { return server == null ? 0 : server.getLocalPort(); }

    public void close() {
        closed = true;
        try { if (server != null) server.close(); } catch (IOException ignored) { }
        synchronized (open) {
            for (Socket s : open) { try { s.close(); } catch (IOException ignored) { } }
            open.clear();
        }
    }

    /** Quick reachability test: one WebSocket handshake (true = accepted). */
    public void probe() throws IOException {
        Socket ws = connectWs();
        try { ws.close(); } catch (IOException ignored) { }
    }

    void acceptLoop() {
        while (!closed) {
            final Socket local;
            try { local = server.accept(); } catch (IOException e) { break; }
            lastUse = System.currentTimeMillis();
            Thread t = new Thread(new Runnable() { public void run() { handle(local); } }, "cf-tunnel-conn");
            t.setDaemon(true);
            t.start();
        }
    }

    void track(Socket s, boolean add) {
        synchronized (open) { if (add) open.add(s); else open.remove(s); }
    }

    void handle(final Socket local) {
        Socket ws = null;
        track(local, true);
        try {
            local.setTcpNoDelay(true);
            ws = connectWs();
            track(ws, true);
            final Socket wsF = ws;
            final InputStream wsIn = new BufferedInputStream(ws.getInputStream());
            final OutputStream wsOut = ws.getOutputStream();
            final InputStream lin = local.getInputStream();
            final OutputStream lout = local.getOutputStream();
            // WebSocket -> local app
            Thread down = new Thread(new Runnable() { public void run() {
                try { pumpDown(wsIn, wsOut, lout); }
                catch (IOException ignored) { }
                finally { quietClose(local); quietClose(wsF); }
            }}, "cf-tunnel-down");
            down.setDaemon(true);
            down.start();
            // local app -> WebSocket
            byte[] buf = new byte[16384];
            int n;
            while ((n = lin.read(buf)) > 0) {
                lastUse = System.currentTimeMillis();
                sendFrame(wsOut, 0x2, buf, n);
            }
            try { sendFrame(wsOut, 0x8, new byte[0], 0); } catch (IOException ignored) { }
        } catch (IOException e) {
            if (!closed && listener != null) listener.onError(e.getMessage());
        } finally {
            quietClose(local);
            if (ws != null) quietClose(ws);
            track(local, false);
            if (ws != null) track(ws, false);
        }
    }

    static void quietClose(Socket s) { try { s.close(); } catch (IOException ignored) { } }

    Socket connectWs() throws IOException {
        SSLSocketFactory f = (SSLSocketFactory) SSLSocketFactory.getDefault();
        SSLSocket s = (SSLSocket) f.createSocket(hostname, 443);   // SNI = hostname
        s.setTcpNoDelay(true);
        s.setSoTimeout(20000);
        s.startHandshake();
        byte[] keyRaw = new byte[16];
        rnd.nextBytes(keyRaw);
        String key = android.util.Base64.encodeToString(keyRaw, android.util.Base64.NO_WRAP);
        String req = "GET / HTTP/1.1\r\n"
                + "Host: " + hostname + "\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + key + "\r\n"
                + "Sec-WebSocket-Version: 13\r\n"
                + "Cf-Access-Client-Id: " + tokenId + "\r\n"
                + "Cf-Access-Client-Secret: " + tokenSecret + "\r\n"
                + "User-Agent: cloudflared/2026.9.1 (BYTERA Android)\r\n"
                + "\r\n";
        OutputStream out = s.getOutputStream();
        out.write(req.getBytes("UTF-8"));
        out.flush();
        InputStream in = s.getInputStream();
        String status = readLine(in);
        String line;
        StringBuilder headers = new StringBuilder();
        while ((line = readLine(in)) != null && !line.isEmpty()) headers.append(line).append('\n');
        if (status == null || !status.contains(" 101")) {
            quietClose(s);
            String st = status == null ? "no answer" : status.trim();
            if (st.contains(" 403") || st.contains(" 401"))
                throw new IOException("Cloudflare Access rejected the tunnel token (" + st + ")");
            throw new IOException("Tunnel handshake failed: " + st);
        }
        s.setSoTimeout(0);
        return s;
    }

    static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') b.write(c);
            if (b.size() > 8192) throw new IOException("header line too long");
        }
        if (c == -1 && b.size() == 0) return null;
        return b.toString("UTF-8");
    }

    final Object sendLock = new Object();

    void sendFrame(OutputStream out, int opcode, byte[] data, int len) throws IOException {
        byte[] mask = new byte[4];
        rnd.nextBytes(mask);
        ByteArrayOutputStream f = new ByteArrayOutputStream(len + 14);
        f.write(0x80 | opcode);                     // FIN + opcode
        if (len < 126) f.write(0x80 | len);
        else if (len < 65536) { f.write(0x80 | 126); f.write((len >> 8) & 0xff); f.write(len & 0xff); }
        else {
            f.write(0x80 | 127);
            for (int i = 7; i >= 0; i--) f.write((int) (((long) len >> (8 * i)) & 0xff));
        }
        f.write(mask, 0, 4);
        byte[] masked = new byte[len];
        for (int i = 0; i < len; i++) masked[i] = (byte) (data[i] ^ mask[i & 3]);
        f.write(masked, 0, len);
        synchronized (sendLock) {
            out.write(f.toByteArray());
            out.flush();
        }
    }

    void pumpDown(InputStream in, OutputStream wsOut, OutputStream lout) throws IOException {
        while (true) {
            int b0 = in.read();
            if (b0 < 0) return;
            int b1 = in.read();
            if (b1 < 0) return;
            int opcode = b0 & 0x0f;
            boolean masked = (b1 & 0x80) != 0;
            long len = b1 & 0x7f;
            if (len == 126) len = ((long) readN(in, 1)[0] & 0xff) << 8 | (readN(in, 1)[0] & 0xff);
            else if (len == 127) {
                byte[] l = readN(in, 8);
                len = 0;
                for (int i = 0; i < 8; i++) len = (len << 8) | (l[i] & 0xff);
            }
            if (len > 64L * 1024 * 1024) throw new IOException("frame too large");
            byte[] mask = masked ? readN(in, 4) : null;
            byte[] payload = readN(in, (int) len);
            if (mask != null) for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
            switch (opcode) {
                case 0x0: case 0x1: case 0x2:
                    lastUse = System.currentTimeMillis();
                    lout.write(payload);
                    lout.flush();
                    break;
                case 0x8:
                    return;                                  // close
                case 0x9:
                    sendFrame(wsOut, 0xA, payload, payload.length);   // ping -> pong
                    break;
                default:
                    break;                                   // pong / unknown
            }
        }
    }

    static byte[] readN(InputStream in, int n) throws IOException {
        byte[] b = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(b, off, n - off);
            if (r < 0) throw new IOException("connection closed");
            off += r;
        }
        return b;
    }

    public String describe() {
        return String.format(Locale.ROOT, "%s -> 127.0.0.1:%d", hostname, port());
    }
}
