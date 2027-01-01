// Chan.java - end-to-end encrypted channel to the backend (counterpart: backend app/security.py)
// P-256 ECDH + HKDF-SHA256 + AES-256-GCM, a counter per message, replayed messages are refused.
// Pure Java (no Android classes) - tested on a desktop JVM, see ../tests.
package net.bytera.rmmagent;

import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.HashSet;
import java.util.Iterator;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

final class Chan {
    private static final byte[] P256_SPKI = hex("3059301306072a8648ce3d020106082a8648ce3d030107034200");
    private static final int WINDOW = 4096;
    private static final byte[] C2S = {'c', '2', 's', 0}, S2C = {'s', '2', 'c', 0};

    final String kid;
    final byte[] epk;
    final byte[] salt = new byte[16];
    private final SecretKeySpec send, recv;
    private long next = 0, high = -1;
    private final HashSet<Long> seen = new HashSet<Long>();

    Chan(byte[] serverKey) throws Exception {
        kid = toHex(MessageDigest.getInstance("SHA-256").digest(serverKey)).substring(0, 16);
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"), new SecureRandom());
        KeyPair eph = g.generateKeyPair();
        epk = rawPoint((ECPublicKey) eph.getPublic());
        new SecureRandom().nextBytes(salt);
        PublicKey srv = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(concat(P256_SPKI, serverKey)));
        KeyAgreement ka = KeyAgreement.getInstance("ECDH");
        ka.init(eph.getPrivate());
        ka.doPhase(srv, true);
        byte[] okm = hkdf(salt, ka.generateSecret(), ("bytera-e2e-v1|" + kid).getBytes("UTF-8"), 64);
        send = new SecretKeySpec(okm, 0, 32, "AES");
        recv = new SecretKeySpec(okm, 32, 32, "AES");
    }

    byte[] seal(byte[] data, byte[] aad) throws Exception {
        byte[] nonce;
        synchronized (this) { nonce = ByteBuffer.allocate(12).put(C2S).putLong(next++).array(); }
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, send, new GCMParameterSpec(128, nonce));
        if (aad != null) c.updateAAD(aad);
        return concat(nonce, c.doFinal(data));
    }

    byte[] open(byte[] blob, byte[] aad) throws Exception {
        if (blob.length < 28) throw new Exception("bad message");
        for (int i = 0; i < 4; i++) if (blob[i] != S2C[i]) throw new Exception("bad message");
        long ctr = ByteBuffer.wrap(blob, 4, 8).getLong();
        synchronized (this) {
            if (ctr <= high - WINDOW || seen.contains(ctr)) throw new Exception("replayed message");
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, recv, new GCMParameterSpec(128, blob, 0, 12));
            if (aad != null) c.updateAAD(aad);
            byte[] out = c.doFinal(blob, 12, blob.length - 12);
            seen.add(ctr);
            if (ctr > high) {
                high = ctr;
                if (seen.size() > 2 * WINDOW)
                    for (Iterator<Long> it = seen.iterator(); it.hasNext(); ) if (it.next() <= high - WINDOW) it.remove();
            }
            return out;
        }
    }

    // ---------------------------------------------------------------- helpers
    static byte[] hkdf(byte[] salt, byte[] ikm, byte[] info, int len) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(salt, "HmacSHA256"));
        byte[] prk = mac.doFinal(ikm), t = new byte[0];
        mac.init(new SecretKeySpec(prk, "HmacSHA256"));
        ByteBuffer out = ByteBuffer.allocate(len);
        for (int i = 1; out.position() < len; i++) {
            mac.update(t);
            mac.update(info);
            mac.update((byte) i);
            t = mac.doFinal();
            out.put(t, 0, Math.min(t.length, len - out.position()));
        }
        return out.array();
    }

    private static byte[] rawPoint(ECPublicKey k) {
        byte[] out = new byte[65];
        out[0] = 4;
        put32(k.getW().getAffineX(), out, 1);
        put32(k.getW().getAffineY(), out, 33);
        return out;
    }

    private static void put32(BigInteger v, byte[] out, int off) {
        byte[] b = v.toByteArray();
        int start = Math.max(0, b.length - 32), n = b.length - start;
        System.arraycopy(b, start, out, off + 32 - n, n);
    }

    static byte[] concat(byte[] a, byte[] b) {
        byte[] r = new byte[a.length + b.length];
        System.arraycopy(a, 0, r, 0, a.length);
        System.arraycopy(b, 0, r, a.length, b.length);
        return r;
    }

    static String toHex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(Character.forDigit((x >> 4) & 15, 16)).append(Character.forDigit(x & 15, 16));
        return s.toString();
    }

    static byte[] hex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16);
        return out;
    }

    // Base64 of our own: java.util.Base64 only exists from Android 8, android.util.Base64 not on a JVM.
    private static final String B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    static String b64(byte[] d) { return b64(d, d.length); }

    static String b64(byte[] d, int len) {
        char[] out = new char[(len + 2) / 3 * 4];
        int o = 0;
        for (int i = 0; i < len; i += 3) {
            int v = (d[i] & 255) << 16 | (i + 1 < len ? (d[i + 1] & 255) << 8 : 0) | (i + 2 < len ? d[i + 2] & 255 : 0);
            out[o++] = B64.charAt(v >> 18);
            out[o++] = B64.charAt((v >> 12) & 63);
            out[o++] = i + 1 < len ? B64.charAt((v >> 6) & 63) : '=';
            out[o++] = i + 2 < len ? B64.charAt(v & 63) : '=';
        }
        return new String(out);
    }

    static byte[] unb64(String s) {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream(s.length() * 3 / 4 + 3);
        int v = 0, bits = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            int x = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52
                    : c == '+' || c == '-' ? 62 : c == '/' || c == '_' ? 63 : -1;
            if (x < 0) continue;
            v = v << 6 | x;
            bits += 6;
            if (bits >= 8) { bits -= 8; out.write(v >> bits & 255); }
        }
        return out.toByteArray();
    }
}
