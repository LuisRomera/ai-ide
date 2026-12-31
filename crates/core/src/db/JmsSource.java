import jakarta.jms.*;
import jakarta.jms.Queue;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;

/**
 * A messaging broker through JMS. Written for `jakarta.jms`; for clients of the older `javax.jms` the package is
 * changed before compiling. What JMS lacks, such as listing the queues, is asked to each broker in its own way.
 */
public class JmsSource implements Bridge.Source {
    static final int BODY = 200_000;
    final Connection connection;
    final Session session;
    final String provider;
    final Map<String, Listener> listening = new HashMap<>();

    /** Keeps the last messages that arrive while someone is looking. */
    static class Listener {
        final Session session;
        final ConcurrentLinkedQueue<Object> rows = new ConcurrentLinkedQueue<>();
        volatile long asked = System.nanoTime();
        Listener(Session s) { session = s; }
    }

    public JmsSource(Map<String, Object> how) throws Exception {
        provider = Bridge.option(how, "provider");
        String url = Bridge.text(how, "url"), user = Bridge.text(how, "user");
        ConnectionFactory f = factory(Bridge.text(how, "driver"), url);
        for (String line : Bridge.option(how, "properties").split("\n")) {
            int i = line.indexOf('=');
            if (i > 0) set(f, line.substring(0, i).strip(), line.substring(i + 1).strip());
        }
        connection = user.isEmpty() ? f.createConnection() : f.createConnection(user, Bridge.text(how, "password"));
        try {
            connection.start();
            session = connection.createSession(false, Session.AUTO_ACKNOWLEDGE);
        } catch (Exception e) {
            connection.close();
            throw e;
        }
    }

    ConnectionFactory factory(String type, String url) throws Exception {
        Class<?> c;
        try {
            c = Class.forName(type, true, getClass().getClassLoader());
        } catch (ClassNotFoundException e) {
            throw new Bridge.Problem("El conector no tiene la clase " + type);
        }
        if (provider.equals("ibmmq")) {
            java.net.URI u = java.net.URI.create(url);
            ConnectionFactory f = (ConnectionFactory) c.getConstructor().newInstance();
            set(f, "transportType", "1"); // over the network
            set(f, "hostName", u.getHost());
            set(f, "port", "" + (u.getPort() < 0 ? 1414 : u.getPort()));
            if (u.getPath() != null && u.getPath().length() > 1) set(f, "queueManager", u.getPath().substring(1));
            if (u.getQuery() != null) for (String q : u.getQuery().split("&")) set(f, q.split("=", 2)[0], q.contains("=") ? q.split("=", 2)[1] : "");
            return f;
        }
        try {
            return (ConnectionFactory) c.getConstructor(String.class).newInstance(url);
        } catch (NoSuchMethodException e) {
            ConnectionFactory f = (ConnectionFactory) c.getConstructor().newInstance();
            if (!url.isBlank()) {
                for (String name : new String[] { "uri", "brokerURL", "url", "serverUrl" }) {
                    try { set(f, name, url); return f; } catch (Bridge.Problem none) { /* the next one */ }
                }
                throw new Bridge.Problem("La clase " + type + " no tiene dónde poner la URL. Usa las propiedades");
            }
            return f;
        }
    }

    /** Calls a setter, whatever simple type it takes. */
    static void set(Object on, String name, String value) throws Exception {
        String setter = "set" + Character.toUpperCase(name.charAt(0)) + name.substring(1);
        for (java.lang.reflect.Method m : on.getClass().getMethods()) {
            if (!m.getName().equalsIgnoreCase(setter) || m.getParameterCount() != 1) continue;
            Class<?> t = m.getParameterTypes()[0];
            Object v = t == String.class ? value : t == int.class || t == Integer.class ? (Object) Integer.valueOf(value) : t == long.class || t == Long.class ? (Object) Long.valueOf(value) : t == boolean.class || t == Boolean.class ? (Object) Boolean.valueOf(value) : null;
            if (v == null) continue;
            m.invoke(on, v);
            return;
        }
        throw new Bridge.Problem("El conector no tiene la propiedad " + name);
    }

