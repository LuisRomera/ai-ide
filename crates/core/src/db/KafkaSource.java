import java.net.URI;
import java.net.http.*;
import java.nio.ByteBuffer;
import java.nio.charset.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import java.util.stream.*;
import org.apache.avro.Schema;
import org.apache.avro.generic.GenericDatumReader;
import org.apache.avro.io.DecoderFactory;
import org.apache.kafka.clients.admin.*;
import org.apache.kafka.clients.consumer.*;
import org.apache.kafka.clients.producer.*;
import org.apache.kafka.common.*;
import org.apache.kafka.common.config.ConfigResource;
import org.apache.kafka.common.header.Header;
import org.apache.kafka.common.serialization.*;

/** A Kafka cluster: brokers, topics and their messages, and consumer groups. */
public class KafkaSource implements Bridge.Source {
    static final int WAIT = 20, SCAN = 200_000, MAX_RAW = 1_000_000;
    final Properties base = new Properties();
    final Admin admin;
    final String registry, registryAuth;
    final Map<Integer, Object> schemas = new ConcurrentHashMap<>();
    volatile long stops;

    public KafkaSource(Map<String, Object> how) throws Exception {
        base.put("bootstrap.servers", Bridge.text(how, "url").replaceFirst("^kafka://", ""));
        String mechanism = Bridge.option(how, "mechanism");
        boolean tls = Bridge.option(how, "tls").equals("true"), sasl = !mechanism.isEmpty();
        if (tls || sasl) base.put("security.protocol", (sasl ? "SASL_" : "") + (tls ? "SSL" : "PLAINTEXT"));
        if (sasl) {
            base.put("sasl.mechanism", mechanism);
            String module = mechanism.equals("PLAIN") ? "plain.PlainLoginModule" : "scram.ScramLoginModule";
            base.put("sasl.jaas.config", "org.apache.kafka.common.security." + module + " required username=" + quote(Bridge.text(how, "user")) + " password=" + quote(Bridge.text(how, "password")) + ";");
        }
        // Anything the client understands, such as a trust store. These win.
        Properties extra = new Properties();
        extra.load(new java.io.StringReader(Bridge.option(how, "properties")));
        base.putAll(extra);
        registry = Bridge.option(how, "registry").replaceFirst("/+$", "");
        String user = Bridge.option(how, "registryUser");
        registryAuth = user.isEmpty() ? null : "Basic " + Base64.getEncoder().encodeToString((user + ":" + Bridge.option(how, "registryPassword")).getBytes(StandardCharsets.UTF_8));
        Properties p = copy();
        p.put("request.timeout.ms", "15000");
        p.put("default.api.timeout.ms", "18000");
        admin = Admin.create(p);
        try {
            admin.describeCluster().nodes().get(WAIT, TimeUnit.SECONDS);
        } catch (Exception e) {
            admin.close(Duration.ZERO);
            throw e;
        }
    }

    static String quote(String s) { return '"' + s.replace("\\", "\\\\").replace("\"", "\\\"") + '"'; }
    Properties copy() { Properties p = new Properties(); p.putAll(base); return p; }
    static <T> T get(KafkaFuture<T> f) throws Exception { return f.get(WAIT, TimeUnit.SECONDS); }

    public boolean concurrent() { return true; }
    public boolean cancel() { stops++; return true; }
    public void close() { admin.close(Duration.ofSeconds(1)); }

    public Map<String, Object> describe() throws Exception {
        int n = get(admin.describeCluster().nodes()).size();
        return Bridge.of("product", "Kafka, " + n + (n == 1 ? " broker" : " brokers"));
    }

