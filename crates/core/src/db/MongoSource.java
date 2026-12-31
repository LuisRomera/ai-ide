import com.mongodb.*;
import com.mongodb.client.*;
import com.mongodb.client.model.*;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.bson.*;
import org.bson.codecs.*;
import org.bson.conversions.Bson;
import org.bson.json.*;

/** A MongoDB server, with enough of its shell's language for everyday use. */
public class MongoSource implements Bridge.Source {
    static final JsonWriterSettings SHORT = JsonWriterSettings.builder().outputMode(JsonMode.RELAXED).build();
    static final JsonWriterSettings LONG = JsonWriterSettings.builder().outputMode(JsonMode.RELAXED).indent(true).build();
    final MongoClient client;
    final String home;
    volatile MongoCursor<BsonDocument> running;
    volatile long stops;

    public MongoSource(Map<String, Object> how) throws Exception {
        ConnectionString url = new ConnectionString(Bridge.text(how, "url"));
        home = url.getDatabase() == null ? "test" : url.getDatabase();
        MongoClientSettings.Builder b = MongoClientSettings.builder().applyConnectionString(url).applyToClusterSettings(c -> c.serverSelectionTimeout(15, TimeUnit.SECONDS));
        String user = Bridge.text(how, "user"), source = Bridge.option(how, "authSource");
        if (!user.isEmpty()) b.credential(MongoCredential.createCredential(user, source.isEmpty() ? "admin" : source, Bridge.text(how, "password").toCharArray()));
        client = MongoClients.create(b.build());
        try {
            client.getDatabase(home).runCommand(new BsonDocument("ping", new BsonInt32(1)));
        } catch (Exception e) {
            client.close();
            throw e;
        }
    }

    public boolean concurrent() { return true; }
    public void close() { client.close(); }
    public boolean cancel() {
        stops++;
        MongoCursor<BsonDocument> c = running;
        if (c != null) c.close();
        return true;
    }

    public Map<String, Object> describe() {
        return Bridge.of("product", "MongoDB " + client.getDatabase(home).runCommand(new BsonDocument("buildInfo", new BsonInt32(1))).getString("version"), "home", home);
    }

    MongoCollection<BsonDocument> collection(Map<String, Object> r) { return client.getDatabase(Bridge.text(r, "db")).getCollection(Bridge.text(r, "collection"), BsonDocument.class); }

    public Object ask(String op, Map<String, Object> r) throws Exception {
        long stop = stops;
        try {
            switch (op) {
                case "databases": {
                    List<String> names = new ArrayList<>();
                    try { client.listDatabaseNames().into(names); } catch (MongoCommandException e) { names.add(home); } // not everyone may list them
                    return names;
                }
                case "collections": {
                    List<Object> all = new ArrayList<>();
                    for (Document d : client.getDatabase(Bridge.text(r, "db")).listCollections()) all.add(Bridge.of("name", d.getString("name"), "view", "view".equals(d.getString("type"))));
                    all.sort(Comparator.comparing(o -> Bridge.text(Bridge.object(o), "name")));
                    return all;
                }
                case "indexes": {
                    List<Object> all = new ArrayList<>();
                    for (BsonDocument d : collection(r).listIndexes(BsonDocument.class)) all.add(Bridge.of("name", d.getString("name").getValue(), "keys", d.getDocument("key").toJson(SHORT), "unique", d.getBoolean("unique", BsonBoolean.FALSE).getValue()));
                    return all;
                }
                case "count": return Bridge.text(r, "filter").isBlank() ? collection(r).estimatedDocumentCount() : collection(r).countDocuments(document(r, "filter"));
                case "find": {
                    FindIterable<BsonDocument> f = collection(r).find(document(r, "filter")).sort(document(r, "sort")).projection(document(r, "projection")).skip(Bridge.number(r, "skip", 0));
                    int max = Bridge.number(r, "max", 100);
                    return list(f.limit(max + 1), max);
                }
                case "document": {
                    BsonDocument d = collection(r).find(document(r, "key")).first();
                    if (d == null) throw new Bridge.Problem("El documento ya no existe");
                    return d.toJson(LONG);
                }
                case "insert": {
                    BsonValue v = value(Bridge.text(r, "text"));
                    if (v.isArray()) collection(r).insertMany(v.asArray().stream().map(BsonValue::asDocument).toList()); else collection(r).insertOne(v.asDocument());
                    return null;
                }
                case "replace": return replace(r);
                case "delete": return collection(r).deleteOne(document(r, "key")).getDeletedCount();
                case "createCollection": client.getDatabase(Bridge.text(r, "db")).createCollection(Bridge.text(r, "collection")); return null;
                case "dropCollection": collection(r).drop(); return null;
                case "run": return new Shell(Bridge.text(r, "db").isEmpty() ? home : Bridge.text(r, "db"), Bridge.text(r, "text"), Bridge.number(r, "max", 100)).run();
                default: throw new Bridge.Problem("Operación desconocida: " + op);
            }
        } catch (JsonParseException | BsonInvalidOperationException e) {
            throw new Bridge.Problem("No se entiende: " + e.getMessage());
        } catch (IllegalStateException e) {
            if (stop != stops) throw new Bridge.Problem("Consulta detenida");
            throw e;
        }
    }

