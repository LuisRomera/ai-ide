import java.net.URI;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.*;

/** Elasticsearch or OpenSearch. The interface writes the requests; this sends them. */
public class ElasticSource implements Bridge.Source {
    static final int MAX = 30_000_000;
    final HttpClient http;
    final String base, auth;
    final Set<CompletableFuture<?>> running = ConcurrentHashMap.newKeySet();

    public ElasticSource(Map<String, Object> how) throws Exception {
        base = Bridge.text(how, "url").replaceFirst("/+$", "");
        HttpClient.Builder b = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).followRedirects(HttpClient.Redirect.NORMAL);
        if (Bridge.option(how, "insecure").equals("true")) {
            SSLContext c = SSLContext.getInstance("TLS");
            // The extended kind also leaves out the check of the server's name.
            c.init(null, new TrustManager[] { new X509ExtendedTrustManager() {
                public void checkClientTrusted(X509Certificate[] x, String a) { }
                public void checkServerTrusted(X509Certificate[] x, String a) { }
                public void checkClientTrusted(X509Certificate[] x, String a, java.net.Socket s) { }
                public void checkServerTrusted(X509Certificate[] x, String a, java.net.Socket s) { }
                public void checkClientTrusted(X509Certificate[] x, String a, SSLEngine s) { }
                public void checkServerTrusted(X509Certificate[] x, String a, SSLEngine s) { }
                public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            } }, null);
            b.sslContext(c);
        }
        http = b.build();
        String user = Bridge.text(how, "user"), password = Bridge.text(how, "password");
        auth = password.isEmpty() && user.isEmpty() ? null : user.isEmpty() ? "ApiKey " + password : "Basic " + Base64.getEncoder().encodeToString((user + ":" + password).getBytes(StandardCharsets.UTF_8));
        describe();
    }

    public boolean concurrent() { return true; }
    public void close() { cancel(); }
    public boolean cancel() {
        for (CompletableFuture<?> f : running) f.cancel(true);
        return true;
    }

    public Map<String, Object> describe() throws Exception {
        Map<String, Object> a = send("GET", "/", null);
        if (((Number) a.get("status")).intValue() == 401) throw new Bridge.Problem("Usuario, contraseña o clave de API incorrectos");
        if (((Number) a.get("status")).intValue() != 200) throw new Bridge.Problem("El servidor responde " + a.get("status") + ": " + Bridge.cut(Bridge.text(a, "text")));
        try {
            Map<String, Object> v = Bridge.object(Bridge.object(new Bridge.Json(Bridge.text(a, "text")).value()).get("version"));
            return Bridge.of("product", ("opensearch".equals(v.get("distribution")) ? "OpenSearch " : "Elasticsearch ") + v.get("number"));
        } catch (RuntimeException e) {
            throw new Bridge.Problem("En esa dirección no hay un Elasticsearch");
        }
    }

    public Object ask(String op, Map<String, Object> r) throws Exception {
        if (!op.equals("request")) throw new Bridge.Problem("Operación desconocida: " + op);
        return send(Bridge.text(r, "method"), Bridge.text(r, "path"), (String) r.get("body"));
    }

    Map<String, Object> send(String method, String path, String body) throws Exception {
        // Characters that people type in a console but a URI does not take.
        String clean = path.replace(" ", "%20").replace("\"", "%22").replace("<", "%3C").replace(">", "%3E").replace("{", "%7B").replace("}", "%7D").replace("|", "%7C").replace("[", "%5B").replace("]", "%5D");
        HttpRequest.Builder q = HttpRequest.newBuilder(URI.create(base + (clean.startsWith("/") ? "" : "/") + clean)).timeout(Duration.ofMinutes(5));
        if (auth != null) q.header("Authorization", auth);
        if (body != null && !body.isBlank()) q.header("Content-Type", path.contains("_bulk") || path.contains("_msearch") ? "application/x-ndjson" : "application/json");
        q.method(method, body == null || body.isBlank() ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
        CompletableFuture<HttpResponse<java.io.InputStream>> f = http.sendAsync(q.build(), HttpResponse.BodyHandlers.ofInputStream());
        running.add(f);
        try {
            HttpResponse<java.io.InputStream> a = f.get();
            try (java.io.InputStream in = a.body()) {
                byte[] b = in.readNBytes(MAX + 1);
                if (b.length > MAX) throw new Bridge.Problem("La respuesta es demasiado grande. Pide menos documentos");
                return Bridge.of("status", a.statusCode(), "text", new String(b, StandardCharsets.UTF_8), "json", a.headers().firstValue("content-type").orElse("").contains("json"));
            }
        } catch (CancellationException e) {
            throw new Bridge.Problem("Petición detenida");
        } catch (ExecutionException e) {
            if (e.getCause() instanceof CancellationException) throw new Bridge.Problem("Petición detenida");
            throw e;
        } finally {
            running.remove(f);
        }
    }
}
