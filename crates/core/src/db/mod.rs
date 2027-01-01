//! Databases and messaging. The drivers are Java's, because there is one for almost everything: they
//! are downloaded when first needed and run in a small Java program (`Bridge.java`), which starts
//! with the first connection. It speaks JDBC; for the rest there is a class for each kind of server,
//! compiled with its client library when it is first used.

use crate::{invalid, tools, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{ChildStdin, Stdio},
    sync::{atomic::{AtomicBool, AtomicU64, Ordering}, mpsc, Arc, Mutex},
};

const BRIDGE: &str = include_str!("Bridge.java");

/// The class and code for a kind of server. JDBC is part of the bridge.
fn source(kind: &str) -> Option<(&'static str, &'static str)> {
    Some(match kind {
        "kafka" => ("KafkaSource", include_str!("KafkaSource.java")),
        "mongodb" => ("MongoSource", include_str!("MongoSource.java")),
        "redis" => ("RedisSource", include_str!("RedisSource.java")),
        "elastic" => ("ElasticSource", include_str!("ElasticSource.java")),
        "jms" => ("JmsSource", include_str!("JmsSource.java")),
        _ => return None,
    })
}
const CENTRAL: &str = "https://repo1.maven.org/maven2";

#[derive(Debug, Serialize)]
pub struct Driver {
    pub id: &'static str,
    /// What it is: "jdbc", "kafka", "mongodb", "redis", "elastic" or "jms".
    pub kind: &'static str,
    pub name: &'static str,
    /// `{host}`, `{port}`, `{database}` and `{file}` are what the user fills in.
    pub url: &'static str,
    pub port: u16,
    pub user: &'static str,
    pub download_mb: u32,
    pub installed: bool,
    #[serde(skip)]
    class: &'static str,
    #[serde(skip)]
    artifacts: &'static [&'static str],
}

macro_rules! drivers {
    ($($kind:literal: $id:literal, $name:literal, $url:literal, $port:literal, $user:literal, $mb:literal, $class:literal, $artifacts:expr;)*) => {
        &[$(Driver { id: $id, kind: $kind, name: $name, url: $url, port: $port, user: $user, download_mb: $mb, installed: false, class: $class, artifacts: &$artifacts }),*]
    };
}

