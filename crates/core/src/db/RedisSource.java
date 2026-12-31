import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.nio.charset.*;
import java.util.*;
import javax.net.ssl.*;

/** A Redis server, spoken to directly: its protocol is simpler than any library for it. */
public class RedisSource implements Bridge.Source {
    /** An error the server answered. */
    static class Refused extends Exception { Refused(String m) { super(m); } }

    final Socket socket;
    final InputStream in;
    final OutputStream out;
    int database = 0;

    public RedisSource(Map<String, Object> how) throws Exception {
        URI u = URI.create(Bridge.text(how, "url"));
        int port = u.getPort() < 0 ? 6379 : u.getPort();
        if (u.getHost() == null) throw new Bridge.Problem("Falta el servidor en la URL");
        Socket plain = new Socket();
        plain.connect(new InetSocketAddress(u.getHost(), port), 10_000);
        if ("rediss".equals(u.getScheme())) {
            boolean trust = Bridge.option(how, "insecure").equals("true");
            SSLSocketFactory f = trust ? Trusting.context().getSocketFactory() : (SSLSocketFactory) SSLSocketFactory.getDefault();
            SSLSocket s = (SSLSocket) f.createSocket(plain, u.getHost(), port, true);
            if (!trust) {
                SSLParameters p = s.getSSLParameters();
                p.setEndpointIdentificationAlgorithm("HTTPS");
                s.setSSLParameters(p);
            }
            s.startHandshake();
            socket = s;
        } else socket = plain;
        socket.setTcpNoDelay(true);
        socket.setKeepAlive(true);
        in = new BufferedInputStream(socket.getInputStream(), 1 << 16);
        out = new BufferedOutputStream(socket.getOutputStream(), 1 << 16);
        String user = Bridge.text(how, "user"), password = Bridge.text(how, "password");
        if (!password.isEmpty()) if (user.isEmpty()) call("AUTH", password); else call("AUTH", user, password);
        call("PING");
    }

    /** Accepts any certificate, when the user asks for it. */
    static class Trusting extends X509ExtendedTrustManager {
        static SSLContext context() throws Exception {
            SSLContext c = SSLContext.getInstance("TLS");
            c.init(null, new TrustManager[] { new Trusting() }, null);
            return c;
        }
        public void checkClientTrusted(java.security.cert.X509Certificate[] c, String a) { }
        public void checkServerTrusted(java.security.cert.X509Certificate[] c, String a) { }
        public void checkClientTrusted(java.security.cert.X509Certificate[] c, String a, Socket s) { }
        public void checkServerTrusted(java.security.cert.X509Certificate[] c, String a, Socket s) { }
        public void checkClientTrusted(java.security.cert.X509Certificate[] c, String a, SSLEngine s) { }
        public void checkServerTrusted(java.security.cert.X509Certificate[] c, String a, SSLEngine s) { }
        public java.security.cert.X509Certificate[] getAcceptedIssuers() { return new java.security.cert.X509Certificate[0]; }
    }

    // ---------- Protocol ----------

    void send(Object... args) throws IOException {
        out.write(("*" + args.length + "\r\n").getBytes(StandardCharsets.US_ASCII));
        for (Object a : args) {
            byte[] b = a instanceof byte[] x ? x : a.toString().getBytes(StandardCharsets.UTF_8);
            out.write(("$" + b.length + "\r\n").getBytes(StandardCharsets.US_ASCII));
            out.write(b);
            out.write('\r');
            out.write('\n');
        }
    }
    /** Texts are byte[] or, for a status, String; numbers Long; lists List; errors Refused, not thrown. */
    Object read() throws IOException {
        int kind = in.read();
        if (kind < 0) throw new EOFException("El servidor ha cerrado la conexión");
        StringBuilder b = new StringBuilder();
        for (int c; (c = in.read()) != '\r'; ) { if (c < 0) throw new EOFException("El servidor ha cerrado la conexión"); b.append((char) c); }
        in.read();
        String line = b.toString();
        switch (kind) {
            case '+': return line;
            case '-': return new Refused(line);
            case ':': return Long.valueOf(line);
            case '$': {
                int n = Integer.parseInt(line);
                if (n < 0) return null;
                byte[] data = in.readNBytes(n);
                in.read();
                in.read();
                return data;
            }
            case '*': {
                int n = Integer.parseInt(line);
                if (n < 0) return null;
                List<Object> l = new ArrayList<>(Math.min(n, 10_000));
                for (int i = 0; i < n; i++) l.add(read());
                return l;
            }
            default: throw new IOException("Respuesta que no es de Redis");
        }
    }
    Object call(Object... args) throws Exception {
        send(args);
        out.flush();
        Object a = read();
        if (a instanceof Refused e) throw e;
        return a;
    }
    void select(Map<String, Object> r) throws Exception {
        int db = Bridge.number(r, "db", 0);
        if (db != database) { call("SELECT", db); database = db; }
    }

