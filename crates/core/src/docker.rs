//! Docker, through its own program, which already knows how to reach other machines by SSH or TLS.

use crate::{cli, config::Config, debug::split, invalid, k8s::Row, tools, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashSet}, fs, process::Command, time::Duration};

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    read_only: Vec<String>,
}
fn saved(config: &Config) -> Saved {
    fs::read(config.dir().join("docker.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Something wrong that has a remedy the interface can offer, as `code|message`.
fn problem(text: &str) -> Error {
    let t = text.to_lowercase();
    let has = |all: &[&str]| all.iter().any(|x| t.contains(x));
    let code = if has(&["permission denied (publickey", "permission denied, please try again", "host key verification failed", "too many authentication failures"]) {
        "ssh"
    } else if has(&["permission denied while trying to connect", "dial unix /var/run/docker.sock: connect: permission denied"]) {
        "permission"
    } else if has(&["is not a docker command", "unknown command: docker compose", "unknown shorthand flag: 'p'"]) {
        "compose"
    } else if has(&["cannot connect to the docker daemon", "failed to connect to the docker api", "error during connect", "connection refused", "no route to host", "i/o timeout", "no such host", "could not resolve", "connection timed out", "deadline exceeded"]) {
        "unreachable"
    } else if has(&["denied: requested access", "unauthorized", "no basic auth credentials", "authentication required"]) {
        "login"
    } else {
        "error"
    };
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("WARNING:")).collect();
    let from = lines.len().saturating_sub(8);
    Error::Invalid(format!("{code}|{}", if lines.is_empty() { text.trim().into() } else { lines[from..].join("\n") }))
}
/// Explains why something that was running ended.
pub fn why(stderr: &str) -> String {
    problem(stderr).to_string()
}

fn program() -> Result<std::path::PathBuf> {
    tools::which("docker").ok_or_else(|| Error::Invalid("missing-docker|Hace falta docker, que no está instalado en la máquina donde se ejecuta el IDE.".into()))
}

/// Names go in the command line, where one like `--x` would be something else.
fn thing(s: &str) -> Result<&str> {
    let ok = s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) && s.len() < 500 && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:/@".contains(c));
    if ok { Ok(s) } else { invalid(format!("error|Nombre no válido: {s}")) }
}
/// Something that goes after its flag, or a path.
fn value(s: &str) -> Result<&str> {
    let s = s.trim();
    if s.is_empty() || s.starts_with('-') { invalid(format!("error|Valor no válido: {s}")) } else { Ok(s) }
}

/// The arguments for a context of `docker context ls`.
fn argv(context: &str, args: &[&str]) -> Result<Vec<String>> {
    let mut out = vec![program()?.to_string_lossy().into_owned()];
    // The usual one may come from DOCKER_HOST, and then it cannot be named.
    if context != "default" {
        out.push(format!("--context={}", thing(context)?));
    }
    out.extend(args.iter().map(|a| a.to_string()));
    Ok(out)
}
pub fn is_read_only(config: &Config, context: &str) -> bool {
    saved(config).read_only.iter().any(|r| r == context)
}
pub fn command(context: &str, args: &[&str]) -> Result<Command> {
    let all = argv(context, args)?;
    let mut c = crate::command(&all[0]);
    c.args(&all[1..]);
    // Nobody could answer a question here.
    if std::env::var_os("DOCKER_SSH_COMMAND").is_none() {
        c.env("SSH_ASKPASS_REQUIRE", "never");
    }
    Ok(c)
}
fn run_for(context: &str, args: &[&str], limit: u64) -> Result<String> {
    cli::output(command(context, args)?, None, Duration::from_secs(limit), problem)
}
fn run(context: &str, args: &[&str]) -> Result<String> {
    run_for(context, args, 60)
}
/// `--format json` gives an object in each line.
fn objects(text: &str) -> Vec<Value> {
    text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Ask {
    Contexts,
    AddContext { name: String, host: String, #[serde(default)] certs: String },
    RemoveContext { context: String },
    ReadOnly { context: String, on: bool },
    Version { context: String },
    Metrics { context: String },
    Inspect { context: String, kind: String, id: String },
    /// The layers of an image.
    Layers { context: String, id: String },
    Processes { context: String, id: String },
    Disk { context: String },
    Change { context: String, action: Change, ids: Vec<String> },
    Rename { context: String, id: String, name: String },
    /// When it starts again by itself.
    Policy { context: String, id: String, policy: String },
    Remove { context: String, kind: String, ids: Vec<String>, #[serde(default)] force: bool, #[serde(default)] volumes: bool },
    Tag { context: String, id: String, name: String },
    CreateVolume { context: String, name: String },
    CreateNetwork { context: String, name: String, #[serde(default)] internal: bool },
    Prune { context: String, what: Vec<Prune> },
    /// What to run in a terminal.
    Terminal { context: String, #[serde(flatten)] what: Terminal },
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Change { Start, Stop, Restart, Pause, Unpause, Kill }

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Prune { Containers, Dangling, Images, Networks, Cache, Volumes }

#[derive(Debug, Deserialize)]
#[serde(tag = "what", rename_all = "snake_case")]
pub enum Terminal {
    Exec { id: String },
    Run(Box<New>),
    Pull { image: String },
    Push { image: String },
    Build { dir: String, file: String, tag: String },
    /// A project that exists, or the files of one that may not.
    Compose { #[serde(default)] project: String, files: Vec<String>, action: Compose },
    Login { #[serde(default)] registry: String },
    /// Something short, only to sign in to the other machine.
    SignIn,
    Shell,
}
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Compose { Up, Rebuild, Stop, Start, Restart, Pull, Down }

/// A container to be made.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct New {
    image: String,
    name: String,
    ports: Vec<String>,
    volumes: Vec<String>,
    env: BTreeMap<String, String>,
    network: String,
    restart: String,
    command: String,
    /// Removed when it ends.
    once: bool,
    /// With a terminal, instead of in the background.
    interactive: bool,
}

fn text(v: impl Into<String>) -> Result<Value> {
    Ok(Value::String(v.into()))
}

fn contexts(config: &Config) -> Result<Value> {
    if program().is_err() {
        return Ok(json!({ "docker": false, "contexts": [] }));
    }
    let read_only = saved(config).read_only;
    let all = objects(&run("default", &["context", "ls", "--format", "json"])?);
    Ok(json!({ "docker": true, "contexts": all.iter().map(|c| json!({
        "context": c["Name"], "host": c["DockerEndpoint"], "current": c["Current"] == true, "description": c["Description"],
        "read_only": read_only.iter().any(|r| c["Name"] == **r),
    })).collect::<Vec<_>>() }))
}

pub fn ask(config: &Config, q: Ask) -> Result<Value> {
    use Ask::*;
    let writable = |c: &str| if saved(config).read_only.iter().any(|r| r == c) { invalid(format!("error|{c} está en solo lectura. Se cambia con el botón derecho en el panel de Docker.")) } else { Ok(()) };
    match &q {
        Change { context, .. } | Rename { context, .. } | Policy { context, .. } | Remove { context, .. } | Tag { context, .. } | CreateVolume { context, .. } | CreateNetwork { context, .. } | Prune { context, .. } => writable(context)?,
        Terminal { context, what } if !matches!(what, self::Terminal::Shell | self::Terminal::SignIn | self::Terminal::Login { .. }) => writable(context)?,
        _ => {}
    }
    let many = |context: &str, first: &[&str], ids: &[String]| -> Result<Value> {
        if ids.is_empty() {
            return invalid("error|No hay nada elegido");
        }
        let mut args = first.to_vec();
        for i in ids {
            args.push(thing(i)?);
        }
        text(run(context, &args)?.trim())
    };
    match q {
        Contexts => contexts(config),
        AddContext { name, host, certs } => {
            let host = value(&host)?;
            if !["ssh://", "tcp://", "unix://", "npipe://"].iter().any(|p| host.starts_with(p)) {
                return invalid("error|La dirección empieza por ssh:// o tcp://");
            }
            let mut to = format!("host={host}");
            if !certs.trim().is_empty() {
                let dir = value(&certs)?.trim_end_matches('/');
                let dir = match dir.strip_prefix("~/") { Some(rest) => dirs::home_dir().unwrap_or_default().join(rest).to_string_lossy().into_owned(), None => dir.into() };
                if dir.contains(',') {
                    return invalid("error|La carpeta de los certificados no puede llevar comas");
                }
                to += &format!(",ca={dir}/ca.pem,cert={dir}/cert.pem,key={dir}/key.pem");
            }
            run("default", &["context", "create", thing(&name)?, "--docker", &to])?;
            contexts(config)
        }
        RemoveContext { context } => {
            run("default", &["context", "rm", "--force", thing(&context)?])?;
            contexts(config)
        }
        ReadOnly { context, on } => {
            let mut s = saved(config);
            s.read_only.retain(|c| *c != context);
            if on {
                s.read_only.push(context);
            }
            fs::write(config.dir().join("docker.json"), serde_json::to_vec_pretty(&s).map_err(std::io::Error::from)?)?;
            contexts(config)
        }
        Version { context } => text(run_for(&context, &["version", "--format", "{{.Server.Version}}"], 30)?.trim()),
        Metrics { context } => {
            let all = objects(&run(&context, &["stats", "--no-stream", "--no-trunc", "--format", "json"])?);
            Ok(json!(all.iter().map(|o| {
                let cpu = s(&o["CPUPerc"]).trim_end_matches('%').parse::<f64>().unwrap_or(0.0);
                (s(&o["ID"]).to_string(), [cpu, bytes(s(&o["MemUsage"]).split('/').next().unwrap_or_default())])
            }).collect::<BTreeMap<_, _>>()))
        }
        Inspect { context, kind, id } => {
            let kind = match kind.as_str() { "containers" => "container", "images" => "image", "volumes" => "volume", "networks" => "network", _ => return invalid("error|Tipo desconocido") };
            let v: Value = serde_json::from_str(&run(&context, &[kind, "inspect", thing(&id)?])?).map_err(std::io::Error::from)?;
            Ok(v[0].clone())
        }
        Layers { context, id } => Ok(json!(objects(&run(&context, &["history", "--no-trunc", "--format", "json", thing(&id)?])?))),
        Processes { context, id } => text(run(&context, &["top", thing(&id)?])?),
        Disk { context } => Ok(json!(objects(&run(&context, &["system", "df", "--format", "json"])?))),
        Change { context, action, ids } => {
            let action = match action { self::Change::Start => "start", self::Change::Stop => "stop", self::Change::Restart => "restart", self::Change::Pause => "pause", self::Change::Unpause => "unpause", self::Change::Kill => "kill" };
            many(&context, &["container", action], &ids)
        }
        Rename { context, id, name } => text(run(&context, &["rename", thing(&id)?, thing(name.trim())?])?),
        Policy { context, id, policy } => {
            if !["no", "always", "unless-stopped", "on-failure"].contains(&policy.as_str()) {
                return invalid("error|Valor no válido");
            }
            text(run(&context, &["update", "--restart", &policy, thing(&id)?])?)
        }
        Remove { context, kind, ids, force, volumes } => {
            let mut args = match kind.as_str() { "containers" => vec!["container", "rm"], "images" => vec!["image", "rm"], "volumes" => vec!["volume", "rm"], "networks" => vec!["network", "rm"], _ => return invalid("error|Tipo desconocido") };
            if force && kind != "networks" {
                args.push("--force");
            }
            if volumes && kind == "containers" {
                args.push("--volumes");
            }
            many(&context, &args, &ids)
        }
        Tag { context, id, name } => text(run(&context, &["tag", thing(&id)?, thing(name.trim())?])?),
        CreateVolume { context, name } => text(run(&context, &["volume", "create", thing(name.trim())?])?.trim()),
        CreateNetwork { context, name, internal } => {
            let mut args = vec!["network", "create"];
            if internal {
                args.push("--internal");
            }
            args.push(thing(name.trim())?);
            text(run(&context, &args)?.trim())
        }
        Prune { context, what } => {
            let mut out = Vec::new();
            for w in what {
                let args: &[&str] = match w {
                    self::Prune::Containers => &["container", "prune", "--force"],
                    self::Prune::Dangling => &["image", "prune", "--force"],
                    self::Prune::Images => &["image", "prune", "--all", "--force"],
                    self::Prune::Networks => &["network", "prune", "--force"],
                    self::Prune::Cache => &["builder", "prune", "--force"],
                    self::Prune::Volumes => &["volume", "prune", "--force"],
                };
                let said = run_for(&context, args, 900)?;
                out.extend(said.lines().filter(|l| l.starts_with("Total")).map(|l| format!("{}: {}", args[0], l.split_once(':').map_or("", |x| x.1).trim())));
            }
            text(out.join("\n"))
        }
        Terminal { context, what } => terminal(&context, what),
    }
}

fn terminal(context: &str, what: Terminal) -> Result<Value> {
    use Terminal::*;
    let plain = |args: &[&str]| -> Result<Value> { Ok(json!({ "argv": argv(context, args)? })) };
    match what {
        Exec { id } => plain(&["exec", "-it", thing(&id)?, "sh", "-c", "command -v bash >/dev/null 2>&1 && exec bash || exec sh"]),
        Run(new) => {
            let (args, env) = new.args()?;
            Ok(json!({ "argv": argv(context, &args.iter().map(String::as_str).collect::<Vec<_>>())?, "env": env }))
        }
        Pull { image } => plain(&["pull", thing(image.trim())?]),
        Push { image } => plain(&["push", thing(&image)?]),
        Build { dir, file, tag } => plain(&["build", "-t", thing(tag.trim())?, "-f", value(&file)?, value(&dir)?]),
        Compose { project, files, action } => {
            let mut args = vec!["compose"];
            if !project.is_empty() {
                args.extend(["-p", thing(&project)?]);
            }
            for f in &files {
                args.extend(["-f", value(f)?]);
            }
            args.extend_from_slice(match action {
                self::Compose::Up => &["up", "-d"],
                self::Compose::Rebuild => &["up", "-d", "--build"],
                self::Compose::Stop => &["stop"],
                self::Compose::Start => &["start"],
                self::Compose::Restart => &["restart"],
                self::Compose::Pull => &["pull"],
                self::Compose::Down => &["down"],
            });
            plain(&args)
        }
        Login { registry } => if registry.is_empty() { plain(&["login"]) } else { plain(&["login", thing(&registry)?]) },
        SignIn => plain(&["version"]),
        Shell => Ok(json!({ "env": if context == "default" { json!({}) } else { json!({ "DOCKER_CONTEXT": context }) } })),
    }
}

impl New {
    /// The values of the variables go in the environment: arguments are seen by everyone in the machine.
    fn args(&self) -> Result<(Vec<String>, BTreeMap<String, String>)> {
        let mut a: Vec<String> = vec!["run".into()];
        a.extend(if self.interactive { ["-it"] } else { ["-d"] }.map(String::from));
        if self.once {
            a.push("--rm".into());
        } else if !self.restart.is_empty() && self.restart != "no" {
            a.push(format!("--restart={}", thing(&self.restart)?));
        }
        for (flag, v) in [("--name", self.name.trim()), ("--network", self.network.trim())] {
            if !v.is_empty() {
                a.extend([flag.into(), thing(v)?.into()]);
            }
        }
        for (flag, all) in [("-p", &self.ports), ("-v", &self.volumes)] {
            for v in all.iter().filter(|v| !v.trim().is_empty()) {
                a.extend([flag.into(), value(v)?.into()]);
            }
        }
        let mut env = BTreeMap::new();
        for (k, v) in &self.env {
            let k = value(k)?;
            if k.contains(['=', '\0']) {
                return invalid(format!("error|Variable no válida: {k}"));
            }
            // These are of the program itself.
            let own = k.to_uppercase();
            if ["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TERM", "SSH_AUTH_SOCK"].contains(&own.as_str()) || own.starts_with("DOCKER_") || own.starts_with("LD_") || own.starts_with("DYLD_") || own.ends_with("_PROXY") {
                a.extend(["-e".into(), format!("{k}={v}")]);
            } else {
                a.extend(["-e".into(), k.into()]);
                env.insert(k.to_string(), v.clone());
            }
        }
        a.push(thing(self.image.trim())?.into());
        a.extend(split(&self.command));
        Ok((a, env))
    }
}

// ---------- Lists ----------

#[derive(Clone, Debug, Deserialize)]
pub struct Watch {
    pub context: String,
    pub kind: String,
    /// `volume=x`, `network=x`, `ancestor=x`, `label=x`, for the containers that use something.
    #[serde(default)]
    pub filter: String,
}

pub fn columns(kind: &str) -> Vec<(&'static str, bool)> {
    match kind {
        "containers" => vec![("Estado", false), ("Imagen", false), ("Puertos", false), ("Proyecto", false)],
        "compose" => vec![("Estado", false), ("Archivos", false)],
        "images" => vec![("Tamaño", true), ("Contenedores", true), ("ID", false)],
        "volumes" => vec![("En uso", false), ("Tipo", false), ("Carpeta", false)],
        _ => vec![("Tipo", false), ("Ámbito", false), ("Interna", false), ("Proyecto", false)],
    }
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
/// `900MB`, `1.28GB`, `583.9MiB`.
pub fn bytes(text: &str) -> f64 {
    let t = text.trim();
    let end = t.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(t.len());
    let by = match t[end..].trim() {
        "kB" | "KB" => 1e3, "MB" => 1e6, "GB" => 1e9, "TB" => 1e12,
        "KiB" => 1024f64, "MiB" => 1024f64.powi(2), "GiB" => 1024f64.powi(3), "TiB" => 1024f64.powi(4),
        _ => 1.0,
    };
    t[..end].parse::<f64>().unwrap_or(0.0) * by
}
/// `2026-12-27 19:17:31.69 +0100 CET` as the rest of the world writes it.
fn when(t: &str) -> String {
    let w: Vec<&str> = t.split_whitespace().collect();
    match w[..] {
        [date, time, zone, ..] if zone.len() == 5 => format!("{date}T{}{}:{}", time.split('.').next().unwrap_or(time), &zone[..3], &zone[3..]),
        _ => String::new(),
    }
}
/// The labels of `docker ps`, as `a=1,b=2`; a value may have commas inside.
fn label<'a>(all: &'a str, name: &str) -> &'a str {
    let from = if let Some(rest) = all.strip_prefix(&format!("{name}=")) { rest } else if let Some((_, rest)) = all.split_once(&format!(",{name}=")) { rest } else { return "" };
    // It ends where another label starts.
    let mut end = from.len();
    for (i, _) in from.match_indices(',') {
        let next = &from[i + 1..];
        if next.split_once('=').is_some_and(|(k, _)| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c)) && k.contains('.')) {
            end = i;
            break;
        }
    }
    &from[..end]
}
/// `0.0.0.0:80->8080/tcp, [::]:80->8080/tcp` said once.
fn ports(t: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for p in t.split(", ").filter(|p| !p.is_empty()) {
        let (from, to) = p.split_once("->").unwrap_or(("", p));
        let from = from.rsplit_once(':').map_or(from, |(host, port)| if ["0.0.0.0", "[::]", "::", ""].contains(&host) { port } else { from });
        let one = (from.to_string(), to.trim_end_matches("/tcp").to_string());
        if !out.contains(&one) {
            out.push(one);
        }
    }
    out
}

fn made(key: &str, name: &str, created: String, cells: Vec<String>, state: &'static str, more: Value) -> Row {
    Row { key: key.into(), name: name.into(), uid: key.into(), created, cells, state, more, ..Row::default() }
}

pub fn list(w: &Watch) -> Result<Vec<Row>> {
    let c = &w.context;
    Ok(match w.kind.as_str() {
        "containers" => {
            let mut args = vec!["ps", "--all", "--no-trunc", "--format", "json"];
            if !w.filter.is_empty() {
                args.extend(["--filter", value(&w.filter)?]);
            }
            objects(&run(c, &args)?).iter().map(container).collect()
        }
        "compose" => {
            let v: Value = serde_json::from_str(&run(c, &["compose", "ls", "--all", "--format", "json"])?).unwrap_or_default();
            v.as_array().into_iter().flatten().map(|o| {
                let status = s(&o["Status"]);
                let files: Vec<&str> = s(&o["ConfigFiles"]).split(',').filter(|f| !f.is_empty() && *f != "N/A").collect();
                let state = if !status.contains("running") { "off" } else if status.contains(',') { "warn" } else { "ok" };
                made(s(&o["Name"]), s(&o["Name"]), String::new(), vec![compose_status(status), files.join(", ")], state, json!({ "files": files, "running": status.contains("running") }))
            }).collect()
        }
        "images" => objects(&run(c, &["images", "--no-trunc", "--format", "json"])?).iter().map(|o| {
            let (repo, tag, id) = (s(&o["Repository"]), s(&o["Tag"]), s(&o["ID"]));
            let name = if repo == "<none>" { "<sin nombre>".to_string() } else if tag == "<none>" { repo.to_string() } else { format!("{repo}:{tag}") };
            let used = if s(&o["Containers"]) == "N/A" { "" } else { s(&o["Containers"]) };
            // One without a name can only be called by its number.
            let call = if name.starts_with('<') || tag == "<none>" { id } else { &name };
            made(&format!("{id} {name}"), &name, when(s(&o["CreatedAt"])), vec![s(&o["Size"]).into(), used.into(), id.trim_start_matches("sha256:").chars().take(12).collect()], if repo == "<none>" { "off" } else { "" }, json!({ "id": call, "size": bytes(s(&o["Size"])) }))
        }).collect(),
        "volumes" => {
            let free: HashSet<String> = run(c, &["volume", "ls", "--quiet", "--filter", "dangling=true"])?.lines().map(String::from).collect();
            objects(&run(c, &["volume", "ls", "--format", "json"])?).iter().map(|o| {
                let used = !free.contains(s(&o["Name"]));
                made(s(&o["Name"]), s(&o["Name"]), String::new(), vec![if used { "Sí" } else { "No" }.into(), s(&o["Driver"]).into(), s(&o["Mountpoint"]).into()], if used { "ok" } else { "off" }, json!({}))
            }).collect()
        }
        "networks" => objects(&run(c, &["network", "ls", "--no-trunc", "--format", "json"])?).iter().map(|o| {
            let project = label(s(&o["Labels"]), "com.docker.compose.project");
            let own = ["bridge", "host", "none"].contains(&s(&o["Name"]));
            made(s(&o["ID"]), s(&o["Name"]), when(s(&o["CreatedAt"])), vec![s(&o["Driver"]).into(), s(&o["Scope"]).into(), if s(&o["Internal"]) == "true" { "Sí" } else { "" }.into(), project.into()], "", json!({ "fixed": own }))
        }).collect(),
        _ => return invalid("error|Tipo desconocido"),
    })
}

fn compose_status(status: &str) -> String {
    status.split(", ").map(|p| match p.trim_end_matches(')').split_once('(') {
        Some((what, n)) => format!("{n} {}", match what { "running" => "en marcha", "exited" => "parado", "paused" => "en pausa", "created" => "sin arrancar", "restarting" => "reiniciándose", x => x }),
        None => p.to_string(),
    }).collect::<Vec<_>>().join(", ")
}

fn container(o: &Value) -> Row {
    let labels = s(&o["Labels"]);
    let project = label(labels, "com.docker.compose.project");
    let (state, status) = (s(&o["State"]), s(&o["Status"]));
    let all = ports(s(&o["Ports"]));
    let shown = all.iter().map(|(a, b)| if a.is_empty() { b.clone() } else if a == b { a.clone() } else { format!("{a}→{b}") }).collect::<Vec<_>>().join(", ");
    // It ended because someone stopped it, or by itself without errors.
    let calm = ["(0)", "(137)", "(143)"].iter().any(|c| status.contains(c));
    let sign = match state {
        "running" if status.contains("(unhealthy)") => "bad",
        "running" if status.contains("(health: starting)") => "warn",
        "running" => "ok",
        "paused" | "restarting" | "removing" => "warn",
        "exited" if !calm => "bad",
        "dead" => "bad",
        _ => "off",
    };
    let open: Vec<&String> = all.iter().filter(|(a, b)| !a.is_empty() && !b.contains('/')).map(|(a, _)| a).collect();
    made(s(&o["ID"]), s(&o["Names"]).split(',').next().unwrap_or_default(), when(s(&o["CreatedAt"])), vec![status.into(), s(&o["Image"]).into(), shown, project.into()], sign,
        json!({ "state": state, "open": open, "project": project, "service": label(labels, "com.docker.compose.service") }))
}

impl Watch {
    /// Says when something happens. What it says is only a reason to look again.
    pub fn events(&self) -> Result<Command> {
        command(&self.context, &["events", "--format", "{{.Type}} {{.Action}}"])
    }
    /// Checks of health run something inside all the time, and that changes nothing.
    pub fn matters(&self, event: &str) -> bool {
        let mut w = event.split_whitespace();
        let (kind, action) = (w.next().unwrap_or_default(), w.next().unwrap_or_default());
        if action.starts_with("exec_") || action == "top" {
            return false;
        }
        match self.kind.as_str() { "containers" | "compose" => kind == "container" || kind == "network" && self.kind == "containers", _ => ["container", "image", "volume", "network"].contains(&kind) }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct Logs {
    pub context: String,
    /// A container, or else a whole project of compose.
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub times: bool,
    pub tail: u32,
}
impl Logs {
    pub fn command(&self) -> Result<Command> {
        let tail = format!("--tail={}", self.tail);
        let mut a = if self.id.is_empty() { vec!["compose", "-p", thing(&self.project)?, "logs", "--follow", &tail] } else { vec!["logs", "--follow", &tail] };
        if self.times {
            a.push("--timestamps");
        }
        if !self.id.is_empty() {
            a.push(thing(&self.id)?);
        }
        command(&self.context, &a)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_docker_prints() {
        assert_eq!((bytes("900MB"), bytes("1.5GiB "), bytes("0B"), bytes("N/A")), (9e8, 1610612736.0, 0.0, 0.0));
        assert_eq!(when("2026-12-27 19:17:31 +0100 CET"), "2026-12-27T19:17:31+01:00");
        assert_eq!(when("2026-11-14 10:32:20.693616872 +0000 UTC"), "2026-11-14T10:32:20+00:00");
        let l = "maintainer=NGINX <a@b.c>,com.docker.compose.project.config_files=/a/x.yml,/a/y.yml,com.docker.compose.project=web,com.docker.compose.service=api";
        assert_eq!((label(l, "com.docker.compose.project"), label(l, "com.docker.compose.service"), label(l, "maintainer"), label(l, "no")), ("web", "api", "NGINX <a@b.c>", ""));
        assert_eq!(label(l, "com.docker.compose.project.config_files"), "/a/x.yml,/a/y.yml");
        let p = |t: &str| ports(t).into_iter().map(|(a, b)| format!("{a}>{b}")).collect::<Vec<_>>().join(" ");
        assert_eq!(p("0.0.0.0:8096->80/tcp, [::]:8096->80/tcp, 127.0.0.1:5->6/udp, 9000/tcp"), "8096>80 127.0.0.1:5>6/udp >9000");
        assert_eq!(compose_status("exited(1), running(2)"), "1 parado, 2 en marcha");
        for (e, code) in [("permission denied while trying to connect to the docker API at unix:///var/run/docker.sock", "permission"), ("Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?", "unreachable"), ("error during connect: ... Host key verification failed.", "ssh"), ("denied: requested access to the resource is denied", "login"), ("Error: No such container: x", "error")] {
            assert!(why(e).starts_with(&format!("{code}|")), "{e}");
        }
    }

    #[test]
    fn containers_as_rows() {
        let of = |state: &str, status: &str| {
            container(&json!({ "ID": "abc", "Names": "uno,otro/uno", "State": state, "Status": status, "Image": "i", "Ports": "0.0.0.0:80->8080/tcp, 53/udp", "Labels": "", "CreatedAt": "" }))
        };
        let r = of("running", "Up 2 hours (healthy)");
        assert_eq!((r.name.as_str(), r.state, r.cells[2].as_str(), &r.more["open"]), ("uno", "ok", "80→8080, 53/udp", &json!(["80"])));
        assert_eq!((of("running", "Up 2 hours (unhealthy)").state, of("exited", "Exited (1) 2 days ago").state, of("exited", "Exited (0) 2 days ago").state, of("paused", "Up (Paused)").state), ("bad", "bad", "off", "warn"));
        assert_eq!(r.cells.len(), columns("containers").len());
    }

    #[test]
    fn what_is_written_does_not_become_flags() {
        for bad in ["--rm", "", "a b", "a;b", "$(x)"] {
            assert!(thing(bad).is_err(), "{bad}");
        }
        assert!(thing("ghcr.io/a/b:1@sha256:ab").is_ok() && value("--privileged").is_err() && value("/a b:/c").is_ok());
        let new: New = serde_json::from_value(json!({ "image": "nginx", "name": "w", "ports": ["8080:80", ""], "env": { "CLAVE": "s3creta", "PATH": "/x" }, "command": "sh -c 'echo a b'", "restart": "always" })).unwrap();
        let (a, env) = new.args().unwrap();
        assert_eq!(a.join(" "), "run -d --restart=always --name w -p 8080:80 -e CLAVE -e PATH=/x nginx sh -c echo a b");
        assert_eq!((a.last().unwrap().as_str(), env["CLAVE"].as_str(), env.len()), ("echo a b", "s3creta", 1));
        let t = tempfile::tempdir().unwrap();
        let config = Config::at(t.path().join("c")).unwrap();
        fs::write(config.dir().join("docker.json"), r#"{"read_only":["x"]}"#).unwrap();
        for q in [json!({ "op": "change", "action": "stop", "ids": ["a"] }), json!({ "op": "remove", "kind": "volumes", "ids": ["a"] }), json!({ "op": "prune", "what": ["volumes"] }), json!({ "op": "terminal", "what": "exec", "id": "a" }), json!({ "op": "terminal", "what": "run", "image": "a" }), json!({ "op": "terminal", "what": "compose", "files": [], "action": "down" })] {
            let mut q = q;
            q["context"] = json!("x");
            let e = ask(&config, serde_json::from_value(q.clone()).unwrap()).unwrap_err().to_string();
            assert!(e.contains("solo lectura"), "{q} {e}");
        }
        let w = Watch { context: "x".into(), kind: "containers".into(), filter: String::new() };
        assert!(w.matters("container start") && !w.matters("container exec_start: sh -c x") && !w.matters("image pull"));
    }
}
