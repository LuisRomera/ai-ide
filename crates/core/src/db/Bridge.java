import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.sql.*;
import java.util.*;
import java.util.concurrent.*;

/**
 * Runs database drivers and messaging clients for the IDE. Reads one JSON request per line and answers with one JSON line,
 * {"id":…,"ok":…} or {"id":…,"error":…}. Each connection has its own thread, so a slow query only
 * holds up its own connection. It ends when its input closes. JDBC is handled here; what is not JDBC
 * has a class of its own, compiled with its client library when it is first used.
 */
public class Bridge {
    static final int MAX_CELL = 20_000, MAX_COLUMNS = 50_000, CONNECT_SECONDS = 30;
    static final PrintStream OUT = new PrintStream(new FileOutputStream(FileDescriptor.out), false, StandardCharsets.UTF_8);
    static final Map<String, Session> SESSIONS = new ConcurrentHashMap<>();
    static final Map<String, ClassLoader> LOADERS = new HashMap<>();

    /** A failure to show as it is, without the exception's class. */
    public static class Problem extends Exception {
        public Problem(String message) { super(message); }
    }

    /** An open connection to something. */
    public interface Source {
        Map<String, Object> describe() throws Exception;
        Object ask(String op, Map<String, Object> request) throws Exception;
        void close() throws Exception;
        default boolean alive() { return true; }
        /** Whether several requests can run at the same time. */
        default boolean concurrent() { return false; }
        /** Called from another thread while something runs. */
        default boolean cancel() throws Exception { return false; }
    }

    static final ThreadFactory DAEMONS = r -> {
        Thread t = new Thread(r);
        t.setDaemon(true);
        return t;
    };
    static final ExecutorService POOL = Executors.newCachedThreadPool(DAEMONS);

    static class Session {
        final ExecutorService thread = Executors.newSingleThreadExecutor(DAEMONS);
        Map<String, Object> how;
        volatile Source source;
        volatile long used;
    }

    interface Work { Object run() throws Exception; }

    public static void main(String[] args) throws IOException {
        System.setOut(System.err); // drivers that print must not disturb the answers
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        for (String line; (line = in.readLine()) != null; ) {
            Map<String, Object> r = object(new Json(line).value());
            String name = text(r, "connection");
            if ("cancel".equals(r.get("op"))) {
                answer(r, () -> cancel(name));
                continue;
            }
            while (true) {
                Session s = SESSIONS.computeIfAbsent(name, k -> new Session());
                try {
                    Source source = s.source;
                    boolean free = source != null && source.concurrent() && !Set.of("open", "close").contains(text(r, "op"));
                    (free ? POOL : s.thread).execute(() -> answer(r, () -> handle(s, name, r)));
                    break;
                } catch (RejectedExecutionException e) {
                    SESSIONS.remove(name, s); // it was closing just now
                }
            }
        }
        System.exit(0);
    }

    static void answer(Map<String, Object> request, Work work) {
        Map<String, Object> a = new LinkedHashMap<>();
        a.put("id", request.get("id"));
        try {
            a.put("ok", work.run());
        } catch (Throwable e) {
            a.put("error", explain(e));
        }
        StringBuilder text = new StringBuilder();
        Json.write(text, a);
        synchronized (OUT) {
            OUT.append(text).append('\n');
            OUT.flush();
        }
    }

    static String explain(Throwable e) {
        while ((e instanceof ExecutionException || e instanceof java.lang.reflect.InvocationTargetException || e instanceof CompletionException) && e.getCause() != null) e = e.getCause();
        if (e instanceof OutOfMemoryError) return "El resultado no cabe en la memoria";
        String message = e.getMessage() == null || e.getMessage().isBlank() ? e.toString() : e.getMessage().strip();
        // The names of most exceptions say nothing to the user; those of Java itself usually explain the message.
        boolean plain = !e.getClass().getName().startsWith("java.") || e instanceof SQLException || message.equals(e.toString());
        return plain ? message : e.getClass().getSimpleName() + ": " + message;
    }