    static BsonDocument document(Map<String, Object> r, String key) { return Bridge.text(r, key).isBlank() ? new BsonDocument() : BsonDocument.parse(Bridge.text(r, key)); }
    static BsonValue value(String text) { return BsonDocument.parse("{\"v\": " + text + "}").get("v"); }

    Map<String, Object> list(MongoIterable<BsonDocument> all, int max) {
        List<Object> docs = new ArrayList<>(), ids = new ArrayList<>();
        boolean more = false;
        long size = 0;
        try (MongoCursor<BsonDocument> c = all.iterator()) {
            running = c;
            while (c.hasNext()) {
                if (docs.size() == max || size > 30_000_000) { more = true; break; }
                BsonDocument d = c.next();
                String text = d.toJson(SHORT);
                size += text.length();
                docs.add(text);
                // Written without losing the type, to find it again.
                ids.add(d.containsKey("_id") ? new BsonDocument("_id", d.get("_id")).toJson(JsonWriterSettings.builder().outputMode(JsonMode.EXTENDED).build()) : null);
            }
        } finally {
            running = null;
        }
        return Bridge.of("docs", docs, "ids", ids, "more", more);
    }

    /** Saves an edited document, unless it has changed since it was read. */
    Object replace(Map<String, Object> r) throws Exception {
        BsonDocument now = collection(r).find(document(r, "key")).first(), edited = BsonDocument.parse(Bridge.text(r, "after"));
        if (now == null) throw new Bridge.Problem("El documento ya no existe");
        if (!now.toJson(LONG).equals(Bridge.text(r, "before"))) throw new Bridge.Problem("Otro programa ha cambiado el documento. Vuelve a abrirlo");
        // The readable form does not tell a long from an int, so what was not touched keeps its own value.
        BsonDocument merged = keep(now, edited).asDocument();
        if (!Objects.equals(merged.get("_id"), now.get("_id"))) throw new Bridge.Problem("El _id de un documento no se puede cambiar");
        if (collection(r).replaceOne(now, merged).getMatchedCount() == 0) throw new Bridge.Problem("Otro programa ha cambiado el documento. Vuelve a abrirlo");
        return null;
    }
    static BsonValue keep(BsonValue old, BsonValue now) {
        if (old == null) return now;
        if (json(old).equals(json(now))) return old;
        if (old.isDocument() && now.isDocument()) {
            BsonDocument out = new BsonDocument();
            now.asDocument().forEach((k, v) -> out.put(k, keep(old.asDocument().get(k), v)));
            return out;
        }
        if (old.isArray() && now.isArray()) {
            BsonArray out = new BsonArray();
            for (int i = 0; i < now.asArray().size(); i++) out.add(keep(i < old.asArray().size() ? old.asArray().get(i) : null, now.asArray().get(i)));
            return out;
        }
        // A new number keeps the kind of the old one.
        if (old.isInt64() && now.isInt32()) return new BsonInt64(now.asInt32().getValue());
        if (old.isDouble() && now.isInt32()) return new BsonDouble(now.asInt32().getValue());
        return now;
    }
    static String json(BsonValue v) { return new BsonDocument("v", v).toJson(SHORT); }

    /** Reads commands such as `db.users.find({age: {$gt: 3}}).sort({name: 1})`. */
    class Shell {
        final String db, s;
        final int max;
        int at;

        Shell(String db, String s, int max) { this.db = db; this.s = s.strip().replaceFirst(";$", ""); this.max = max; }

        Object run() throws Exception {
            if (s.matches("(?i)show\\s+(dbs|databases)")) return Bridge.of("text", String.join("\n", client.listDatabaseNames().into(new ArrayList<>())));
            if (s.matches("(?i)show\\s+(collections|tables)")) return Bridge.of("text", String.join("\n", client.getDatabase(db).listCollectionNames().into(new ArrayList<>())));
            if (s.matches("(?i)use\\s+\\S+")) return Bridge.of("text", "Usando " + s.split("\\s+")[1], "db", s.split("\\s+")[1]);
            if (s.startsWith("{")) return command(BsonDocument.parse(s));
            if (!s.matches("(?s)db\\s*[.\\[].*")) throw new Bridge.Problem("Los comandos empiezan por db. o son un documento de comando como {ping: 1}");
            at = 2;
            List<String> path = new ArrayList<>();
            List<BsonValue> args = null;
            while (args == null) {
                path.add(name());
                if (at >= s.length()) throw new Bridge.Problem("Falta qué hacer, por ejemplo " + s + ".find({})");
                if (s.charAt(at) == '(') args = arguments();
            }
            String method = path.remove(path.size() - 1);
            if (path.isEmpty()) {
                if (method.equals("getCollection")) { path.add(args.get(0).asString().getValue()); method = name(); args = arguments(); }
                else return onDatabase(method, args);
            }
            return onCollection(client.getDatabase(db).getCollection(String.join(".", path), BsonDocument.class), method, args);
        }