const DRIVERS: &[Driver] = drivers! {
    "jdbc": "postgresql", "PostgreSQL", "jdbc:postgresql://{host}:{port}/{database}", 5432, "postgres", 2, "org.postgresql.Driver", ["org.postgresql:postgresql:42.7.15"];
    "jdbc": "mysql", "MySQL", "jdbc:mysql://{host}:{port}/{database}", 3306, "root", 3, "com.mysql.cj.jdbc.Driver", ["com.mysql:mysql-connector-j:26.10.0"];
    "jdbc": "mariadb", "MariaDB", "jdbc:mariadb://{host}:{port}/{database}", 3306, "root", 1, "org.mariadb.jdbc.Driver", ["org.mariadb.jdbc:mariadb-java-client:3.5.11"];
    "jdbc": "sqlite", "SQLite", "jdbc:sqlite:{file}", 0, "", 13, "org.sqlite.JDBC", ["org.xerial:sqlite-jdbc:3.55.0.0", "org.slf4j:slf4j-api:2.0.20"];
    "jdbc": "mssql", "SQL Server", "jdbc:sqlserver://{host}:{port};databaseName={database}", 1433, "sa", 2, "com.microsoft.sqlserver.jdbc.SQLServerDriver", ["com.microsoft.sqlserver:mssql-jdbc:13.6.3.jre11"];
    "jdbc": "oracle", "Oracle", "jdbc:oracle:thin:@//{host}:{port}/{database}", 1521, "system", 9, "oracle.jdbc.OracleDriver", ["com.oracle.database.jdbc:ojdbc11:23.26.4.0.0"];
    "jdbc": "duckdb", "DuckDB", "jdbc:duckdb:{file}", 0, "", 82, "org.duckdb.DuckDBDriver", ["org.duckdb:duckdb_jdbc:2.0.1.0"];
    "jdbc": "h2", "H2", "jdbc:h2:{file}", 0, "sa", 3, "org.h2.Driver", ["com.h2database:h2:2.6.260"];
    "jdbc": "clickhouse", "ClickHouse", "jdbc:clickhouse://{host}:{port}/{database}", 8123, "default", 14, "com.clickhouse.jdbc.Driver", ["com.clickhouse:clickhouse-jdbc:0.11.3:all"];
    "jdbc": "db2", "IBM Db2", "jdbc:db2://{host}:{port}/{database}", 50000, "db2inst1", 7, "com.ibm.db2.jcc.DB2Driver", ["com.ibm.db2:jcc:12.1.5.0"];
    "jdbc": "firebird", "Firebird", "jdbc:firebird://{host}:{port}/{database}", 3050, "SYSDBA", 2, "org.firebirdsql.jdbc.FBDriver", ["org.firebirdsql.jdbc:jaybird:6.0.7"];
    "jdbc": "snowflake", "Snowflake", "jdbc:snowflake://{host}/?db={database}", 0, "", 100, "net.snowflake.client.jdbc.SnowflakeDriver", ["net.snowflake:snowflake-jdbc:4.4.2"];
    "jdbc": "trino", "Trino", "jdbc:trino://{host}:{port}/{database}", 8080, "", 11, "io.trino.jdbc.TrinoDriver", ["io.trino:trino-jdbc:484"];
    "kafka": "kafka", "Apache Kafka", "{host}:{port}", 9092, "", 24, "", ["org.apache.kafka:kafka-clients:4.4.0", "com.github.luben:zstd-jni:1.5.7-17", "at.yawk.lz4:lz4-java:1.11.2", "org.xerial.snappy:snappy-java:1.1.10.7", "org.slf4j:slf4j-api:2.0.20", "org.apache.avro:avro:1.12.2", "com.fasterxml.jackson.core:jackson-core:2.23.1", "com.fasterxml.jackson.core:jackson-databind:2.23.1", "com.fasterxml.jackson.core:jackson-annotations:2.23"];
    "mongodb": "mongodb", "MongoDB", "mongodb://{host}:{port}/{database}", 27017, "", 3, "", ["org.mongodb:mongodb-driver-sync:5.17.0", "org.mongodb:mongodb-driver-core:5.17.0", "org.mongodb:bson:5.17.0", "org.mongodb:bson-record-codec:5.17.0"];
    "redis": "redis", "Redis", "redis://{host}:{port}", 6379, "", 0, "", [];
    "elastic": "elasticsearch", "Elasticsearch / OpenSearch", "http://{host}:{port}", 9200, "", 0, "", [];
    "jms": "activemq", "JMS: ActiveMQ", "tcp://{host}:{port}", 61616, "admin", 2, "org.apache.activemq.ActiveMQConnectionFactory", ["org.apache.activemq:activemq-client:6.4.1", "org.slf4j:slf4j-api:2.0.20", "jakarta.jms:jakarta.jms-api:3.1.0", "org.fusesource.hawtbuf:hawtbuf:1.11"];
    "jms": "artemis", "JMS: ActiveMQ Artemis", "tcp://{host}:{port}", 61616, "artemis", 10, "org.apache.activemq.artemis.jms.client.ActiveMQConnectionFactory", ["org.apache.artemis:artemis-jakarta-client-all:2.58.0", "jakarta.jms:jakarta.jms-api:3.1.0", "org.slf4j:slf4j-api:2.0.20"];
    "jms": "ibmmq", "JMS: IBM MQ", "ibmmq://{host}:{port}/{database}?channel=DEV.APP.SVRCONN", 1414, "app", 21, "com.ibm.mq.jakarta.jms.MQConnectionFactory", ["com.ibm.mq:com.ibm.mq.jakarta.client:10.0.1.0", "jakarta.jms:jakarta.jms-api:3.1.0", "org.bouncycastle:bcprov-jdk18on:1.85.2", "org.bouncycastle:bcpkix-jdk18on:1.85", "org.bouncycastle:bcutil-jdk18on:1.85", "org.json:json:20260814"];
    "jms": "rabbitmq", "JMS: RabbitMQ", "amqp://{host}:{port}/{database}", 5672, "guest", 2, "com.rabbitmq.jms.admin.RMQConnectionFactory", ["com.rabbitmq.jms:rabbitmq-jms:3.10.0", "com.rabbitmq:amqp-client:5.39.0", "jakarta.jms:jakarta.jms-api:3.1.0", "org.slf4j:slf4j-api:2.0.20"];
};