    static Object handle(Session s, String name, Map<String, Object> r) throws Exception {
        String op = text(r, "op");
        if (op.equals("open")) {
            close(s);
            s.how = r;
            try {
                s.source = open(r);
                s.used = System.nanoTime();
                return s.source.describe();
            } catch (Throwable e) {
                forget(s, name);
                throw e;
            }
        }
        if (op.equals("close")) {
            forget(s, name);
            return null;
        }
        Source source = s.source;
        if (source == null) {
            forget(s, name);
            throw new Problem("closed");
        }
        Thread.currentThread().setContextClassLoader(source.getClass().getClassLoader());
        // Servers and firewalls drop idle connections; reconnecting quietly is what the user expects.
        if (!source.concurrent() && System.nanoTime() - s.used > 30_000_000_000L && !source.alive()) {
            close(s);
            s.source = source = open(s.how);
        }
        try {
            return op.equals("info") ? source.describe() : source.ask(op, r);
        } finally {
            s.used = System.nanoTime();
        }
    }

    static void close(Session s) {
        Source source = s.source;
        s.source = null;
        if (source != null) try { source.close(); } catch (Exception ignored) { }
    }

    static void forget(Session s, String name) {
        close(s);
        SESSIONS.remove(name, s);
        s.thread.shutdown();
    }

    /** Some clients wait for ever for a server that does not answer. */
    static Source open(Map<String, Object> r) throws Exception {
        List<String> jars = new ArrayList<>();
        for (Object j : (List<?>) r.get("jars")) jars.add((String) j);
        ClassLoader loader = loader(jars);
        FutureTask<Source> task = new FutureTask<>(() -> {
            if (text(r, "source").isEmpty()) return new Jdbc(r, driver(loader, text(r, "driver")));
            return (Source) loader.loadClass(text(r, "source")).getConstructor(Map.class).newInstance(r);
        });
        Thread t = new Thread(task);
        t.setDaemon(true);
        t.setContextClassLoader(loader);
        t.start();
        try {
            return task.get(CONNECT_SECONDS, TimeUnit.SECONDS);
        } catch (TimeoutException e) {
            task.cancel(true);
            throw new Problem("El servidor no responde");
        } catch (ExecutionException e) {
            throw e.getCause() instanceof Exception x ? x : e;
        }
    }

    static ClassLoader loader(List<String> jars) throws Exception {
        synchronized (LOADERS) {
            String key = String.join("\n", jars);
            ClassLoader loader = LOADERS.get(key);
            if (loader == null) {
                URL[] urls = new URL[jars.size()];
                for (int i = 0; i < urls.length; i++) urls[i] = Path.of(jars.get(i)).toUri().toURL();
                loader = new URLClassLoader(urls, Bridge.class.getClassLoader());
                LOADERS.put(key, loader);
            }
            return loader;
        }
    }

    static class Jdbc implements Source {
        final Connection connection;
        volatile Statement running;
        volatile boolean cancelled;

        Jdbc(Map<String, Object> r, Driver driver) throws Exception {
            String url = text(r, "url");
            if (!driver.acceptsURL(url)) throw new Problem("La URL no corresponde a este conector: " + url);
            Properties p = new Properties();
            if (!text(r, "user").isEmpty()) p.setProperty("user", text(r, "user"));
            if (!text(r, "password").isEmpty()) p.setProperty("password", text(r, "password"));
            connection = driver.connect(url, p);
            if (connection == null) throw new Problem("La URL no corresponde a este conector: " + url);
        }

        public Map<String, Object> describe() throws SQLException { return Bridge.describe(connection); }

        public Object ask(String op, Map<String, Object> r) throws Exception {
            DatabaseMetaData meta = connection.getMetaData();
            return switch (op) {
                case "schemas" -> schemas(connection, meta);
                case "tables" -> tables(meta, r);
                case "columns" -> columns(meta, r);
                case "names" -> names(meta, r);
                case "query" -> query(this, r);
                case "script" -> script(this, r);
                default -> throw new Problem("Operación desconocida: " + op);
            };
        }

        public boolean alive() {
            try { return connection.isValid(3); } catch (Throwable e) { return false; }
        }