    public Object ask(String op, Map<String, Object> r) throws Exception {
        String topic = Bridge.text(r, "topic"), group = Bridge.text(r, "group");
        switch (op) {
            case "brokers": return brokers();
            case "topics": return topics();
            case "partitions": return partitions(topic);
            case "configs": return configs(resource(r));
            case "setConfig": {
                boolean unset = r.get("value") == null;
                AlterConfigOp change = new AlterConfigOp(new ConfigEntry(Bridge.text(r, "name"), Bridge.text(r, "value")), unset ? AlterConfigOp.OpType.DELETE : AlterConfigOp.OpType.SET);
                get(admin.incrementalAlterConfigs(Map.of(resource(r), List.of(change))).all());
                return null;
            }
            case "createTopic": {
                int replicas = Bridge.number(r, "replicas", 0);
                get(admin.createTopics(List.of(new NewTopic(topic, Optional.of(Bridge.number(r, "partitions", 1)), replicas > 0 ? Optional.of((short) replicas) : Optional.empty()))).all());
                return null;
            }
            case "addPartitions": get(admin.createPartitions(Map.of(topic, NewPartitions.increaseTo(Bridge.number(r, "total", 0)))).all()); return null;
            case "deleteTopic": get(admin.deleteTopics(List.of(topic)).all()); return null;
            case "purge": {
                Map<TopicPartition, RecordsToDelete> all = new HashMap<>();
                offsets(chosen(topic, r), OffsetSpec.latest()).forEach((p, o) -> all.put(p, RecordsToDelete.beforeOffset(o)));
                get(admin.deleteRecords(all).all());
                return null;
            }
            case "groups": return groups();
            case "group": return group(group);
            case "deleteGroup": get(admin.deleteConsumerGroups(List.of(group)).all()); return null;
            case "setOffsets": return setOffsets(group, topic, r);
            case "messages": return messages(topic, r);
            case "follow": return follow(topic, r);
            case "message": return message(topic, r);
            case "produce": return produce(topic, r);
            default: throw new Bridge.Problem("Operación desconocida: " + op);
        }
    }

    Object brokers() throws Exception {
        DescribeClusterResult c = admin.describeCluster();
        Node controller = get(c.controller());
        return get(c.nodes()).stream().sorted(Comparator.comparingInt(Node::id))
            .map(n -> Bridge.of("id", n.id(), "host", n.host() + ":" + n.port(), "rack", n.rack(), "controller", controller != null && controller.id() == n.id())).toList();
    }

    Object topics() throws Exception {
        Collection<String> names = get(admin.listTopics(new ListTopicsOptions().listInternal(true)).names());
        return get(admin.describeTopics(names).allTopicNames()).values().stream().sorted(Comparator.comparing(TopicDescription::name))
            .map(t -> Bridge.of("name", t.name(), "partitions", t.partitions().size(), "internal", t.isInternal() || t.name().startsWith("__"))).toList();
    }

    Object partitions(String topic) throws Exception {
        TopicDescription t = get(admin.describeTopics(List.of(topic)).allTopicNames()).get(topic);
        List<TopicPartition> all = t.partitions().stream().map(p -> new TopicPartition(topic, p.partition())).toList();
        Map<TopicPartition, Long> first = offsets(all, OffsetSpec.earliest()), last = offsets(all, OffsetSpec.latest());
        return t.partitions().stream().map(p -> {
            TopicPartition tp = new TopicPartition(topic, p.partition());
            return Bridge.of("partition", p.partition(), "start", first.get(tp), "end", last.get(tp), "leader", p.leader() == null ? null : p.leader().id(),
                "replicas", p.replicas().stream().map(Node::id).toList(), "isr", p.isr().stream().map(Node::id).toList());
        }).toList();
    }

    Map<TopicPartition, Long> offsets(Collection<TopicPartition> all, OffsetSpec at) throws Exception {
        Map<TopicPartition, OffsetSpec> ask = new HashMap<>();
        for (TopicPartition p : all) ask.put(p, at);
        Map<TopicPartition, Long> out = new HashMap<>();
        get(admin.listOffsets(ask).all()).forEach((p, o) -> out.put(p, o.offset()));
        return out;
    }

    /** The partition in the request, or all of them. */
    List<TopicPartition> chosen(String topic, Map<String, Object> r) throws Exception {
        if (r.get("partition") instanceof Number n) return List.of(new TopicPartition(topic, n.intValue()));
        return get(admin.describeTopics(List.of(topic)).allTopicNames()).get(topic).partitions().stream().map(p -> new TopicPartition(topic, p.partition())).toList();
    }

    static ConfigResource resource(Map<String, Object> r) {
        String broker = Bridge.text(r, "broker");
        return broker.isEmpty() ? new ConfigResource(ConfigResource.Type.TOPIC, Bridge.text(r, "topic")) : new ConfigResource(ConfigResource.Type.BROKER, broker);
    }

    Object configs(ConfigResource of) throws Exception {
        return get(admin.describeConfigs(List.of(of)).all()).get(of).entries().stream().sorted(Comparator.comparing(ConfigEntry::name))
            .map(c -> Bridge.of("name", c.name(), "value", c.isSensitive() ? null : c.value(), "changed", c.source() == ConfigEntry.ConfigSource.DYNAMIC_TOPIC_CONFIG || c.source() == ConfigEntry.ConfigSource.DYNAMIC_BROKER_CONFIG, "fixed", c.isReadOnly())).toList();
    }