/// Any other database, or JMS broker: the user says where its driver is.
const CUSTOM: &str = "custom";
const CUSTOM_JMS: &str = "jms-custom";
const JMS_APIS: [&str; 2] = ["jakarta.jms:jakarta.jms-api:3.1.0", "javax.jms:javax.jms-api:2.0.1"];

fn kind(driver: &str) -> &'static str {
    match DRIVERS.iter().find(|d| d.id == driver) {
        Some(d) => d.kind,
        None if driver == CUSTOM_JMS => "jms",
        None => "jdbc",
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Connection {
    /// Empty for one that has not been saved yet.
    pub id: String,
    pub name: String,
    pub driver: String,
    pub url: String,
    pub user: String,
    /// Kept only if the user asks; never sent to the interface.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// For custom drivers: Maven coordinates or absolute paths of .jar files, separated by commas or new lines.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub artifacts: String,
    /// What only some kinds have, such as Kafka's schema registry.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub options: BTreeMap<String, String>,
}

fn drivers_dir() -> PathBuf {
    tools::data_dir().join("drivers")
}

/// The files of a driver, downloaded or not.
fn jars(driver: &str, custom: &str) -> Result<Vec<Jar>> {
    let list: Vec<&str> = match DRIVERS.iter().find(|d| d.id == driver) {
        Some(d) => d.artifacts.to_vec(),
        None if driver == CUSTOM || driver == CUSTOM_JMS => custom.split([',', '\n']).map(str::trim).filter(|a| !a.is_empty()).collect(),
        None => return invalid(format!("Conector desconocido: {driver}")),
    };
    if list.is_empty() && DRIVERS.iter().all(|d| d.id != driver) {
        return invalid("Falta indicar el conector: coordenadas de Maven o la ruta de un .jar");
    }
    // Both versions of the interface, so that the connector finds the one it was made for.
    let api: &[&str] = if driver == CUSTOM_JMS { &JMS_APIS } else { &[] };
    list.iter().chain(api).map(|j| Jar::parse(j)).collect()
}

#[derive(Debug, PartialEq)]
struct Jar {
    path: PathBuf,
    /// None for a file of the user's.
    url: Option<String>,
}

impl Jar {
    /// `group:artifact:version`, with an optional classifier, or an absolute path.
    fn parse(text: &str) -> Result<Self> {
        if Path::new(text).is_absolute() {
            return Ok(Self { path: text.into(), url: None });
        }
        let parts: Vec<&str> = text.split(':').collect();
        // These end up in a path and in a URL.
        let clean = |p: &&str| !p.is_empty() && !p.starts_with('.') && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-+".contains(c));
        let (3 | 4, true) = (parts.len(), parts.iter().all(clean)) else {
            return invalid(format!("«{text}» no es una ruta absoluta ni unas coordenadas de Maven como org.postgresql:postgresql:42.7.15"));
        };
        let classifier = parts.get(3).map(|c| format!("-{c}")).unwrap_or_default();
        let file = format!("{}-{}{classifier}.jar", parts[1], parts[2]);
        let url = format!("{CENTRAL}/{}/{}/{}/{file}", parts[0].replace('.', "/"), parts[1], parts[2]);
        Ok(Self { path: drivers_dir().join(parts[0]).join(file), url: Some(url) })
    }
}

pub fn drivers() -> Vec<Driver> {
    DRIVERS
        .iter()
        .map(|d| Driver { installed: jars(d.id, "").is_ok_and(|j| j.iter().all(|j| j.path.is_file())), ..*d })
        .collect()
}

/// Whether everything needed to connect is here: Java and the driver.
pub fn ready(c: &Connection) -> Result<bool> {
    let jars = jars(&c.driver, &c.artifacts)?;
    if let Some(j) = jars.iter().find(|j| j.url.is_none() && !j.path.is_file()) {
        return Err(Error::NotFound(j.path.display().to_string()));
    }
    Ok(jars.iter().all(|j| j.path.is_file()) && tools::jdk(17).is_some())
}

/// Downloads a driver, and Java if there is none, printing progress.
pub fn install(driver: &str, custom: &str) -> Result<()> {
    let jars = jars(driver, custom)?;
    if tools::jdk(17).is_none() {
        println!("Los conectores necesitan Java.");
        tools::install("jdk")?;
    }
    println!("Descargando el conector…");
    for j in jars {
        let Some(url) = j.url.filter(|_| !j.path.is_file()) else { continue };
        fs::create_dir_all(j.path.parent().unwrap())?;
        // Under another name until it is whole.
        let part = j.path.with_extension(format!("{}.part", std::process::id()));
        let done = tools::curl(&url, &part).and_then(|_| Ok(fs::rename(&part, &j.path)?));
        if done.is_err() {
            let _ = fs::remove_file(&part);
        }
        done?;
    }
    println!("Listo.");
    Ok(())
}

struct Bridge {
    input: Mutex<ChildStdin>,
    waiting: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    dead: AtomicBool,
}

impl Bridge {
    fn start() -> Result<Arc<Self>> {
        let Some(home) = tools::jdk(17) else { return invalid("Falta Java para usar el conector") };
        let mut child = crate::command(home.join("bin").join("java"))
            .args(["-Xmx512m", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1", "-Djava.awt.headless=true", "--enable-native-access=ALL-UNNAMED", "-cp"])
            .arg(compile(&home, "Bridge", BRIDGE, &[])?)
            .arg("Bridge")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let output = BufReader::new(child.stdout.take().unwrap());
        let bridge = Arc::new(Self { input: Mutex::new(child.stdin.take().unwrap()), waiting: Mutex::default(), dead: AtomicBool::new(false) });
        let b = bridge.clone();
        std::thread::spawn(move || {
            for line in output.lines().map_while(|l| l.ok()) {
                let Ok(mut answer) = serde_json::from_str::<Value>(&line) else { continue };
                let waiting = answer["id"].as_u64().and_then(|id| b.waiting.lock().unwrap().remove(&id));
                if let Some(w) = waiting {
                    let _ = w.send(answer.take());
                }
            }
            // Dropping the senders wakes up everyone who is still waiting.
            let mut waiting = b.waiting.lock().unwrap();
            b.dead.store(true, Ordering::Relaxed);
            waiting.clear();
            drop(waiting);
            let _ = child.wait();
        });
        Ok(bridge)
    }

    fn ask(&self, id: u64, mut request: Value) -> Result<Value> {
        request["id"] = id.into();
        let (send, receive) = mpsc::channel();
        {
            let mut waiting = self.waiting.lock().unwrap();
            if self.dead.load(Ordering::Relaxed) {
                return invalid("closed");
            }
            waiting.insert(id, send);
        }
        // Newlines inside strings are escaped, so the request is a single line.
        writeln!(self.input.lock().unwrap(), "{request}")?;
        let Ok(mut answer) = receive.recv() else { return invalid("El conector se ha cerrado de forma inesperada") };
        match answer["error"].as_str() {
            Some(e) => invalid(e),
            None => Ok(answer["ok"].take()),
        }
    }
}

/// Compiles a class once per version, with the Java that will run it, and returns its folder.
fn compile(home: &Path, name: &str, code: &str, libraries: &[PathBuf]) -> Result<PathBuf> {
    let list: Vec<String> = libraries.iter().map(|l| l.to_string_lossy().into_owned()).collect();
    let version = crate::project::key(Path::new(&format!("{code}\n{}", list.join("\n"))));
    let dir = drivers_dir().join(format!("{name}-{version}"));
    if dir.join(format!("{name}.class")).is_file() {
        return Ok(dir);
    }
    let tmp = drivers_dir().join(format!(".{name}-{}", std::process::id()));
    fs::create_dir_all(&tmp)?;
    fs::write(tmp.join(format!("{name}.java")), code)?;
    let path = std::env::join_paths(libraries).map_err(|_| Error::Invalid("La ruta de un conector tiene un carácter que Java no admite".into()))?;
    let out = crate::command(home.join("bin").join("javac"))
        .args(["--release", "17", "-encoding", "UTF-8", "-proc:none", "-nowarn", "-cp"])
        .arg(if path.is_empty() { ".".into() } else { path })
        .arg(format!("{name}.java"))
        .current_dir(&tmp)
        .output()?;
    if !out.status.success() {
        let _ = fs::remove_dir_all(&tmp);
        return invalid(format!("No se pudo preparar el conector: {}", String::from_utf8_lossy(&out.stderr)));
    }
    // Another copy of the IDE may have done it meanwhile.
    if fs::rename(&tmp, &dir).is_err() {
        let _ = fs::remove_dir_all(&tmp);
    }
    Ok(dir)
}

pub struct Databases {
    file: PathBuf,
    consoles: PathBuf,
    lock: Mutex<()>,
    bridge: Mutex<Option<Arc<Bridge>>>,
    next: AtomicU64,
}

impl Databases {
    /// Connections and the text of their consoles live in the user's configuration folder.
    pub fn new(config: &Path) -> Self {
        Self { file: config.join("databases.json"), consoles: config.join("consoles"), lock: Mutex::default(), bridge: Mutex::default(), next: AtomicU64::new(1) }
    }

    fn all(&self) -> Result<Vec<Connection>> {
        match fs::read(&self.file) {
            // A damaged file is reported, not replaced by an empty one on the next save.
            Ok(b) => serde_json::from_slice(&b).or_else(|e| invalid(format!("{} está dañado: {e}", self.file.display()))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(e.into()),
        }
    }

    fn store(&self, list: &[Connection]) -> Result<()> {
        let json = serde_json::to_vec_pretty(list).map_err(std::io::Error::from)?;
        private(&self.file, &json)
    }

    pub fn list(&self) -> Result<Vec<Value>> {
        Ok(self.all()?.into_iter().map(public).collect())
    }

    fn get(&self, id: &str) -> Result<Connection> {
        self.all()?.into_iter().find(|c| c.id == id).ok_or_else(|| Error::NotFound("la conexión".into()))
    }

    /// Without a password it keeps the stored one, unless told to forget it.
    pub fn save(&self, mut c: Connection, forget: bool) -> Result<Value> {
        self.close_apart(&c.id);
        jars(&c.driver, &c.artifacts)?;
        if c.name.trim().is_empty() || c.url.trim().is_empty() {
            return invalid("Faltan el nombre o la URL");
        }
        if kind(&c.driver) == "jdbc" && !c.url.starts_with("jdbc:") {
            return invalid("La URL tiene que empezar por jdbc:");
        }
        let _guard = self.lock.lock().unwrap();
        let mut list = self.all()?;
        if c.id.is_empty() {
            let mut raw = [0u8; 8];
            getrandom::fill(&mut raw).map_err(|e| Error::Invalid(format!("Sin fuente de aleatoriedad: {e}")))?;
            c.id = raw.iter().map(|b| format!("{b:02x}")).collect();
        }
        match list.iter_mut().find(|x| x.id == c.id) {
            Some(old) => {
                for (k, v) in &mut c.options {
                    if v == HIDDEN {
                        *v = old.options.remove(k).unwrap_or_default();
                    }
                }
                if forget {
                    c.password = None;
                } else if c.password.is_none() {
                    c.password = old.password.take();
                }
                *old = c.clone();
            }
            None => list.push(c.clone()),
        }
        self.store(&list)?;
        Ok(public(c))
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        self.close_apart(id);
        let _ = self.disconnect(id);
        let _guard = self.lock.lock().unwrap();
        let mut list = self.all()?;
        list.retain(|c| c.id != id);
        self.store(&list)?;
        let _ = fs::remove_file(self.console_file(id)?);
        Ok(())
    }

    fn console_file(&self, id: &str) -> Result<PathBuf> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_hexdigit()) {
            return invalid("Conexión desconocida");
        }
        Ok(self.consoles.join(format!("{id}.sql")))
    }

    pub fn console(&self, id: &str) -> Result<String> {
        Ok(fs::read_to_string(self.console_file(id)?).unwrap_or_default())
    }

    pub fn save_console(&self, id: &str, text: &str) -> Result<()> {
        let file = self.console_file(id)?;
        fs::create_dir_all(&self.consoles)?;
        private(&file, text.as_bytes())
    }

    /// Fails with "password" when the user has to be asked for it.
    pub fn connect(&self, id: &str, password: Option<String>) -> Result<Value> {
        let c = self.get(id)?;
        let Some(password) = password.or_else(|| c.password.clone()).or_else(|| (c.user.is_empty() && !c.options.contains_key("ask")).then(String::new)) else {
            return invalid("password");
        };
        self.open(id, &c, &password)
    }

    /// Tries a connection that may not have been saved yet.
    pub fn test(&self, c: Connection) -> Result<Value> {
        let password = match (&c.password, c.id.as_str()) {
            (Some(p), _) => p.clone(),
            (None, "") => String::new(),
            (None, id) => self.get(id)?.password.unwrap_or_default(),
        };
        let name = format!("test-{}", self.next.fetch_add(1, Ordering::Relaxed));
        let found = self.open(&name, &c, &password)?;
        self.disconnect(&name)?;
        Ok(found)
    }

    fn open(&self, name: &str, c: &Connection, password: &str) -> Result<Value> {
        if !ready(c)? {
            return invalid("driver");
        }
        let mut jars: Vec<PathBuf> = jars(&c.driver, &c.artifacts)?.into_iter().map(|j| j.path).collect();
        let mut options = c.options.clone();
        if options.values().any(|v| v == HIDDEN) {
            let stored = self.get(&c.id)?.options;
            for (k, v) in options.iter_mut().filter(|(_, v)| *v == HIDDEN) {
                *v = stored.get(k).cloned().unwrap_or_default();
            }
        }
        options.insert("provider".into(), c.driver.clone());
        let class = match DRIVERS.iter().find(|d| d.id == c.driver) {
            Some(d) => d.class.to_owned(),
            None => options.get("factory").cloned().unwrap_or_default(),
        };
        let source = source(kind(&c.driver));
        if let Some((name, code)) = source {
            let Some(home) = tools::jdk(17) else { return invalid("Falta Java para usar el conector") };
            let code = if options.get("api").is_some_and(|a| a == "javax") { code.replace("jakarta.jms", "javax.jms") } else { code.to_owned() };
            let libraries = [vec![compile(&home, "Bridge", BRIDGE, &[])?], jars.clone()].concat();
            let _guard = self.lock.lock().unwrap(); // two connections may want the same class
            jars.insert(0, compile(&home, name, &code, &libraries)?);
        }
        let request = json!({
            "op": "open", "connection": name, "source": source.map_or("", |s| s.0), "driver": class,
            "jars": jars, "url": c.url, "user": c.user, "password": password, "options": options,
        });
        let bridge = {
            let mut current = self.bridge.lock().unwrap();
            if current.as_ref().is_none_or(|b| b.dead.load(Ordering::Relaxed)) {
                *current = Some(Bridge::start()?);
            }
            current.clone().unwrap()
        };
        bridge.ask(self.next.fetch_add(1, Ordering::Relaxed), request)
    }

    /// The connection with this name or id, and its kind.
    pub fn find(&self, name: &str) -> Result<(Connection, &'static str)> {
        let all = self.all()?;
        let c = all.iter().find(|c| c.id == name).or_else(|| all.iter().find(|c| c.name == name)).or_else(|| all.iter().find(|c| c.name.eq_ignore_ascii_case(name)));
        let c = c.cloned().ok_or_else(|| Error::NotFound("la conexión".into()))?;
        let kind = kind(&c.driver);
        Ok((c, kind))
    }

    /// For the agents: through a connection of their own, so that they neither wait for what the
    /// user is doing nor touch a transaction left open. `looks` lets nothing be changed, where the
    /// database knows how to do that.
    pub fn ask_apart(&self, c: &Connection, request: Value, looks: bool) -> Result<Value> {
        let closed = |r: &Result<Value>| matches!(r, Err(e) if e.to_string() == "closed");
        let send = |name: &str, looks: bool| {
            let mut r = request.clone();
            r["connection"] = name.into();
            r["looks"] = looks.into();
            self.ask(r)
        };
        let own = apart(&c.id);
        let first = send(&own, looks);
        if !closed(&first) {
            return first;
        }
        let password = c.password.clone().or_else(|| (c.user.is_empty() && !c.options.contains_key("ask")).then(String::new));
        let opened = match password {
            Some(p) => self.open(&own, c, &p),
            None => invalid("password"),
        };
        match opened {
            Ok(_) => send(&own, looks),
            // That of the user, if it is open: some files take only one, and some passwords are not kept.
            Err(why) => {
                let theirs = send(&c.id, false);
                if closed(&theirs) { Err(why) } else { theirs }
            }
        }
    }
    pub fn close_apart(&self, id: &str) {
        let _ = self.ask(json!({ "op": "close", "connection": apart(id) }));
    }

    pub fn disconnect(&self, id: &str) -> Result<Value> {
        // Closing waits for the query in progress, so that one is stopped first.
        let _ = self.ask(json!({ "op": "cancel", "connection": id }));
        self.ask(json!({ "op": "close", "connection": id }))
    }

    /// Sends a request about an open connection. Fails with "closed" when it is not.
    pub fn ask(&self, request: Value) -> Result<Value> {
        let bridge = self.bridge.lock().unwrap().clone();
        let Some(bridge) = bridge else { return invalid("closed") };
        bridge.ask(self.next.fetch_add(1, Ordering::Relaxed), request)
    }
}

/// How the connection of the agents is called.
fn apart(id: &str) -> String {
    format!("apart-{id}")
}

/// Stands for a stored secret when talking to the interface, which never gets it back.
const HIDDEN: &str = "********";

fn public(mut c: Connection) -> Value {
    let has = c.password.is_some();
    for (_, v) in c.options.iter_mut().filter(|(k, v)| k.to_lowercase().contains("password") && !v.is_empty()) {
        *v = HIDDEN.into();
    }
    let mut v = json!(Connection { password: None, ..c });
    v["has_password"] = has.into();
    v
}

/// Writes a file only its owner can read, all or nothing.
fn private(path: &Path, bytes: &[u8]) -> Result<()> {
    let part = path.with_extension("part");
    let _ = fs::remove_file(&part);
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(&part)?.write_all(bytes)?;
    Ok(fs::rename(part, path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drivers_have_valid_artifacts() {
        for d in DRIVERS {
            assert!(source(d.kind).is_some() != (d.kind == "jdbc"), "{}", d.id);
            assert!(jars(d.id, "").unwrap().iter().all(|j| j.url.as_ref().unwrap().starts_with(CENTRAL)), "{}", d.id);
        }
    }

    #[test]
    fn custom_artifacts() {
        let own = if cfg!(windows) { r"C:\x\y.jar" } else { "/x/y.jar" };
        let j = jars(CUSTOM, &format!("com.a.b:c:1.0:all, {own}")).unwrap();
        assert_eq!(j[0].url.as_deref(), Some("https://repo1.maven.org/maven2/com/a/b/c/1.0/c-1.0-all.jar"));
        assert_eq!(j[1], Jar { path: own.into(), url: None });
        for bad in ["", "a:b", "../x:b:1", "a:b/../c:1", "x.jar"] {
            assert!(jars(CUSTOM, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn passwords_are_kept_private() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Databases::new(tmp.path());
        let new = Connection { name: "a".into(), driver: "sqlite".into(), url: "jdbc:sqlite:/x".into(), password: Some("secret".into()), ..Default::default() };
        let saved = db.save(new.clone(), false).unwrap();
        assert!(!saved.to_string().contains("secret") && !json!(db.list().unwrap()).to_string().contains("secret"));
        assert_eq!(saved["has_password"], true);
        let id = saved["id"].as_str().unwrap().to_owned();
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&db.file).unwrap().permissions()) & 0o777, 0o600);
        // Editing something else keeps it; asking to forget it does not.
        let edited = Connection { id: id.clone(), name: "b".into(), password: None, ..new };
        assert_eq!(db.save(edited.clone(), false).unwrap()["has_password"], true);
        assert_eq!(db.get(&id).unwrap().password.as_deref(), Some("secret"));
        assert_eq!(db.save(edited, true).unwrap()["has_password"], false);
        db.save_console(&id, "select 1").unwrap();
        // So are the passwords among the options.
        let options = |p: &str| BTreeMap::from([("registryPassword".to_owned(), p.to_owned()), ("registry".to_owned(), "http://x".to_owned())]);
        let kafka = Connection { name: "k".into(), driver: "kafka".into(), url: "h:9092".into(), options: options("secret"), ..Default::default() };
        let shown = db.save(kafka.clone(), false).unwrap();
        assert_eq!((&shown["options"]["registryPassword"], &shown["options"]["registry"]), (&json!(HIDDEN), &json!("http://x")));
        let other = shown["id"].as_str().unwrap().to_owned();
        db.save(Connection { id: other.clone(), options: options(HIDDEN), ..kafka }, false).unwrap();
        assert_eq!(db.get(&other).unwrap().options["registryPassword"], "secret");
        db.remove(&other).unwrap();
        assert_eq!(db.console(&id).unwrap(), "select 1");
        assert!(db.console("../token").is_err());
        db.remove(&id).unwrap();
        assert!(db.list().unwrap().is_empty() && db.console(&id).unwrap().is_empty());
    }
}