    public Map<String, Object> describe() throws JMSException {
        ConnectionMetaData m = connection.getMetaData();
        return Bridge.of("product", (m.getJMSProviderName() + " " + Objects.requireNonNullElse(m.getProviderVersion(), "")).strip());
    }
    public boolean alive() {
        try { session.createTemporaryQueue().delete(); return true; } catch (Exception e) { return false; }
    }
    public void close() throws JMSException { connection.close(); }

    public Object ask(String op, Map<String, Object> r) throws Exception {
        // Listeners nobody asks about any more, because the page was closed.
        for (Iterator<Listener> i = listening.values().iterator(); i.hasNext(); ) {
            Listener l = i.next();
            if (System.nanoTime() - l.asked > 30_000_000_000L) { l.session.close(); i.remove(); }
        }
        switch (op) {
            case "destinations": return destinations();
            case "browse": return browse(r);
            case "send": return send(r);
            case "delete": return take(r, null);
            case "move": return take(r, queue(Bridge.text(r, "to")));
            case "purge": return purge(r);
            case "listen": return listen(r);
            case "unlisten": { Listener l = listening.remove(Bridge.text(r, "name")); if (l != null) l.session.close(); return null; }
            default: throw new Bridge.Problem("Operación desconocida: " + op);
        }
    }

    Destination destination(Map<String, Object> r) throws JMSException {
        String name = Bridge.text(r, "name");
        return Boolean.TRUE.equals(r.get("topic")) ? session.createTopic(name) : queue(name);
    }

    Queue queue(String name) throws JMSException {
        if (!provider.equals("rabbitmq")) return session.createQueue(name);
        // As a plain queue of RabbitMQ, so that those made by programs without JMS work too.
        try {
            return (Queue) Class.forName("com.rabbitmq.jms.admin.RMQDestination", true, getClass().getClassLoader()).getConstructor(String.class, String.class, String.class, String.class).newInstance(name, "", name, name);
        } catch (ReflectiveOperationException e) {
            throw new JMSException("El conector de RabbitMQ no es el esperado: " + e);
        }
    }

    // ---------- What there is ----------

    /** Null when the broker does not say. */
    Object destinations() throws Exception {
        List<Object> out = new ArrayList<>();
        if (provider.equals("activemq")) {
            Object source = connection.getClass().getMethod("getDestinationSource").invoke(connection);
            Thread.sleep(400); // the broker sends them one by one
            for (Object q : (Set<?>) source.getClass().getMethod("getQueues").invoke(source)) out.add(Bridge.of("name", physical(q), "topic", false));
            for (Object t : (Set<?>) source.getClass().getMethod("getTopics").invoke(source)) out.add(Bridge.of("name", physical(t), "topic", true));
        } else if (provider.equals("artemis")) {
            for (Object name : (List<?>) new Bridge.Json(Bridge.Json.write(manage("broker", "addressNames"))).value()) {
                if (name.toString().startsWith("activemq.management") || name.toString().startsWith("activemq.notifications") || name.toString().startsWith("$")) continue;
                Object types;
                // Temporary ones, like that of this very question, may be gone by now.
                try { types = manage("address." + name, "routingTypesAsJSON"); } catch (Bridge.Problem e) { continue; }
                out.add(Bridge.of("name", name, "topic", !types.toString().contains("ANYCAST")));
            }
        } else return null;
        out.sort(Comparator.comparing(o -> Bridge.text(Bridge.object(o), "name")));
        return out;
    }
    static Object physical(Object d) throws Exception { return d.getClass().getMethod("getPhysicalName").invoke(d); }