        public boolean cancel() throws SQLException {
            Statement st = running;
            if (st == null) return false;
            cancelled = true;
            st.cancel();
            return true;
        }

        public void close() throws SQLException { connection.close(); }
    }

    static Driver driver(ClassLoader loader, String name) throws Exception {
        if (!name.isEmpty()) {
            try {
                return (Driver) loader.loadClass(name).getDeclaredConstructor().newInstance();
            } catch (ClassNotFoundException e) {
                throw new Problem("El conector no tiene la clase " + name);
            }
        }
        Iterator<Driver> found = ServiceLoader.load(Driver.class, loader).iterator();
        if (!found.hasNext()) throw new Problem("El archivo no contiene ningún conector JDBC");
        return found.next();
    }

    static Map<String, Object> describe(Connection c) throws SQLException {
        DatabaseMetaData m = c.getMetaData();
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("product", m.getDatabaseProductName() + " " + m.getDatabaseProductVersion().lines().findFirst().orElse(""));
        String quote = m.getIdentifierQuoteString();
        o.put("quote", quote == null ? "" : quote.strip());
        // How the database stores names written without quotes.
        o.put("fold", m.storesLowerCaseIdentifiers() ? "lower" : m.storesUpperCaseIdentifiers() ? "upper" : "");
        return o;
    }

    /** The places that hold tables: schemas, or catalogs where there are no schemas, or a single nameless one. */
    static Object schemas(Connection c, DatabaseMetaData meta) throws SQLException {
        String catalog = attempt(c::getCatalog), schema = attempt(c::getSchema);
        List<Object> out = new ArrayList<>();
        try (ResultSet r = meta.getSchemas()) {
            boolean catalogs = r.getMetaData().getColumnCount() > 1;
            while (r.next()) {
                String name = r.getString(1), in = catalogs ? r.getString(2) : null;
                out.add(place(in, name, name.equals(schema) && (in == null || catalog == null || in.equals(catalog))));
            }
        } catch (SQLException e) { /* no schemas here */ }
        if (out.isEmpty()) {
            try (ResultSet r = meta.getCatalogs()) {
                while (r.next()) out.add(place(r.getString(1), null, r.getString(1).equals(catalog)));
            } catch (SQLException e) { /* nor catalogs */ }
        }
        if (out.isEmpty()) out.add(place(null, null, true));
        return out;
    }

    static final Set<String> SYSTEM = Set.of("information_schema", "pg_catalog", "pg_toast", "mysql", "performance_schema", "sys", "system");

    static Object place(String catalog, String schema, boolean current) {
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("catalog", catalog);
        o.put("schema", schema);
        o.put("current", current);
        String name = schema != null ? schema : catalog;
        o.put("system", name != null && SYSTEM.contains(name.toLowerCase(Locale.ROOT)));
        return o;
    }

    static Object tables(DatabaseMetaData meta, Map<String, Object> r) throws SQLException {
        boolean system = Boolean.TRUE.equals(r.get("system"));
        List<Object> out = new ArrayList<>();
        try (ResultSet t = meta.getTables((String) r.get("catalog"), pattern(meta, r.get("schema")), "%", null)) {
            while (t.next()) {
                String type = Objects.requireNonNullElse(t.getString("TABLE_TYPE"), "TABLE").toUpperCase(Locale.ROOT);
                if (type.contains("INDEX") || !(type.contains("TABLE") || type.contains("VIEW") || type.contains("SYNONYM") || type.contains("ALIAS"))) continue;
                if (type.contains("SYSTEM") && !system) continue;
                Map<String, Object> o = new LinkedHashMap<>();
                o.put("name", t.getString("TABLE_NAME"));
                o.put("view", type.contains("VIEW"));
                out.add(o);
            }
        }
        return out;
    }