    Object groups() throws Exception {
        return get(admin.listGroups().all()).stream().sorted(Comparator.comparing(GroupListing::groupId))
            .map(g -> Bridge.of("name", g.groupId(), "state", g.groupState().map(Object::toString).orElse(""), "type", g.type().map(Object::toString).orElse(""))).toList();
    }

    Object group(String name) throws Exception {
        ConsumerGroupDescription g = get(admin.describeConsumerGroups(List.of(name)).all()).get(name);
        Map<TopicPartition, OffsetAndMetadata> at = get(admin.listConsumerGroupOffsets(name).partitionsToOffsetAndMetadata());
        Map<TopicPartition, String> owner = new HashMap<>();
        for (MemberDescription m : g.members()) for (TopicPartition p : m.assignment().topicPartitions()) owner.put(p, m.clientId() + " " + m.host());
        Set<TopicPartition> all = new HashSet<>(at.keySet());
        all.addAll(owner.keySet());
        // Offsets may remain for topics that were deleted.
        Set<String> topics = get(admin.listTopics(new ListTopicsOptions().listInternal(true)).names());
        List<TopicPartition> live = all.stream().filter(p -> topics.contains(p.topic())).toList();
        Map<TopicPartition, Long> first = offsets(live, OffsetSpec.earliest()), last = offsets(live, OffsetSpec.latest());
        List<Object> rows = new ArrayList<>();
        for (TopicPartition p : all.stream().sorted(Comparator.comparing(TopicPartition::topic).thenComparing(TopicPartition::partition)).toList()) {
            OffsetAndMetadata o = at.get(p);
            Long end = last.get(p);
            rows.add(Bridge.of("topic", p.topic(), "partition", p.partition(), "start", first.get(p), "end", end, "offset", o == null ? null : o.offset(),
                "lag", o == null || end == null ? null : Math.max(0, end - o.offset()), "owner", owner.get(p)));
        }
        return Bridge.of("state", g.groupState().toString(), "coordinator", g.coordinator() == null ? "" : String.valueOf(g.coordinator().id()), "members", g.members().size(), "rows", rows);
    }

    Object setOffsets(String group, String topic, Map<String, Object> r) throws Exception {
        List<TopicPartition> parts = chosen(topic, r);
        Map<TopicPartition, Long> first = offsets(parts, OffsetSpec.earliest()), last = offsets(parts, OffsetSpec.latest()), to = position(parts, r, first, last);
        Map<TopicPartition, OffsetAndMetadata> next = new HashMap<>();
        to.forEach((p, o) -> next.put(p, new OffsetAndMetadata(o)));
        try {
            get(admin.alterConsumerGroupOffsets(group, next).all());
        } catch (ExecutionException e) {
            if (e.getCause() instanceof org.apache.kafka.common.errors.UnknownMemberIdException) throw new Bridge.Problem("El grupo tiene consumidores conectados. Hay que pararlos para cambiar sus offsets");
            throw e;
        }
        return null;
    }

    /** Where "start", "end", an offset or a time is in each partition. */
    Map<TopicPartition, Long> position(List<TopicPartition> parts, Map<String, Object> r, Map<TopicPartition, Long> first, Map<TopicPartition, Long> last) throws Exception {
        String from = Bridge.text(r, "from");
        long value = r.get("value") instanceof Number n ? n.longValue() : 0;
        Map<TopicPartition, Long> times = from.equals("time") ? offsets(parts, OffsetSpec.forTimestamp(value)) : Map.of(), out = new HashMap<>();
        for (TopicPartition p : parts) {
            long to = switch (from) {
                case "start" -> first.get(p);
                case "offset" -> Math.max(first.get(p), Math.min(last.get(p), value));
                case "time" -> times.get(p) < 0 ? last.get(p) : times.get(p); // nothing that recent
                default -> last.get(p);
            };
            out.put(p, to);
        }
        return out;
    }

    KafkaConsumer<byte[], byte[]> consumer() {
        Properties p = copy();
        p.put("enable.auto.commit", "false");
        p.put("auto.offset.reset", "earliest");
        p.put("max.poll.records", "2000");
        p.put("default.api.timeout.ms", "15000");
        p.remove("group.id"); // looking must never move the offsets of a group
        return new KafkaConsumer<>(p, new ByteArrayDeserializer(), new ByteArrayDeserializer());
    }