    // ---------- Requests ----------

    public boolean alive() {
        try { return "PONG".equals(call("PING")); } catch (Exception e) { return false; }
    }
    public void close() throws IOException { socket.close(); }

    Map<String, String> info(String section) throws Exception {
        Map<String, String> m = new LinkedHashMap<>();
        for (String l : text(call("INFO", section)).split("\r?\n")) { int i = l.indexOf(':'); if (i > 0) m.put(l.substring(0, i), l.substring(i + 1)); }
        return m;
    }
    public Map<String, Object> describe() throws Exception {
        try { return Bridge.of("product", "Redis " + info("server").getOrDefault("redis_version", "")); } catch (Refused e) { return Bridge.of("product", "Redis"); }
    }

    public Object ask(String op, Map<String, Object> r) throws Exception {
        try {
            switch (op) {
                case "databases": return databases();
                case "scan": select(r); return scan(r);
                case "get": select(r); return get(r);
                case "command": select(r); return command(r);
                default: throw new Bridge.Problem("Operación desconocida: " + op);
            }
        } catch (IOException e) {
            socket.close(); // what is left of an answer would be taken for the next one
            throw e;
        }
    }

    Object databases() throws Exception {
        Map<String, String> used = info("keyspace");
        int n = 16;
        try { n = Integer.parseInt(text(((List<?>) call("CONFIG", "GET", "databases")).get(1))); } catch (Refused | IndexOutOfBoundsException e) { /* hosted servers forbid it */ }
        List<Object> all = new ArrayList<>();
        for (int i = 0; i < n; i++) {
            String s = used.get("db" + i);
            all.add(Bridge.of("db", i, "keys", s == null ? 0 : Long.valueOf(s.replaceAll("^keys=(\\d+).*", "$1"))));
        }
        return all;
    }

    /** Looks for keys without blocking the server, until there are enough or none left. */
    Object scan(Map<String, Object> r) throws Exception {
        String cursor = Bridge.text(r, "cursor").isEmpty() ? "0" : Bridge.text(r, "cursor"), match = Bridge.text(r, "match");
        int max = Bridge.number(r, "max", 1000);
        Set<ByteBuffer> keys = new LinkedHashSet<>(); // a scan may repeat some
        long until = System.nanoTime() + 5_000_000_000L;
        do {
            List<?> a = (List<?>) (match.isEmpty() ? call("SCAN", cursor, "COUNT", 1000) : call("SCAN", cursor, "MATCH", match, "COUNT", 1000));
            cursor = text(a.get(0));
            for (Object k : (List<?>) a.get(1)) keys.add(ByteBuffer.wrap((byte[]) k));
        } while (!cursor.equals("0") && keys.size() < max && System.nanoTime() < until);
        for (ByteBuffer k : keys) send("TYPE", k.array());
        out.flush();
        List<Object> rows = new ArrayList<>();
        for (ByteBuffer k : keys) rows.add(Bridge.of("name", show(k.array()), "raw", clean(k.array()) ? null : Base64.getEncoder().encodeToString(k.array()), "type", text(read())));
        return Bridge.of("keys", rows, "cursor", cursor.equals("0") ? null : cursor);
    }

    static byte[] key(Map<String, Object> r) { return r.get("raw") != null ? Base64.getDecoder().decode(Bridge.text(r, "raw")) : Bridge.text(r, "key").getBytes(StandardCharsets.UTF_8); }