    static Object columns(DatabaseMetaData meta, Map<String, Object> r) throws SQLException {
        String catalog = (String) r.get("catalog"), schema = (String) r.get("schema"), table = text(r, "table");
        Set<String> primary = new HashSet<>();
        Map<String, String> foreign = new HashMap<>();
        try (ResultSet k = meta.getPrimaryKeys(catalog, schema, table)) {
            while (k.next()) primary.add(k.getString("COLUMN_NAME"));
        } catch (SQLException e) { /* not every database has keys */ }
        try (ResultSet k = meta.getImportedKeys(catalog, schema, table)) {
            while (k.next()) foreign.put(k.getString("FKCOLUMN_NAME"), k.getString("PKTABLE_NAME") + "." + k.getString("PKCOLUMN_NAME"));
        } catch (SQLException e) { /* the same */ }
        List<Object> out = new ArrayList<>();
        try (ResultSet c = meta.getColumns(catalog, pattern(meta, schema), pattern(meta, table), "%")) {
            while (c.next()) {
                String name = c.getString("COLUMN_NAME"), type = c.getString("TYPE_NAME");
                int size = c.getInt("COLUMN_SIZE"), kind = c.getInt("DATA_TYPE");
                boolean sized = Set.of(Types.CHAR, Types.VARCHAR, Types.NCHAR, Types.NVARCHAR, Types.DECIMAL).contains(kind);
                Map<String, Object> o = new LinkedHashMap<>();
                o.put("name", name);
                o.put("type", sized && size > 0 && size < 1_000_000 && !type.contains("(") ? type + "(" + size + ")" : type);
                o.put("nullable", c.getInt("NULLABLE") != DatabaseMetaData.columnNoNulls);
                o.put("primary", primary.contains(name));
                o.put("foreign", foreign.get(name));
                out.add(o);
            }
        }
        return out;
    }

    /** Every table of a schema with its columns, for completion. */
    static Object names(DatabaseMetaData meta, Map<String, Object> r) throws SQLException {
        Map<String, List<Object>> out = new LinkedHashMap<>();
        try (ResultSet c = meta.getColumns((String) r.get("catalog"), pattern(meta, r.get("schema")), "%", "%")) {
            for (int n = 0; n < MAX_COLUMNS && c.next(); n++) {
                out.computeIfAbsent(c.getString("TABLE_NAME"), k -> new ArrayList<>()).add(c.getString("COLUMN_NAME"));
            }
        }
        return out;
    }

    /** `_` and `%` are wildcards in metadata searches. */
    static String pattern(DatabaseMetaData meta, Object name) throws SQLException {
        String escape = meta.getSearchStringEscape();
        if (name == null || escape == null || escape.isEmpty()) return (String) name;
        return ((String) name).replace(escape, escape + escape).replace("_", escape + "_").replace("%", escape + "%");
    }

    /** As many statements of a list as fit in a moment: asking for each of thousands would take longer than running them. */
    static Object script(Jdbc s, Map<String, Object> r) {
        long end = System.nanoTime() + 150_000_000L;
        List<Object> done = new ArrayList<>();
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("done", done);
        for (Object sql : (List<?>) r.get("list")) {
            try {
                done.add(query(s, of("sql", sql, "max", r.get("max"))));
            } catch (Throwable e) {
                o.put("error", explain(e));
                break;
            }
            if (System.nanoTime() > end) break;
        }
        return o;
    }