    /**
     * Reads messages. From the end it gives the last ones; from anywhere else, the next ones. A filter looks at
     * many more messages than it returns.
     */
    Object messages(String topic, Map<String, Object> r) throws Exception {
        long stop = stops;
        int max = Bridge.number(r, "max", 100);
        String filter = Bridge.text(r, "filter").toLowerCase(Locale.ROOT);
        boolean latest = Bridge.text(r, "from").equals("end");
        List<TopicPartition> parts = chosen(topic, r);
        Map<TopicPartition, Long> first = offsets(parts, OffsetSpec.earliest()), last = offsets(parts, OffsetSpec.latest()), at = position(parts, r, first, last);
        if (latest) {
            long each = Math.max(1, filter.isEmpty() ? Math.min(max, 20_000 / parts.size()) : SCAN / parts.size());
            at.replaceAll((p, o) -> Math.max(first.get(p), o - each));
        }
        Comparator<ConsumerRecord<?, ?>> order = Comparator.<ConsumerRecord<?, ?>>comparingLong(ConsumerRecord::timestamp).thenComparing(ConsumerRecord::partition).thenComparing(ConsumerRecord::offset);
        // Keeps only the wanted ones while reading, so memory does not depend on how many are looked at.
        PriorityQueue<ConsumerRecord<byte[], byte[]>> found = new PriorityQueue<>(latest ? order : order.reversed());
        long scanned = 0;
        boolean complete = true;
        try (KafkaConsumer<byte[], byte[]> c = consumer()) {
            Set<TopicPartition> pending = new HashSet<>(parts);
            pending.removeIf(p -> at.get(p) >= last.get(p));
            c.assign(pending);
            for (TopicPartition p : pending) c.seek(p, at.get(p));
            Map<TopicPartition, Integer> taken = new HashMap<>();
            long progress = System.nanoTime();
            while (!pending.isEmpty()) {
                if (stop != stops || scanned >= SCAN * 5L) { complete = false; break; }
                ConsumerRecords<byte[], byte[]> batch = c.poll(Duration.ofMillis(500));
                for (ConsumerRecord<byte[], byte[]> m : batch) {
                    TopicPartition p = new TopicPartition(topic, m.partition());
                    if (m.offset() >= last.get(p)) continue;
                    scanned++;
                    if (!filter.isEmpty() && !matches(m, r, filter)) continue;
                    found.add(m);
                    taken.merge(p, 1, Integer::sum);
                    if (found.size() > max) found.poll();
                }
                // Going forward, no partition can contribute more than all that is asked for.
                pending.removeIf(p -> c.position(p) >= last.get(p) || !latest && taken.getOrDefault(p, 0) >= max);
                c.assign(pending);
                if (!batch.isEmpty()) progress = System.nanoTime();
                else if (System.nanoTime() - progress > 15_000_000_000L) throw new Bridge.Problem("Los brokers no entregan mensajes. ¿Son accesibles las direcciones que anuncian?");
            }
        }
        List<ConsumerRecord<byte[], byte[]>> list = new ArrayList<>(found);
        list.sort(latest ? order.reversed() : order);
        List<Object> rows = new ArrayList<>();
        for (ConsumerRecord<byte[], byte[]> m : list) rows.add(row(m, r));
        return Bridge.of("rows", rows, "scanned", scanned, "complete", complete);
    }