    /** An attribute of Artemis, which answers questions sent to a queue. */
    Object manage(String resource, String attribute) throws Exception {
        Class<?> helper = Class.forName("org.apache.activemq.artemis.api.jms.management.JMSManagementHelper", true, getClass().getClassLoader());
        TemporaryQueue reply = session.createTemporaryQueue();
        try (MessageProducer p = session.createProducer(session.createQueue("activemq.management")); MessageConsumer c = session.createConsumer(reply)) {
            Message m = session.createMessage();
            helper.getMethod("putAttribute", Message.class, String.class, String.class).invoke(null, m, resource, attribute);
            m.setJMSReplyTo(reply);
            p.send(m);
            Message a = c.receive(5000);
            if (a == null) throw new Bridge.Problem("El broker no responde a las preguntas de administración");
            Object result = helper.getMethod("getResult", Message.class).invoke(null, a);
            if (Boolean.FALSE.equals(helper.getMethod("hasOperationSucceeded", Message.class).invoke(null, a))) throw new Bridge.Problem("El usuario no tiene permiso para ver las colas: " + result);
            return result;
        } finally {
            reply.delete();
        }
    }

    // ---------- Messages ----------

    /** Looks at a queue without taking anything from it. */
    Object browse(Map<String, Object> r) throws Exception {
        int max = Bridge.number(r, "max", 200);
        String selector = Bridge.text(r, "selector").strip();
        List<Object> rows = new ArrayList<>();
        boolean more = false;
        try (QueueBrowser b = session.createBrowser((Queue) destination(r), selector.isEmpty() ? null : selector)) {
            Enumeration<?> e = b.getEnumeration();
            while (e.hasMoreElements()) {
                if (rows.size() == max) { more = true; break; }
                Object m = e.nextElement();
                if (m != null) rows.add(row((Message) m));
            }
        }
        return Bridge.of("rows", rows, "more", more);
    }

    static Map<String, Object> row(Message m) throws JMSException {
        Map<String, Object> properties = new LinkedHashMap<>();
        for (Enumeration<?> e = m.getPropertyNames(); e.hasMoreElements(); ) { String n = (String) e.nextElement(); properties.put(n, Objects.toString(m.getObjectProperty(n), null)); }
        String kind = m instanceof TextMessage ? "texto" : m instanceof BytesMessage ? "bytes" : m instanceof MapMessage ? "mapa" : m instanceof ObjectMessage ? "objeto" : m instanceof StreamMessage ? "secuencia" : "vacío";
        return Bridge.of("id", m.getJMSMessageID(), "time", m.getJMSTimestamp(), "kind", kind, "body", body(m), "type", m.getJMSType(), "correlation", m.getJMSCorrelationID(), "priority", m.getJMSPriority(),
            "persistent", m.getJMSDeliveryMode() == DeliveryMode.PERSISTENT, "expiration", m.getJMSExpiration(), "redelivered", m.getJMSRedelivered(), "replyTo", Objects.toString(m.getJMSReplyTo(), null), "properties", properties);
    }
    static String body(Message m) throws JMSException {
        if (m instanceof TextMessage t) { String s = t.getText(); return s != null && s.length() > BODY ? s.substring(0, BODY) + "…" : s; }
        if (m instanceof BytesMessage b) {
            b.reset();
            byte[] data = new byte[(int) Math.min(b.getBodyLength(), BODY / 2)];
            b.readBytes(data);
            String s = new String(data, StandardCharsets.UTF_8);
            return s.chars().noneMatch(c -> c == 0xfffd || c < 32 && c != '\n' && c != '\r' && c != '\t') ? s : "0x" + HexFormat.of().formatHex(data);
        }
        if (m instanceof MapMessage p) {
            Map<String, Object> o = new LinkedHashMap<>();
            for (Enumeration<?> e = p.getMapNames(); e.hasMoreElements(); ) { String n = (String) e.nextElement(); o.put(n, Objects.toString(p.getObject(n), null)); }
            return Bridge.Json.write(o);
        }
        // Rebuilding an object would run code chosen by whoever sent it.
        return m instanceof ObjectMessage ? "(objeto de Java)" : null;
    }