    static Object query(Jdbc s, Map<String, Object> r) throws SQLException {
        int max = ((Number) r.get("max")).intValue();
        long start = System.nanoTime();
        List<Object> results = new ArrayList<>();
        s.cancelled = false;
        // For who may only look: whatever it does is undone, and most databases do not even let it.
        boolean looks = Boolean.TRUE.equals(r.get("looks"));
        if (looks) {
            try { s.connection.setReadOnly(true); } catch (SQLException e) { /* some decide it when they open */ }
            try { s.connection.setAutoCommit(false); } catch (SQLException e) { /* without transactions */ }
        }
        try (Statement st = s.connection.createStatement()) {
            // Without a limit, some drivers read the whole table into memory. One more row tells if there are more.
            try { st.setMaxRows(max + 1); } catch (SQLException e) { /* the loop below also stops */ }
            s.running = st;
            boolean rows = st.execute(text(r, "sql"));
            while (results.size() < 20) {
                Map<String, Object> o = new LinkedHashMap<>();
                if (rows) {
                    try (ResultSet data = st.getResultSet()) { read(data, max, o); }
                } else {
                    long count = st.getUpdateCount();
                    if (count < 0) break;
                    o.put("updated", count);
                }
                results.add(o);
                try {
                    rows = st.getMoreResults();
                } catch (SQLFeatureNotSupportedException e) {
                    break;
                }
            }
        } catch (SQLException e) {
            if (s.cancelled) throw new SQLException("Consulta detenida");
            throw e;
        } finally {
            s.running = null;
            if (looks) {
                try { if (!s.connection.getAutoCommit()) s.connection.rollback(); } catch (SQLException e) { /* the same */ }
                try { s.connection.setAutoCommit(true); } catch (SQLException e) { /* the same */ }
                try { s.connection.setReadOnly(false); } catch (SQLException e) { /* the same */ }
            }
        }
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("results", results);
        o.put("ms", (System.nanoTime() - start) / 1_000_000);
        return o;
    }

    static void read(ResultSet data, int max, Map<String, Object> o) throws SQLException {
        ResultSetMetaData m = data.getMetaData();
        int n = m.getColumnCount();
        List<Object> columns = new ArrayList<>(), rows = new ArrayList<>();
        for (int i = 1; i <= n; i++) {
            Map<String, Object> c = new LinkedHashMap<>();
            c.put("name", m.getColumnLabel(i));
            c.put("type", m.getColumnTypeName(i));
            c.put("number", switch (m.getColumnType(i)) {
                case Types.TINYINT, Types.SMALLINT, Types.INTEGER, Types.BIGINT, Types.FLOAT, Types.REAL, Types.DOUBLE, Types.NUMERIC, Types.DECIMAL -> true;
                default -> false;
            });
            columns.add(c);
        }
        boolean more = false;
        while (data.next()) {
            if (rows.size() == max) {
                more = true;
                break;
            }
            Object[] row = new Object[n];
            for (int i = 0; i < n; i++) row[i] = cell(data, i + 1);
            rows.add(row);
        }
        o.put("columns", columns);
        o.put("rows", rows);
        o.put("more", more);
    }

    /** Values travel as text, so that large numbers and dates look the way the database writes them. */
    static String cell(ResultSet data, int i) throws SQLException {
        Object v;
        try {
            v = data.getObject(i);
        } catch (SQLException | RuntimeException e) {
            v = data.getString(i); // values that have no Java type, such as the date 0000-00-00
            return v == null ? null : cut((String) v);
        }
        if (v == null) return null;
        if (v instanceof byte[] b) return hex(b, b.length);
        if (v instanceof Blob b) return hex(b.getBytes(1, (int) Math.min(b.length(), MAX_CELL / 2)), b.length());
        if (v instanceof Clob c) return c.getSubString(1, (int) Math.min(c.length(), MAX_CELL)) + (c.length() > MAX_CELL ? "…" : "");
        String text;
        try {
            text = data.getString(i);
        } catch (SQLException | RuntimeException e) {
            text = v.toString();
        }
        return cut(text == null ? v.toString() : text);
    }

    public static String cut(String s) { return s.length() > MAX_CELL ? s.substring(0, MAX_CELL) + "…" : s; }

    static String hex(byte[] b, long length) {
        int shown = Math.min(b.length, MAX_CELL / 2);
        return "0x" + HexFormat.of().formatHex(b, 0, shown) + (length > shown ? "…" : "");
    }

    static Object cancel(String name) throws Exception {
        Session s = SESSIONS.get(name);
        Source source = s == null ? null : s.source;
        return source != null && source.cancel();
    }

    interface Get { String get() throws SQLException; }

    static String attempt(Get g) {
        try { return g.get(); } catch (SQLException | RuntimeException | AbstractMethodError e) { return null; }
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> object(Object o) { return (Map<String, Object>) o; }

    /** Makes a JSON object of names and values in turn. */
    public static Map<String, Object> of(Object... pairs) {
        Map<String, Object> o = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) o.put((String) pairs[i], pairs[i + 1]);
        return o;
    }