    /** What arrived since the given offsets; without them, only says where the end is. */
    Object follow(String topic, Map<String, Object> r) throws Exception {
        Map<TopicPartition, Long> last = offsets(chosen(topic, r), OffsetSpec.latest()), from = new HashMap<>();
        Map<String, Object> known = r.get("offsets") == null ? null : Bridge.object(r.get("offsets"));
        List<Object> rows = new ArrayList<>();
        if (known != null) {
            last.forEach((p, end) -> {
                long o = known.get("" + p.partition()) instanceof Number n ? n.longValue() : 0;
                if (o < end) from.put(p, Math.max(o, end - 500)); // a flood is not readable anyway
            });
        }
        if (!from.isEmpty()) {
            List<ConsumerRecord<byte[], byte[]>> list = new ArrayList<>();
            try (KafkaConsumer<byte[], byte[]> c = consumer()) {
                Set<TopicPartition> pending = new HashSet<>(from.keySet());
                c.assign(pending);
                from.forEach(c::seek);
                for (long until = System.nanoTime() + 5_000_000_000L; !pending.isEmpty() && System.nanoTime() < until; ) {
                    for (ConsumerRecord<byte[], byte[]> m : c.poll(Duration.ofMillis(300))) if (m.offset() < last.get(new TopicPartition(topic, m.partition()))) list.add(m);
                    pending.removeIf(p -> c.position(p) >= last.get(p));
                    c.assign(pending);
                }
            }
            list.sort(Comparator.comparingLong(ConsumerRecord::timestamp));
            String filter = Bridge.text(r, "filter").toLowerCase(Locale.ROOT);
            for (ConsumerRecord<byte[], byte[]> m : list) if (filter.isEmpty() || matches(m, r, filter)) rows.add(row(m, r));
        }
        Map<String, Object> next = new LinkedHashMap<>();
        last.forEach((p, o) -> next.put("" + p.partition(), o));
        return Bridge.of("rows", rows, "offsets", next);
    }

    boolean matches(ConsumerRecord<byte[], byte[]> m, Map<String, Object> r, String filter) {
        for (String s : new String[] { decode(m.key(), Bridge.text(r, "keyFormat")), decode(m.value(), Bridge.text(r, "valueFormat")) })
            if (s != null && s.toLowerCase(Locale.ROOT).contains(filter)) return true;
        for (Header h : m.headers()) if ((h.key() + "=" + decode(h.value(), "string")).toLowerCase(Locale.ROOT).contains(filter)) return true;
        return false;
    }

    Object row(ConsumerRecord<byte[], byte[]> m, Map<String, Object> r) {
        return Bridge.of("partition", m.partition(), "offset", m.offset(), "time", m.timestamp(), "key", shorten(decode(m.key(), Bridge.text(r, "keyFormat"))), "value", shorten(decode(m.value(), Bridge.text(r, "valueFormat"))),
            "headers", headers(m), "size", Math.max(0, m.serializedKeySize()) + Math.max(0, m.serializedValueSize()));
    }
    static String shorten(String s) { return s != null && s.length() > 2000 ? s.substring(0, 2000) + "…" : s; }
    List<Object> headers(ConsumerRecord<byte[], byte[]> m) {
        List<Object> out = new ArrayList<>();
        for (Header h : m.headers()) out.add(new Object[] { h.key(), decode(h.value(), "") });
        return out;
    }

    /** One whole message, with its bytes. */
    Object message(String topic, Map<String, Object> r) throws Exception {
        TopicPartition p = new TopicPartition(topic, Bridge.number(r, "partition", 0));
        long offset = ((Number) r.get("offset")).longValue();
        try (KafkaConsumer<byte[], byte[]> c = consumer()) {
            c.assign(List.of(p));
            c.seek(p, offset);
            for (long until = System.nanoTime() + 10_000_000_000L; System.nanoTime() < until; ) {
                for (ConsumerRecord<byte[], byte[]> m : c.poll(Duration.ofMillis(500))) {
                    if (m.offset() != offset) throw new Bridge.Problem("Ese mensaje ya no está en el tema");
                    return Bridge.of("key", decode(m.key(), Bridge.text(r, "keyFormat")), "value", decode(m.value(), Bridge.text(r, "valueFormat")), "headers", headers(m), "keyBytes", raw(m.key()), "valueBytes", raw(m.value()));
                }
            }
        }
        throw new Bridge.Problem("No se pudo leer el mensaje");
    }
    static String raw(byte[] b) { return b == null ? null : Base64.getEncoder().encodeToString(b.length > MAX_RAW ? Arrays.copyOf(b, MAX_RAW) : b); }

    Object produce(String topic, Map<String, Object> r) throws Exception {
        Properties p = copy();
        p.put("max.block.ms", "15000");
        p.put("delivery.timeout.ms", "20000");
        p.put("request.timeout.ms", "15000");
        p.put("linger.ms", "0");
        Integer partition = r.get("partition") instanceof Number n ? n.intValue() : null;
        ProducerRecord<byte[], byte[]> m = new ProducerRecord<>(topic, partition, encode((String) r.get("key"), Bridge.text(r, "keyFormat")), encode((String) r.get("value"), Bridge.text(r, "valueFormat")));
        if (r.get("headers") instanceof List<?> l) for (Object h : l) m.headers().add((String) ((List<?>) h).get(0), ((String) ((List<?>) h).get(1)).getBytes(StandardCharsets.UTF_8));
        try (KafkaProducer<byte[], byte[]> out = new KafkaProducer<>(p, new ByteArraySerializer(), new ByteArraySerializer())) {
            RecordMetadata sent = out.send(m).get(WAIT + 5, TimeUnit.SECONDS);
            return Bridge.of("partition", sent.partition(), "offset", sent.offset());
        }
    }