        String name() throws Bridge.Problem {
            space();
            if (at < s.length() && s.charAt(at) == '[') {
                int end = s.indexOf(']', at);
                String n = s.substring(at + 1, end).strip();
                at = end + 1;
                return n.substring(1, n.length() - 1);
            }
            if (at >= s.length() || s.charAt(at) != '.') throw new Bridge.Problem("No se entiende a partir de: " + s.substring(Math.min(at, s.length())));
            at++;
            space();
            int from = at;
            while (at < s.length() && (Character.isJavaIdentifierPart(s.charAt(at)) || s.charAt(at) == '-')) at++;
            String n = s.substring(from, at);
            space();
            return n;
        }
        void space() { while (at < s.length() && Character.isWhitespace(s.charAt(at))) at++; }

        /** The values between the parentheses, found by their matching one outside of any text. */
        List<BsonValue> arguments() throws Bridge.Problem {
            space();
            if (at >= s.length() || s.charAt(at) != '(') throw new Bridge.Problem("Faltan los paréntesis");
            int depth = 0, from = at;
            char quote = 0;
            for (; at < s.length(); at++) {
                char c = s.charAt(at);
                if (quote != 0) { if (c == '\\') at++; else if (c == quote) quote = 0; }
                else if (c == '"' || c == '\'') quote = c;
                else if ("([{".indexOf(c) >= 0) depth++;
                else if (")]}".indexOf(c) >= 0 && --depth == 0) break;
            }
            if (at >= s.length()) throw new Bridge.Problem("Falta cerrar un paréntesis");
            String inside = s.substring(from + 1, at);
            at++;
            space();
            return inside.isBlank() ? List.of() : value("[" + inside + "]").asArray();
        }

        Object command(BsonDocument c) { return Bridge.of("text", client.getDatabase(db).runCommand(c, BsonDocument.class).toJson(LONG)); }

        Object onDatabase(String method, List<BsonValue> a) throws Exception {
            switch (method) {
                case "runCommand": return command(a.get(0).isString() ? new BsonDocument(a.get(0).asString().getValue(), new BsonInt32(1)) : a.get(0).asDocument());
                case "adminCommand": return Bridge.of("text", client.getDatabase("admin").runCommand(a.get(0).asDocument(), BsonDocument.class).toJson(LONG));
                case "getCollectionNames": return Bridge.of("text", String.join("\n", client.getDatabase(db).listCollectionNames().into(new ArrayList<>())));
                case "createCollection": client.getDatabase(db).createCollection(a.get(0).asString().getValue()); return Bridge.of("text", "Colección creada");
                case "dropDatabase": client.getDatabase(db).drop(); return Bridge.of("text", "Base de datos " + db + " borrada");
                case "stats": return command(new BsonDocument("dbStats", new BsonInt32(1)));
                default: throw new Bridge.Problem("db." + method + "() no está disponible aquí. Prueba con db.runCommand({…})");
            }
        }