    Object get(Map<String, Object> r) throws Exception {
        byte[] key = key(r);
        String type = text(call("TYPE", key));
        int max = Bridge.number(r, "max", 500);
        Map<String, Object> o = Bridge.of("type", type, "ttl", type.equals("none") ? null : call("PTTL", key));
        List<Object> rows = new ArrayList<>();
        switch (type) {
            case "none": throw new Bridge.Problem("La clave ya no existe");
            case "string": {
                byte[] v = (byte[]) call("GETRANGE", key, 0, 5_000_000);
                o.put("size", call("STRLEN", key));
                o.put("text", show(v));
                o.put("editable", clean(v) && v.length < 5_000_000);
                return o;
            }
            case "ReJSON-RL": o.put("text", text(call("JSON.GET", key))); o.put("editable", true); return o;
            case "hash": o.put("size", call("HLEN", key)); pairs(rows, gather("HSCAN", key, max * 2), max); break;
            case "set": o.put("size", call("SCARD", key)); for (Object v : gather("SSCAN", key, max)) if (rows.size() < max) rows.add(new Object[] { show((byte[]) v) }); break;
            case "zset": o.put("size", call("ZCARD", key)); pairs(rows, (List<?>) call("ZRANGE", key, 0, max - 1, "WITHSCORES"), max); break;
            case "list": {
                o.put("size", call("LLEN", key));
                int i = 0;
                for (Object v : (List<?>) call("LRANGE", key, 0, max - 1)) rows.add(new Object[] { "" + i++, show((byte[]) v) });
                break;
            }
            case "stream": {
                o.put("size", call("XLEN", key));
                for (Object e : (List<?>) call("XREVRANGE", key, "+", "-", "COUNT", max)) {
                    Map<String, Object> fields = new LinkedHashMap<>();
                    List<?> l = (List<?>) ((List<?>) e).get(1);
                    for (int i = 0; i + 1 < l.size(); i += 2) fields.put(show((byte[]) l.get(i)), show((byte[]) l.get(i + 1)));
                    rows.add(new Object[] { text(((List<?>) e).get(0)), Bridge.Json.write(fields) });
                }
                break;
            }
            default: throw new Bridge.Problem("No se puede mostrar una clave de tipo " + type + ". Usa la consola");
        }
        o.put("rows", rows);
        return o;
    }
    List<Object> gather(String scan, byte[] key, int max) throws Exception {
        List<Object> all = new ArrayList<>();
        String cursor = "0";
        do {
            List<?> a = (List<?>) call(scan, key, cursor, "COUNT", 500);
            cursor = text(a.get(0));
            all.addAll((List<?>) a.get(1));
        } while (!cursor.equals("0") && all.size() < max);
        return all;
    }
    static void pairs(List<Object> rows, List<?> flat, int max) {
        for (int i = 0; i + 1 < flat.size() && rows.size() < max; i += 2) rows.add(new Object[] { show((byte[]) flat.get(i)), show((byte[]) flat.get(i + 1)) });
    }

    /** Commands that would leave the connection waiting for ever or in another state. */
    static final Set<String> NEVER = Set.of("SUBSCRIBE", "PSUBSCRIBE", "SSUBSCRIBE", "MONITOR", "SYNC", "PSYNC", "HELLO", "RESET", "QUIT");

    Object command(Map<String, Object> r) throws Exception {
        List<?> args = (List<?>) r.get("args");
        String name = args.isEmpty() ? "" : args.get(0).toString().toUpperCase(Locale.ROOT);
        if (NEVER.contains(name)) throw new Bridge.Problem(name + " no se puede usar aquí");
        Object[] all = args.toArray();
        // The key goes apart, as its name may not be text.
        if (r.get("keyAt") instanceof Number n) all[n.intValue()] = key(r);
        Object a = call(all);
        if (name.equals("SELECT") && args.size() == 2) database = Integer.parseInt(args.get(1).toString());
        StringBuilder b = new StringBuilder();
        print(b, a, "");
        return Bridge.of("text", b.toString(), "db", database);
    }
    /** The same way as redis-cli. */
    static void print(StringBuilder b, Object a, String indent) {
        if (a == null) b.append("(nil)");
        else if (a instanceof Long n) b.append("(integer) ").append(n);
        else if (a instanceof Refused e) b.append("(error) ").append(e.getMessage());
        else if (a instanceof List<?> l) {
            if (l.isEmpty()) b.append("(lista vacía)");
            int width = ("" + l.size()).length();
            for (int i = 0; i < l.size(); i++) {
                if (i > 0) b.append('\n').append(indent);
                b.append(String.format("%" + width + "d) ", i + 1));
                print(b, l.get(i), indent + " ".repeat(width + 2));
            }
        } else if (a instanceof byte[] x) b.append(indent.isEmpty() ? show(x) : '"' + show(x).replace("\"", "\\\"") + '"');
        else b.append(a);
    }

    static String text(Object o) { return o instanceof byte[] b ? new String(b, StandardCharsets.UTF_8) : Objects.toString(o, ""); }
    static boolean clean(byte[] b) {
        try {
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(b)).chars().noneMatch(c -> c < 32 && c != '\n' && c != '\r' && c != '\t');
        } catch (CharacterCodingException e) { return false; }
    }
    /** Text as it is; anything else with its bytes escaped. */
    static String show(byte[] b) {
        if (clean(b)) return new String(b, StandardCharsets.UTF_8);
        StringBuilder s = new StringBuilder();
        for (byte x : b) if (x >= 32 && x < 127 && x != '\\') s.append((char) x); else s.append(String.format("\\x%02x", x & 255));
        return s.toString();
    }
}