    static byte[] encode(String s, String format) throws Bridge.Problem {
        if (s == null) return null;
        try {
            return switch (format) {
                case "int" -> ByteBuffer.allocate(4).putInt(Integer.parseInt(s.strip())).array();
                case "long" -> ByteBuffer.allocate(8).putLong(Long.parseLong(s.strip())).array();
                case "double" -> ByteBuffer.allocate(8).putDouble(Double.parseDouble(s.strip())).array();
                case "hex" -> HexFormat.of().parseHex(s.replaceAll("\\s|^0x", ""));
                default -> s.getBytes(StandardCharsets.UTF_8);
            };
        } catch (IllegalArgumentException e) {
            throw new Bridge.Problem("«" + shorten(s) + "» no vale para el formato elegido");
        }
    }

    String decode(byte[] b, String format) {
        if (b == null) return null;
        try {
            switch (format) {
                case "string": return new String(b, StandardCharsets.UTF_8);
                case "int": if (b.length == 4) return "" + ByteBuffer.wrap(b).getInt(); break;
                case "long": if (b.length == 8) return "" + ByteBuffer.wrap(b).getLong(); break;
                case "double": if (b.length == 8) return "" + ByteBuffer.wrap(b).getDouble(); break;
                case "hex": break;
                default: {
                    // Confluent's format: a zero, the number of the schema and the data.
                    if (!registry.isEmpty() && b.length > 5 && b[0] == 0) return withSchema(b);
                    String s = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(b)).toString();
                    if (s.chars().noneMatch(c -> c < 32 && c != '\n' && c != '\r' && c != '\t')) return s;
                }
            }
        } catch (Exception e) { /* not in that format, so its bytes */ }
        return "0x" + HexFormat.of().formatHex(b.length > 50_000 ? Arrays.copyOf(b, 50_000) : b) + (b.length > 50_000 ? "…" : "");
    }

    String withSchema(byte[] b) throws Exception {
        int id = ByteBuffer.wrap(b, 1, 4).getInt();
        Object schema = schemas.get(id);
        if (schema == null) {
            Map<String, Object> found = Bridge.object(fetch("/schemas/ids/" + id));
            String type = found.get("schemaType") == null ? "AVRO" : Bridge.text(found, "schemaType");
            if (type.equals("AVRO")) {
                Schema.Parser parser = new Schema.Parser();
                references(parser, found, new HashSet<>());
                schema = parser.parse(Bridge.text(found, "schema"));
            } else schema = type;
            schemas.put(id, schema);
        }
        if (schema.equals("JSON")) return new String(b, 5, b.length - 5, StandardCharsets.UTF_8);
        if (!(schema instanceof Schema s)) throw new Bridge.Problem("Formato no soportado");
        return new GenericDatumReader<Object>(s).read(null, DecoderFactory.get().binaryDecoder(b, 5, b.length - 5, null)).toString();
    }
    void references(Schema.Parser parser, Map<String, Object> of, Set<String> seen) throws Exception {
        if (!(of.get("references") instanceof List<?> l)) return;
        for (Object x : l) {
            Map<String, Object> ref = Bridge.object(x);
            String path = "/subjects/" + java.net.URLEncoder.encode(Bridge.text(ref, "subject"), StandardCharsets.UTF_8) + "/versions/" + ref.get("version");
            if (!seen.add(path)) continue;
            Map<String, Object> found = Bridge.object(fetch(path));
            references(parser, found, seen);
            parser.parse(Bridge.text(found, "schema"));
        }
    }
    static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    Object fetch(String path) throws Exception {
        HttpRequest.Builder q = HttpRequest.newBuilder(URI.create(registry + path)).timeout(Duration.ofSeconds(8));
        if (registryAuth != null) q.header("Authorization", registryAuth);
        HttpResponse<String> a = HTTP.send(q.build(), HttpResponse.BodyHandlers.ofString());
        if (a.statusCode() != 200) throw new Bridge.Problem("El registro de esquemas responde " + a.statusCode());
        return new Bridge.Json(a.body()).value();
    }
}