        Object onCollection(MongoCollection<BsonDocument> c, String method, List<BsonValue> a) throws Exception {
            BsonDocument first = !a.isEmpty() && a.get(0).isDocument() ? a.get(0).asDocument() : new BsonDocument();
            BsonDocument options = a.size() > 2 && a.get(2).isDocument() ? a.get(2).asDocument() : new BsonDocument();
            boolean upsert = options.getBoolean("upsert", BsonBoolean.FALSE).getValue();
            switch (method) {
                case "find": case "findOne": {
                    FindIterable<BsonDocument> f = c.find(first);
                    if (a.size() > 1) f.projection(a.get(1).asDocument());
                    int limit = method.equals("findOne") ? 1 : max;
                    boolean asked = method.equals("findOne");
                    while (at < s.length()) {
                        String m = name();
                        List<BsonValue> x = arguments();
                        switch (m) {
                            case "sort": f.sort(x.get(0).asDocument()); break;
                            case "limit": limit = Math.min(max, Math.abs(x.get(0).asNumber().intValue())); asked = limit < max; break;
                            case "skip": f.skip(x.get(0).asNumber().intValue()); break;
                            case "projection": f.projection(x.get(0).asDocument()); break;
                            case "hint": f.hint(x.get(0).asDocument()); break;
                            case "count": return Bridge.of("text", "" + c.countDocuments(first));
                            case "explain": return Bridge.of("text", f.explain(BsonDocument.class, ExplainVerbosity.EXECUTION_STATS).toJson(LONG));
                            case "pretty": case "toArray": break;
                            default: throw new Bridge.Problem("." + m + "() no está disponible aquí");
                        }
                    }
                    Map<String, Object> out = list(f.limit(asked ? limit : limit + 1), limit);
                    return out;
                }
                case "aggregate": {
                    List<Bson> steps = new ArrayList<>();
                    for (BsonValue v : a.get(0).isArray() ? a.get(0).asArray() : a) steps.add(v.asDocument());
                    return list(c.aggregate(steps), max);
                }
                case "distinct": {
                    BsonArray all = new BsonArray(c.distinct(a.get(0).asString().getValue(), a.size() > 1 ? a.get(1).asDocument() : new BsonDocument(), BsonValue.class).into(new ArrayList<>()));
                    return Bridge.of("text", all.stream().map(v -> json(v).replaceFirst("^\\{\"v\": ", "").replaceFirst("}$", "")).reduce((x, y) -> x + "\n" + y).orElse("Ninguno"));
                }
                case "count": case "countDocuments": return Bridge.of("text", "" + c.countDocuments(first));
                case "estimatedDocumentCount": return Bridge.of("text", "" + c.estimatedDocumentCount());
                case "insertOne": case "insert": if (a.get(0).isDocument()) { c.insertOne(first); return Bridge.of("text", "1 documento insertado"); } // falls through
                case "insertMany": { List<BsonDocument> l = a.get(0).asArray().stream().map(BsonValue::asDocument).toList(); c.insertMany(l); return Bridge.of("text", l.size() + " documentos insertados"); }
                case "updateOne": case "updateMany": {
                    UpdateOptions o = new UpdateOptions().upsert(upsert);
                    if (options.containsKey("arrayFilters")) o.arrayFilters(options.getArray("arrayFilters").stream().map(BsonValue::asDocument).toList());
                    boolean many = method.equals("updateMany");
                    var u = a.get(1).isArray()
                        ? (many ? c.updateMany(first, a.get(1).asArray().stream().map(v -> (Bson) v.asDocument()).toList(), o) : c.updateOne(first, a.get(1).asArray().stream().map(v -> (Bson) v.asDocument()).toList(), o))
                        : (many ? c.updateMany(first, a.get(1).asDocument(), o) : c.updateOne(first, a.get(1).asDocument(), o));
                    return Bridge.of("text", u.getMatchedCount() + " encontrados, " + u.getModifiedCount() + " cambiados" + (u.getUpsertedId() != null ? ", 1 insertado" : ""));
                }
                case "replaceOne": { var u = c.replaceOne(first, a.get(1).asDocument(), new ReplaceOptions().upsert(upsert)); return Bridge.of("text", u.getMatchedCount() + " encontrados, " + u.getModifiedCount() + " cambiados"); }
                // Without a filter these would act on everything, which the real shell also refuses.
                case "deleteOne": case "deleteMany": {
                    if (a.isEmpty()) throw new Bridge.Problem("Falta el filtro. Para borrar todo: deleteMany({})");
                    return Bridge.of("text", (method.equals("deleteOne") ? c.deleteOne(first) : c.deleteMany(first)).getDeletedCount() + " borrados");
                }
                case "createIndex": {
                    BsonDocument o = a.size() > 1 ? a.get(1).asDocument() : new BsonDocument();
                    BsonDocument index = new BsonDocument("key", first).append("name", o.get("name", new BsonString(String.join("_", first.entrySet().stream().map(e -> e.getKey() + "_" + (e.getValue().isNumber() ? "" + e.getValue().asNumber().intValue() : e.getValue().asString().getValue())).toList()))));
                    index.putAll(o);
                    return command(new BsonDocument("createIndexes", new BsonString(c.getNamespace().getCollectionName())).append("indexes", new BsonArray(List.of(index))));
                }
                case "dropIndex": if (a.get(0).isString()) c.dropIndex(a.get(0).asString().getValue()); else c.dropIndex(first); return Bridge.of("text", "Índice borrado");
                case "getIndexes": return list(c.listIndexes(BsonDocument.class), max);
                case "drop": c.drop(); return Bridge.of("text", "Colección borrada");
                case "stats": return command(new BsonDocument("collStats", new BsonString(c.getNamespace().getCollectionName())));
                default: throw new Bridge.Problem("." + method + "() no está disponible aquí. Prueba con db.runCommand({…})");
            }
        }
    }
}
