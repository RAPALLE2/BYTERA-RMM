// Ws.java - small WebSocket client (RFC 6455) without third-party libraries. Pure Java.
package net.bytera.rmmagent;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

final class Ws {
    private static final int MAX = 60000000;
    private final Socket sock;
    private final DataInputStream in;
    private final OutputStream out;
    private final SecureRandom rnd = new SecureRandom();

    static final class Frame { boolean text; byte[] data; }

    /** pin: SHA-256 of the backend's own certificate ("" = only the normal CA check). */
    Ws(String host, int port, boolean tls, String pin, String path, String agent) throws Exception {
        Socket s = new Socket();
        s.connect(new InetSocketAddress(host, port), 15000);
        s.setTcpNoDelay(true);
        s.setSoTimeout(70000);
        boolean ok = false;
        try {
            if (tls) s = secure(s, host, port, pin);
            sock = s;
            in = new DataInputStream(new BufferedInputStream(s.getInputStream(), 65536));
            out = new BufferedOutputStream(s.getOutputStream(), 65536);
            byte[] k = new byte[16];
            rnd.nextBytes(k);
            String key = Chan.b64(k);
            String h = host.contains(":") ? "[" + host + "]" : host;
            out.write(("GET " + path + " HTTP/1.1\r\nHost: " + h + (port == (tls ? 443 : 80) ? "" : ":" + port)
                    + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: " + key
                    + "\r\nUser-Agent: " + agent + "\r\n\r\n").getBytes("UTF-8"));
            out.flush();
            String status = line();
            String accept = "", l;
            while (!(l = line()).isEmpty())
                if (l.toLowerCase(java.util.Locale.ROOT).startsWith("sec-websocket-accept:")) accept = l.substring(21).trim();
            if (!status.contains(" 101")) throw new IOException("Server answered: " + status);
            byte[] want = MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes("UTF-8"));
            if (!accept.equals(Chan.b64(want))) throw new IOException("Not a WebSocket server");
            ok = true;
        } finally {
            if (!ok) try { s.close(); } catch (IOException ignored) { }
        }
    }

    /** Trust = normal CA check + host name, OR exactly the pinned certificate of the backend. */
    static SSLContext context(final String pin) throws Exception {
        TrustManagerFactory f = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        f.init((java.security.KeyStore) null);
        X509TrustManager found = null;
        for (TrustManager t : f.getTrustManagers()) if (t instanceof X509TrustManager) found = (X509TrustManager) t;
        final X509TrustManager sys = found;
        SSLContext c = SSLContext.getInstance("TLS");
        c.init(null, new TrustManager[]{new X509TrustManager() {
            public void checkClientTrusted(X509Certificate[] a, String b) throws java.security.cert.CertificateException {
                sys.checkClientTrusted(a, b);
            }
            public void checkServerTrusted(X509Certificate[] a, String b) throws java.security.cert.CertificateException {
                if (a.length > 0 && matches(a[0], pin)) return;
                sys.checkServerTrusted(a, b);
            }
            public X509Certificate[] getAcceptedIssuers() { return sys.getAcceptedIssuers(); }
        }}, new SecureRandom());
        return c;
    }

    static boolean matches(java.security.cert.Certificate c, String pin) {
        try {
            return pin != null && !pin.isEmpty()
                    && Chan.toHex(MessageDigest.getInstance("SHA-256").digest(c.getEncoded())).equalsIgnoreCase(pin);
        } catch (Exception e) { return false; }
    }

    private static Socket secure(Socket s, String host, int port, String pin) throws Exception {
        SSLSocket t = (SSLSocket) context(pin).getSocketFactory().createSocket(s, host, port, true);
        t.startHandshake();
        java.security.cert.Certificate[] chain = t.getSession().getPeerCertificates();
        if (!(chain.length > 0 && matches(chain[0], pin))
                && !HttpsURLConnection.getDefaultHostnameVerifier().verify(host, t.getSession())) {
            t.close();
            throw new IOException("The certificate does not belong to " + host);
        }
        return t;
    }

    private String line() throws IOException {
        StringBuilder b = new StringBuilder();
        int c;
        while ((c = in.read()) != '\n') {
            if (c < 0 || b.length() > 8192) throw new IOException("Connection closed by the server");
            if (c != '\r') b.append((char) c);
        }
        return b.toString();
    }

    void text(String s) throws IOException { frame(1, s.getBytes("UTF-8")); }

    /** Text + binary attachment must follow each other directly. */
    synchronized void textAndBinary(String s, byte[] b) throws IOException {
        frame(1, s.getBytes("UTF-8"));
        frame(2, b);
    }

    private synchronized void frame(int op, byte[] d) throws IOException {
        int n = d.length;
        out.write(0x80 | op);
        if (n < 126) out.write(0x80 | n);
        else if (n < 65536) { out.write(0x80 | 126); out.write(n >> 8); out.write(n); }
        else {
            out.write(0x80 | 127);
            for (int i = 7; i >= 0; i--) out.write((int) ((long) n >> (8 * i)));
        }
        byte[] m = new byte[4];
        rnd.nextBytes(m);
        out.write(m);
        byte[] x = new byte[n];
        for (int i = 0; i < n; i++) x[i] = (byte) (d[i] ^ m[i & 3]);
        out.write(x);
        out.flush();
    }

    Frame read() throws IOException {
        ByteArrayOutputStream parts = null;
        int kind = 0;
        while (true) {
            int a = in.readUnsignedByte(), b = in.readUnsignedByte(), op = a & 15;
            long n = b & 127;
            if (n == 126) n = in.readUnsignedShort();
            else if (n == 127) n = in.readLong();
            if (n < 0 || n > MAX || (b & 128) != 0) throw new IOException("Invalid frame");
            byte[] d = new byte[(int) n];
            in.readFully(d);
            if (op == 8) throw new IOException("Connection closed by the server");
            if (op == 9) { frame(10, d); continue; }
            if (op == 10) continue;
            if (op != 0) kind = op;
            boolean fin = (a & 128) != 0;
            if (!fin || parts != null) {
                if (parts == null) parts = new ByteArrayOutputStream();
                if (parts.size() + n > MAX) throw new IOException("Message too large");
                parts.write(d);
                if (!fin) continue;
                d = parts.toByteArray();
            }
            Frame f = new Frame();
            f.text = kind == 1;
            f.data = d;
            return f;
        }
    }

    void close() { try { sock.close(); } catch (IOException ignored) { } }
}