    public static int number(Map<String, Object> o, String key, int otherwise) { return o.get(key) instanceof Number n ? n.intValue() : otherwise; }

    /** Settings that only some kinds of connection have. */
    public static String option(Map<String, Object> how, String key) { return how.get("options") instanceof Map<?, ?> m ? Objects.toString(m.get(key), "") : ""; }

    public static String text(Map<String, Object> o, String key) { return Objects.toString(o.get(key), ""); }

    /** Just enough JSON; the platform has none. */
    public static class Json {
        final String s;
        int at;

        public Json(String s) { this.s = s; }

        char next() {
            while (Character.isWhitespace(s.charAt(at))) at++;
            return s.charAt(at);
        }

        public Object value() {
            switch (next()) {
                case '{': {
                    Map<String, Object> o = new LinkedHashMap<>();
                    at++;
                    while (next() != '}') {
                        if (next() == ',') { at++; continue; }
                        String key = string();
                        next();
                        at++; // the colon
                        o.put(key, value());
                    }
                    at++;
                    return o;
                }
                case '[': {
                    List<Object> l = new ArrayList<>();
                    at++;
                    while (next() != ']') {
                        if (next() == ',') { at++; continue; }
                        l.add(value());
                    }
                    at++;
                    return l;
                }
                case '"': return string();
                case 't': at += 4; return true;
                case 'f': at += 5; return false;
                case 'n': at += 4; return null;
                default: {
                    int from = at;
                    while (at < s.length() && "+-.0123456789eE".indexOf(s.charAt(at)) >= 0) at++;
                    String n = s.substring(from, at);
                    if (n.matches("-?\\d+")) return Long.valueOf(n);
                    return Double.valueOf(n);
                }
            }
        }

        String string() {
            next();
            at++;
            StringBuilder b = new StringBuilder();
            for (char c; (c = s.charAt(at++)) != '"'; ) {
                if (c != '\\') { b.append(c); continue; }
                c = s.charAt(at++);
                switch (c) {
                    case 'n' -> b.append('\n');
                    case 't' -> b.append('\t');
                    case 'r' -> b.append('\r');
                    case 'b' -> b.append('\b');
                    case 'f' -> b.append('\f');
                    case 'u' -> { b.append((char) Integer.parseInt(s.substring(at, at + 4), 16)); at += 4; }
                    default -> b.append(c);
                }
            }
            return b.toString();
        }

        public static String write(Object v) {
            StringBuilder b = new StringBuilder();
            write(b, v);
            return b.toString();
        }

        static void write(StringBuilder b, Object v) {
            if (v == null || v instanceof Boolean || v instanceof Number) b.append(v);
            else if (v instanceof Object[] a) write(b, Arrays.asList(a));
            else if (v instanceof Map<?, ?> m) {
                String sep = "{";
                if (m.isEmpty()) b.append('{');
                for (Map.Entry<?, ?> e : m.entrySet()) {
                    b.append(sep);
                    write(b, e.getKey());
                    b.append(':');
                    write(b, e.getValue());
                    sep = ",";
                }
                b.append('}');
            } else if (v instanceof List<?> l) {
                b.append('[');
                for (int i = 0; i < l.size(); i++) {
                    if (i > 0) b.append(',');
                    write(b, l.get(i));
                }
                b.append(']');
            } else {
                String s = v.toString();
                b.append('"');
                for (int i = 0; i < s.length(); i++) {
                    char c = s.charAt(i);
                    if (c == '"' || c == '\\') b.append('\\').append(c);
                    else if (c < 0x20 || Character.isSurrogate(c) && !paired(s, i)) b.append(String.format("\\u%04x", c < 0x20 ? (int) c : 0xfffd));
                    else b.append(c);
                }
                b.append('"');
            }
        }

        /** Half a character, for example at the end of a value that was cut, is not valid text. */
        static boolean paired(String s, int i) {
            return Character.isHighSurrogate(s.charAt(i))
                ? i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))
                : i > 0 && Character.isHighSurrogate(s.charAt(i - 1));
        }
    }
}