    Object send(Map<String, Object> r) throws Exception {
        TextMessage m = session.createTextMessage(Bridge.text(r, "text"));
        if (!Bridge.text(r, "type").isEmpty()) m.setJMSType(Bridge.text(r, "type"));
        if (!Bridge.text(r, "correlation").isEmpty()) m.setJMSCorrelationID(Bridge.text(r, "correlation"));
        if (!Bridge.text(r, "replyTo").isEmpty()) m.setJMSReplyTo(queue(Bridge.text(r, "replyTo")));
        if (r.get("properties") instanceof List<?> l) for (Object p : l) m.setStringProperty((String) ((List<?>) p).get(0), (String) ((List<?>) p).get(1));
        // A broker short of space makes who sends wait, without a word.
        Session own = connection.createSession(false, Session.AUTO_ACKNOWLEDGE);
        Destination to = destination(r);
        FutureTask<Void> task = new FutureTask<>(() -> {
            try (MessageProducer p = own.createProducer(to)) {
                p.send(m, Boolean.FALSE.equals(r.get("persistent")) ? DeliveryMode.NON_PERSISTENT : DeliveryMode.PERSISTENT, Bridge.number(r, "priority", 4), Bridge.number(r, "ttl", 0) * 1000L);
            } finally {
                own.close();
            }
            return null;
        });
        Thread t = new Thread(task);
        t.setDaemon(true);
        t.setContextClassLoader(getClass().getClassLoader());
        t.start();
        try {
            task.get(15, TimeUnit.SECONDS);
        } catch (TimeoutException e) {
            t.interrupt();
            throw new Bridge.Problem("El broker no acepta el mensaje. Puede que la cola esté llena o que no le quede disco");
        }
        return Bridge.of("id", m.getJMSMessageID());
    }

    /** Takes one message out of a queue, by its identifier, and puts it in another if there is one. Both or neither. */
    Object take(Map<String, Object> r, Destination to) throws Exception {
        if (provider.equals("rabbitmq")) throw new Bridge.Problem("RabbitMQ no permite sacar de una cola un mensaje concreto");
        String id = Bridge.text(r, "message").replace("'", "''");
        try (Session s = connection.createSession(true, Session.SESSION_TRANSACTED); MessageConsumer c = s.createConsumer(destination(r), "JMSMessageID = '" + id + "'")) {
            Message m = c.receive(5000);
            if (m == null) { s.rollback(); throw new Bridge.Problem("Ese mensaje ya no está en la cola, o lo tiene un consumidor"); }
            if (to != null) try (MessageProducer p = s.createProducer(to)) { p.send(m, m.getJMSDeliveryMode(), m.getJMSPriority(), m.getJMSExpiration() == 0 ? 0 : Math.max(1, m.getJMSExpiration() - System.currentTimeMillis())); }
            s.commit();
        }
        return null;
    }

    Object purge(Map<String, Object> r) throws Exception {
        long n = 0, until = System.nanoTime() + 60_000_000_000L;
        try (Session s = connection.createSession(false, Session.AUTO_ACKNOWLEDGE); MessageConsumer c = s.createConsumer(destination(r))) {
            while (System.nanoTime() < until && c.receive(n == 0 ? 2000 : 500) != null) n++;
        }
        return n;
    }

    /** What arrived at a topic since the last time. The first call subscribes. */
    Object listen(Map<String, Object> r) throws Exception {
        String name = Bridge.text(r, "name");
        Listener l = listening.get(name);
        if (l == null) {
            Listener fresh = l = new Listener(connection.createSession(false, Session.AUTO_ACKNOWLEDGE));
            fresh.session.createConsumer(fresh.session.createTopic(name)).setMessageListener(m -> {
                try { if (fresh.rows.size() < 1000) fresh.rows.add(row(m)); } catch (JMSException e) { /* one less to show */ }
            });
            listening.put(name, l);
        }
        l.asked = System.nanoTime();
        List<Object> rows = new ArrayList<>();
        for (Object o; (o = l.rows.poll()) != null; ) rows.add(o);
        return Bridge.of("rows", rows);
    }
}
