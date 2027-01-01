//! Kubernetes, through `kubectl`: it already knows how to sign in to AKS, EKS, GKE and the rest.

use crate::{cli::output as run_program, config::Config, invalid, tools, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, ffi::OsString, fs, io::{BufReader, Read, Write}, path::{Path, PathBuf}, process::Command, time::Duration};

/// A context of a kubeconfig file; without a file, those that `kubectl` uses by itself.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Cluster {
    #[serde(default)]
    pub file: String,
    pub context: String,
}

/// What the IDE remembers. The access to each cluster stays in its kubeconfig.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    files: Vec<String>,
    read_only: Vec<Cluster>,
}

fn saved(config: &Config) -> Saved {
    fs::read(config.dir().join("kubernetes.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
fn save(config: &Config, s: &Saved) -> Result<()> {
    Ok(fs::write(config.dir().join("kubernetes.json"), serde_json::to_vec_pretty(s).map_err(std::io::Error::from)?)?)
}
/// Files made by the IDE when a cluster is added, only for their owner.
fn own_dir(config: &Config) -> Result<PathBuf> {
    let dir = config.dir().join("kube");
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(dir)
}

#[derive(Debug, Serialize)]
pub struct Context {
    #[serde(flatten)]
    pub cluster: Cluster,
    pub server: String,
    pub namespace: String,
    pub current: bool,
    pub provider: &'static str,
    pub read_only: bool,
}

/// Something wrong that has a remedy the interface can offer, as `code|message`.
fn problem(text: &str) -> Error {
    let t = text.to_lowercase();
    let has = |all: &[&str]| all.iter().any(|x| t.contains(x));
    let code = if has(&["az login", "azureclicredential", "aadsts", "interactionrequired"]) {
        "az-login"
    } else if has(&["kubelogin not found", "kubelogin is not installed", "executable kubelogin"]) {
        "kubelogin"
    } else if has(&["aws sso login", "sso session", "token has expired and refresh failed"]) {
        "aws-sso"
    } else if has(&["executable aws not found", "unable to locate credentials", "expiredtoken", "aws configure"]) {
        "aws"
    } else if has(&["gcloud auth login", "gke-gcloud-auth-plugin"]) {
        "gcloud"
    } else if has(&["please enter username", "(unauthorized)", "must be logged in", "provide credentials"]) {
        "credentials"
    } else if has(&["(forbidden)"]) {
        "forbidden"
    } else if has(&["unable to connect to the server", "connection refused", "no route to host", "i/o timeout", "no such host", "deadline exceeded", "was refused"]) {
        "unreachable"
    } else {
        "error"
    };
    // Without the warnings and the log lines that come before what matters.
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("Warning:") && !(l.starts_with('E') && l.contains("memcache.go"))).collect();
    let from = lines.len().saturating_sub(8);
    let message = if lines.is_empty() { text.trim().to_string() } else { lines[from..].join("\n") };
    Error::Invalid(format!("{code}|{message}"))
}

fn output(cmd: Command, input: Option<&str>, limit: Duration) -> Result<String> {
    run_program(cmd, input, limit, problem)
}

fn program(name: &str) -> Result<PathBuf> {
    tools::which(name).ok_or_else(|| Error::Invalid(format!("missing-{name}|Hace falta {name}, que no está instalado en la máquina donde se ejecuta el IDE.")))
}

/// Names go in the command line, where one like `--x` would be something else.
fn name(s: &str) -> Result<&str> {
    let ok = s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) && s.len() < 260 && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:".contains(c));
    if ok { Ok(s) } else { invalid(format!("error|Nombre no válido: {s}")) }
}
fn labels(s: &str) -> Result<&str> {
    if !s.is_empty() && !s.starts_with('-') && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_./=,!() ".contains(c)) { Ok(s) } else { invalid(format!("error|Etiquetas no válidas: {s}")) }
}

impl Cluster {
    fn flags(&self) -> Vec<String> {
        let mut out = Vec::new();
        if !self.file.is_empty() {
            out.push(format!("--kubeconfig={}", self.file));
        }
        out.push(format!("--context={}", self.context));
        out
    }

    pub fn command(&self, args: &[String]) -> Result<Command> {
        let mut c = crate::command(program("kubectl")?);
        c.args(self.flags()).args(args);
        Ok(c)
    }

    fn run(&self, args: &[&str], input: Option<&str>) -> Result<String> {
        let mut all: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        all.push("--request-timeout=25s".into());
        output(self.command(&all)?, input, Duration::from_secs(60))
    }

    /// The same for a terminal: program and arguments.
    fn argv(&self, args: &[&str]) -> Result<Vec<String>> {
        let mut out = vec![program("kubectl")?.to_string_lossy().into_owned()];
        out.extend(self.flags());
        out.extend(args.iter().map(|a| a.to_string()));
        Ok(out)
    }
}

/// Whether the user wants it only to look.
pub fn is_read_only(config: &Config, c: &Cluster) -> bool {
    saved(config).read_only.contains(c)
}

/// The contexts of every known file. One that cannot be read does not hide the others.
pub fn contexts(config: &Config) -> Result<Value> {
    let s = saved(config);
    let kubectl = program("kubectl").is_ok();
    let own = own_dir(config)?;
    let mut files: Vec<String> = vec![String::new()];
    let mut made: Vec<String> = fs::read_dir(&own)?.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "yaml")).map(|p| p.to_string_lossy().into_owned()).collect();
    made.sort();
    files.extend(made);
    files.extend(s.files.iter().cloned());
    let (mut all, mut failed) = (Vec::new(), Vec::new());
    for file in if kubectl { files } else { vec![] } {
        let mut c = crate::command(program("kubectl")?);
        if !file.is_empty() {
            c.arg(format!("--kubeconfig={file}"));
        }
        c.args(["config", "view", "-o", "json"]);
        match output(c, None, Duration::from_secs(20)).and_then(|t| Ok(serde_json::from_str::<Value>(&t).map_err(std::io::Error::from)?)) {
            Ok(v) => all.extend(contexts_of(&file, &v)),
            Err(e) => failed.push(json!({ "file": file, "error": e.to_string() })),
        }
    }
    for c in &mut all {
        c.read_only = s.read_only.contains(&c.cluster);
    }
    let has = |p: &str| tools::which(p).is_some();
    Ok(json!({ "kubectl": kubectl, "contexts": all, "failed": failed, "own": own, "programs": { "az": has("az"), "aws": has("aws"), "gcloud": has("gcloud"), "minikube": has("minikube"), "kubelogin": has("kubelogin") } }))
}

fn contexts_of(file: &str, v: &Value) -> Vec<Context> {
    let named = |list: &str, name: &Value| v[list].as_array().into_iter().flatten().find(|x| x["name"] == *name).cloned().unwrap_or_default();
    v["contexts"].as_array().into_iter().flatten().filter_map(|c| {
        let context = c["name"].as_str()?.to_string();
        let server = named("clusters", &c["context"]["cluster"])["cluster"]["server"].as_str().unwrap_or_default().to_string();
        let user = named("users", &c["context"]["user"])["user"]["exec"]["command"].as_str().unwrap_or_default().to_string();
        Some(Context {
            provider: provider(&context, &server, &user),
            current: file.is_empty() && v["current-context"] == *context,
            cluster: Cluster { file: file.into(), context },
            server,
            namespace: c["context"]["namespace"].as_str().unwrap_or("default").into(),
            read_only: false,
        })
    }).collect()
}

fn provider(context: &str, server: &str, user: &str) -> &'static str {
    let server = server.to_lowercase();
    let user = user.rsplit(['/', '\\']).next().unwrap_or_default().trim_end_matches(".exe");
    if server.contains(".azmk8s.") || user == "kubelogin" {
        "aks"
    } else if server.contains(".eks.") || user.starts_with("aws") {
        "eks"
    } else if user.starts_with("gke-") || context.starts_with("gke_") {
        "gke"
    } else if context.starts_with("minikube") {
        "minikube"
    } else if ["kind-", "k3d-", "docker-desktop", "rancher-desktop", "microk8s"].iter().any(|p| context.starts_with(p)) {
        "local"
    } else {
        ""
    }
}

/// What can be asked about a cluster. Everything that changes it is refused if it is for reading.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Ask {
    Contexts,
    AddFile { path: String },
    AddText { name: String, text: String },
    Forget { cluster: Cluster },
    ReadOnly { cluster: Cluster, on: bool },
    /// The clusters of an account in the cloud.
    Cloud { provider: String, #[serde(default)] profile: String, #[serde(default)] region: String },
    CloudAdd { provider: String, name: String, #[serde(default)] group: String, #[serde(default)] account: String, #[serde(default)] profile: String, #[serde(default)] region: String },
    Version { cluster: Cluster },
    Kinds { cluster: Cluster },
    Namespaces { cluster: Cluster },
    Yaml { cluster: Cluster, kind: String, #[serde(default)] ns: String, name: String },
    Data { cluster: Cluster, kind: String, #[serde(default)] ns: String, name: String },
    /// Without a value, takes that key away.
    SetData { cluster: Cluster, kind: String, ns: String, name: String, key: String, #[serde(default)] value: Option<String> },
    Describe { cluster: Cluster, kind: String, #[serde(default)] ns: String, name: String },
    Events { cluster: Cluster, #[serde(default)] ns: String, name: String, #[serde(default)] uid: String },
    Metrics { cluster: Cluster, kind: String, #[serde(default)] ns: String },
    History { cluster: Cluster, kind: String, ns: String, name: String },
    /// `create` for what may not exist yet; otherwise what was read is replaced, if nobody changed it meanwhile.
    Apply { cluster: Cluster, #[serde(default)] ns: String, text: String, #[serde(default)] create: bool, #[serde(default)] try_only: bool },
    Delete { cluster: Cluster, kind: String, #[serde(default)] ns: String, names: Vec<String>, #[serde(default)] force: bool },
    Scale { cluster: Cluster, kind: String, ns: String, name: String, replicas: u32 },
    Restart { cluster: Cluster, kind: String, ns: String, name: String },
    Undo { cluster: Cluster, kind: String, ns: String, name: String, revision: u32 },
    RunJob { cluster: Cluster, ns: String, name: String },
    Suspend { cluster: Cluster, ns: String, name: String, on: bool },
    Cordon { cluster: Cluster, name: String, on: bool },
    CreateNamespace { cluster: Cluster, name: String },
    /// What to run in a terminal.
    Terminal { cluster: Cluster, #[serde(flatten)] what: Terminal },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "what", rename_all = "snake_case")]
pub enum Terminal {
    /// Without a kind, a pod; otherwise, some pod of that.
    Exec { ns: String, #[serde(default)] kind: String, name: String, container: String },
    Forward { ns: String, kind: String, name: String, local: u16, remote: u16 },
    Drain { name: String },
    /// Something short, only to sign in.
    SignIn,
    /// A shell where `kubectl`, helm and the like use this cluster.
    Shell,
}

fn text(v: impl Into<String>) -> Result<Value> {
    Ok(Value::String(v.into()))
}

pub fn ask(config: &Config, q: Ask) -> Result<Value> {
    use Ask::*;
    let writable = |c: &Cluster| if saved(config).read_only.contains(c) { invalid(format!("error|{} está en solo lectura. Se cambia con el botón derecho en el panel de Kubernetes.", c.context)) } else { Ok(()) };
    match &q {
        Apply { cluster, try_only: false, .. } | Delete { cluster, .. } | Scale { cluster, .. } | Restart { cluster, .. } | Undo { cluster, .. } | SetData { cluster, .. } | RunJob { cluster, .. } | Suspend { cluster, .. } | Cordon { cluster, .. }
        | CreateNamespace { cluster, .. } | Terminal { cluster, what: self::Terminal::Exec { .. } | self::Terminal::Drain { .. } } => writable(cluster)?,
        _ => {}
    }
    // Things of the whole cluster have no namespace.
    let place = |ns: &str| -> Result<Vec<String>> { Ok(if ns.is_empty() { vec![] } else { vec![format!("--namespace={}", name(ns)?)] }) };
    let run = |c: &Cluster, ns: &str, args: &[&str]| -> Result<String> {
        let ns = place(ns)?;
        c.run(&args.iter().copied().chain(ns.iter().map(String::as_str)).collect::<Vec<_>>(), None)
    };
    match q {
        Contexts => contexts(config),
        AddFile { path } => {
            let path = if let Some(rest) = path.trim().strip_prefix("~/") { dirs::home_dir().unwrap_or_default().join(rest) } else { PathBuf::from(path.trim()) };
            if !path.is_absolute() || !path.is_file() {
                return invalid(format!("No existe el archivo {}", path.display()));
            }
            check_file(&path)?;
            let mut s = saved(config);
            let path = path.to_string_lossy().into_owned();
            if !s.files.contains(&path) {
                s.files.push(path);
            }
            save(config, &s)?;
            contexts(config)
        }
        AddText { name, text } => {
            let file = new_file(config, &name)?;
            private(&file, text.as_bytes())?;
            check_file(&file).inspect_err(|_| { let _ = fs::remove_file(&file); })?;
            contexts(config)
        }
        Forget { cluster } => {
            let mut s = saved(config);
            if cluster.file.is_empty() {
                return invalid("Este clúster es del kubeconfig de tu usuario. Para quitarlo: kubectl config delete-context");
            }
            s.files.retain(|f| *f != cluster.file);
            s.read_only.retain(|c| c.file != cluster.file);
            save(config, &s)?;
            // Only those the IDE made.
            if Path::new(&cluster.file).parent() == Some(&own_dir(config)?) {
                fs::remove_file(&cluster.file)?;
            }
            contexts(config)
        }
        ReadOnly { cluster, on } => {
            let mut s = saved(config);
            s.read_only.retain(|c| *c != cluster);
            if on {
                s.read_only.push(cluster);
            }
            save(config, &s)?;
            contexts(config)
        }
        Cloud { provider, profile, region } => cloud(&provider, &profile, &region),
        CloudAdd { provider, name, group, account, profile, region } => {
            let file = new_file(config, &name)?;
            let done = cloud_add(&provider, &name, &group, &account, &profile, &region, &file);
            if let Err(e) = done.and_then(|_| check_file(&file)) {
                let _ = fs::remove_file(&file);
                return Err(e);
            }
            contexts(config)
        }
        Version { cluster } => {
            let v: Value = serde_json::from_str(&run(&cluster, "", &["get", "--raw", "/version"])?).unwrap_or_default();
            Ok(v["gitVersion"].clone())
        }
        Kinds { cluster } => {
            let all = run(&cluster, "", &["api-resources", "--verbs=list", "--no-headers"])?;
            Ok(json!(all.lines().filter_map(kind_of).collect::<Vec<_>>()))
        }
        Namespaces { cluster } => {
            let all = run(&cluster, "", &["get", "namespaces", "-o", "name"])?;
            Ok(json!(all.lines().filter_map(|l| l.rsplit('/').next()).collect::<Vec<_>>()))
        }
        Yaml { cluster, kind, ns, name: n } => text(run(&cluster, &ns, &["get", name(&kind)?, name(&n)?, "-o", "yaml"])?),
        // What a ConfigMap or a Secret has inside.
        Data { cluster, kind, ns, name: n } => {
            let v: Value = serde_json::from_str(&run(&cluster, &ns, &["get", name(&kind)?, name(&n)?, "-o", "json"])?).unwrap_or_default();
            Ok(json!({ "data": v["data"], "binary": v["binaryData"], "encoded": v["kind"] == "Secret" }))
        }
        // What was read is replaced, so a change that someone else makes meanwhile is not lost. It goes by the input: arguments are seen by everyone.
        SetData { cluster, kind, ns, name: n, key, value } => {
            if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
                return invalid("error|Una clave solo puede llevar letras, números, puntos y guiones");
            }
            let mut v: Value = serde_json::from_str(&run(&cluster, &ns, &["get", name(&kind)?, name(&n)?, "-o", "json"])?).map_err(std::io::Error::from)?;
            let to = if v["kind"] == "Secret" { "stringData" } else { "data" };
            for list in ["data", "binaryData"] {
                if let Some(m) = v.get_mut(list).and_then(Value::as_object_mut) {
                    m.remove(&key);
                }
            }
            if let Some(value) = value {
                v[to][&key] = value.into();
            }
            text(cluster.run(&["replace", "-f", "-", &format!("--namespace={}", name(&ns)?)], Some(&v.to_string()))?.trim())
        }
        Describe { cluster, kind, ns, name: n } => text(run(&cluster, &ns, &["describe", name(&kind)?, name(&n)?])?),
        Events { cluster, ns, name: n, uid } => {
            let mut select = format!("--field-selector=involvedObject.name={}", name(&n)?);
            if !uid.is_empty() {
                select += &format!(",involvedObject.uid={}", name(&uid)?);
            }
            let all = if ns.is_empty() { "--all-namespaces".to_string() } else { format!("--namespace={}", name(&ns)?) };
            let v: Value = serde_json::from_str(&cluster.run(&["get", "events", &all, &select, "-o", "json"], None)?).unwrap_or_default();
            let mut rows: Vec<Row> = v["items"].as_array().into_iter().flatten().map(|o| row("events", o)).collect();
            rows.sort_by(|a, b| b.cells[5].cmp(&a.cells[5]));
            Ok(json!({ "columns": columns("events"), "rows": rows }))
        }
        Metrics { cluster, kind, ns } => {
            let path = match (kind.as_str(), ns.as_str()) {
                ("nodes", _) => "/apis/metrics.k8s.io/v1beta1/nodes".to_string(),
                (_, "") => "/apis/metrics.k8s.io/v1beta1/pods".to_string(),
                (_, ns) => format!("/apis/metrics.k8s.io/v1beta1/namespaces/{}/pods", name(ns)?),
            };
            let v: Value = serde_json::from_str(&run(&cluster, "", &["get", "--raw", &path])?).unwrap_or_default();
            Ok(json!(v["items"].as_array().into_iter().flatten().map(|o| {
                let of = |what: &str| if o["usage"].is_object() { quantity(s(&o["usage"][what])) } else { o["containers"].as_array().into_iter().flatten().map(|c| quantity(s(&c["usage"][what]))).sum() };
                (key(o), [of("cpu"), of("memory")])
            }).collect::<BTreeMap<_, _>>()))
        }
        History { cluster, kind, ns, name: n } => text(run(&cluster, &ns, &["rollout", "history", &format!("{}/{}", name(&kind)?, name(&n)?)])?),
        Apply { cluster, ns, text: body, create, try_only } => {
            let ns = place(&ns)?;
            let mut args = vec![if create { "apply" } else { "replace" }, "-f", "-"];
            args.extend(ns.iter().map(String::as_str));
            if try_only {
                args.push("--dry-run=server");
            }
            text(cluster.run(&args, Some(&body))?.trim())
        }
        Delete { cluster, kind, ns, names, force } => {
            let mut args = vec!["delete", name(&kind)?, "--wait=false"];
            if names.is_empty() {
                return invalid("error|No hay nada elegido");
            }
            for n in &names {
                args.push(name(n)?);
            }
            if force {
                args.extend(["--grace-period=0", "--force"]);
            }
            text(run(&cluster, &ns, &args)?.trim())
        }
        Scale { cluster, kind, ns, name: n, replicas } => text(run(&cluster, &ns, &["scale", &format!("{}/{}", name(&kind)?, name(&n)?), &format!("--replicas={replicas}")])?.trim()),
        Restart { cluster, kind, ns, name: n } => text(run(&cluster, &ns, &["rollout", "restart", &format!("{}/{}", name(&kind)?, name(&n)?)])?.trim()),
        Undo { cluster, kind, ns, name: n, revision } => text(run(&cluster, &ns, &["rollout", "undo", &format!("{}/{}", name(&kind)?, name(&n)?), &format!("--to-revision={revision}")])?.trim()),
        RunJob { cluster, ns, name: n } => {
            let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
            let short: String = name(&n)?.chars().take(40).collect();
            let job = format!("{}-manual-{seconds}", short.trim_end_matches(['-', '.']));
            text(run(&cluster, &ns, &["create", "job", &job, &format!("--from=cronjob/{n}")])?.trim())
        }
        Suspend { cluster, ns, name: n, on } => text(run(&cluster, &ns, &["patch", "cronjob", name(&n)?, "-p", &json!({ "spec": { "suspend": on } }).to_string()])?.trim()),
        Cordon { cluster, name: n, on } => text(run(&cluster, "", &[if on { "cordon" } else { "uncordon" }, name(&n)?])?.trim()),
        CreateNamespace { cluster, name: n } => text(run(&cluster, "", &["create", "namespace", name(&n)?])?.trim()),
        Terminal { cluster, what } => {
            use self::Terminal::*;
            Ok(match what {
                Exec { ns, kind, name: n, container } => {
                    let to = if kind.is_empty() { name(&n)?.to_string() } else { format!("{}/{}", name(&kind)?, name(&n)?) };
                    let shell = "command -v bash >/dev/null 2>&1 && exec bash || exec sh";
                    json!({ "argv": cluster.argv(&["exec", "-it", &format!("--namespace={}", name(&ns)?), &to, "-c", name(&container)?, "--", "sh", "-c", shell])? })
                }
                Forward { ns, kind, name: n, local, remote } => json!({ "argv": cluster.argv(&["port-forward", &format!("--namespace={}", name(&ns)?), &format!("{}/{}", name(&kind)?, name(&n)?), &format!("{local}:{remote}")])? }),
                Drain { name: n } => json!({ "argv": cluster.argv(&["drain", name(&n)?, "--ignore-daemonsets", "--delete-emptydir-data"])? }),
                SignIn => json!({ "argv": cluster.argv(&["get", "namespaces"])? }),
                Shell => json!({ "env": { "KUBECONFIG": shell_config(config, &cluster)? } }),
            })
        }
    }
}

/// The first file of the list decides the context, so one with just that goes before the real ones.
fn shell_config(config: &Config, c: &Cluster) -> Result<String> {
    let file = own_dir(config)?.join(format!("{}.context", safe(&format!("{}-{}", c.file, c.context))));
    private(&file, json!({ "apiVersion": "v1", "kind": "Config", "current-context": c.context }).to_string().as_bytes())?;
    let rest: Vec<PathBuf> = if !c.file.is_empty() {
        vec![c.file.clone().into()]
    } else if let Some(all) = std::env::var_os("KUBECONFIG").filter(|v| !v.is_empty()) {
        std::env::split_paths(&all).collect()
    } else {
        vec![dirs::home_dir().unwrap_or_default().join(".kube/config")]
    };
    let all: OsString = std::env::join_paths(std::iter::once(file).chain(rest)).map_err(|e| Error::Invalid(e.to_string()))?;
    Ok(all.to_string_lossy().into_owned())
}

fn safe(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect::<String>().trim_matches(['_', '.']).to_string()
}

pub(crate) fn private(file: &Path, data: &[u8]) -> Result<()> {
    let mut o = fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    Ok(o.open(file)?.write_all(data)?)
}

fn new_file(config: &Config, name: &str) -> Result<PathBuf> {
    let name = safe(name.trim());
    if name.is_empty() {
        return invalid("Escribe un nombre");
    }
    let file = own_dir(config)?.join(format!("{name}.yaml"));
    if file.exists() { invalid(format!("Ya hay un clúster añadido con el nombre {name}")) } else { Ok(file) }
}

/// That it is a kubeconfig with some context, before keeping it.
fn check_file(file: &Path) -> Result<()> {
    let mut c = crate::command(program("kubectl")?);
    c.arg(format!("--kubeconfig={}", file.display())).args(["config", "get-contexts", "-o", "name"]);
    match output(c, None, Duration::from_secs(20)) {
        Ok(t) if t.trim().is_empty() => invalid("Ese archivo no tiene ningún contexto de Kubernetes"),
        Ok(_) => Ok(()),
        Err(e) => invalid(format!("No es un kubeconfig válido: {}", e.to_string().split_once('|').map_or(String::new(), |x| x.1.into()))),
    }
}

const CLOUD: Duration = Duration::from_secs(90);

fn flag(name: &str, value: &str) -> Result<Vec<String>> {
    if value.starts_with('-') {
        return invalid(format!("Valor no válido: {value}"));
    }
    Ok(if value.is_empty() { vec![] } else { vec![name.into(), value.into()] })
}

fn cloud(provider: &str, profile: &str, region: &str) -> Result<Value> {
    let read = |c: Command| -> Result<Value> { Ok(serde_json::from_str(&output(c, None, CLOUD)?).map_err(std::io::Error::from)?) };
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    Ok(match provider {
        "aks" => {
            let mut c = crate::command(program("az")?);
            c.args(["aks", "list", "-o", "json"]).args(flag("--subscription", profile)?);
            json!(list(&read(c)?).iter().map(|k| json!({ "name": k["name"], "group": k["resourceGroup"], "region": k["location"], "version": k["kubernetesVersion"], "account": s(&k["id"]).split('/').nth(2) })).collect::<Vec<_>>())
        }
        "eks" => {
            let mut c = crate::command(program("aws")?);
            c.args(["eks", "list-clusters", "--output", "json"]).args(flag("--region", region)?).args(flag("--profile", profile)?);
            json!(list(&read(c)?["clusters"]).iter().map(|k| json!({ "name": k, "region": region })).collect::<Vec<_>>())
        }
        "gke" => {
            let mut c = crate::command(program("gcloud")?);
            c.args(["container", "clusters", "list", "--format=json"]).args(flag("--project", profile)?);
            json!(list(&read(c)?).iter().map(|k| json!({ "name": k["name"], "region": k["location"], "version": k["currentMasterVersion"], "account": profile })).collect::<Vec<_>>())
        }
        _ => return invalid("Proveedor desconocido"),
    })
}

fn cloud_add(provider: &str, cluster: &str, group: &str, account: &str, profile: &str, region: &str, file: &Path) -> Result<()> {
    let path = file.to_string_lossy();
    let mut c = match provider {
        "aks" => {
            let mut c = crate::command(program("az")?);
            c.args(["aks", "get-credentials"]).args(flag("--name", cluster)?).args(flag("--resource-group", group)?).args(flag("--subscription", account)?).args(["--file", &path]);
            c
        }
        "eks" => {
            let mut c = crate::command(program("aws")?);
            c.args(["eks", "update-kubeconfig"]).args(flag("--name", cluster)?).args(flag("--region", region)?).args(flag("--profile", profile)?).args(["--alias", cluster, "--kubeconfig", &path]);
            c
        }
        "gke" => {
            let mut c = crate::command(program("gcloud")?);
            c.args(["container", "clusters", "get-credentials", cluster]).args(flag("--location", region)?).args(flag("--project", account)?);
            c
        }
        _ => return invalid("Proveedor desconocido"),
    };
    // It is what gcloud writes to; the others are told.
    c.env("KUBECONFIG", file);
    output(c, None, CLOUD)?;
    #[cfg(unix)]
    if file.is_file() {
        fs::set_permissions(file, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    }
    // With an Azure identity, it signs in by itself with the account of `az` instead of asking in each command.
    if provider == "aks" && fs::read_to_string(file).unwrap_or_default().contains("kubelogin") {
        let mut c = crate::command(program("kubelogin")?);
        c.args(["convert-kubeconfig", "-l", "azurecli", "--kubeconfig", &path]);
        output(c, None, CLOUD)?;
    }
    Ok(())
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Kind {
    /// As `kubectl` wants it, with its group: `deployments.apps`.
    pub id: String,
    pub kind: String,
    pub group: String,
    pub namespaced: bool,
}

/// A line of `kubectl api-resources`: name, maybe short names, version, namespaced, kind.
fn kind_of(line: &str) -> Option<Kind> {
    let w: Vec<&str> = line.split_whitespace().collect();
    let [.., version, namespaced, kind] = w[..] else { return None };
    let group = version.split_once('/').map_or("", |g| g.0);
    Some(Kind { id: if group.is_empty() { w[0].into() } else { format!("{}.{group}", w[0]) }, kind: kind.into(), group: group.into(), namespaced: namespaced == "true" })
}

// ---------- Lists that stay up to date ----------

/// Which things to follow.
#[derive(Clone, Debug, Deserialize)]
pub struct Watch {
    #[serde(flatten)]
    pub cluster: Cluster,
    pub kind: String,
    #[serde(default)]
    pub ns: String,
    #[serde(default)]
    pub labels: String,
    /// Only the pods of this node.
    #[serde(default)]
    pub node: String,
}

impl Watch {
    fn place(&self) -> Result<Vec<String>> {
        let mut out = vec![name(&self.kind)?.to_string()];
        out.push(if self.ns.is_empty() { "--all-namespaces".into() } else { format!("--namespace={}", name(&self.ns)?) });
        if !self.labels.is_empty() {
            out.push(format!("--selector={}", labels(&self.labels)?));
        }
        if !self.node.is_empty() {
            out.push(format!("--field-selector=spec.nodeName={}", name(&self.node)?));
        }
        Ok(out)
    }

    /// Prints a document for each thing there is, and then for each change.
    pub fn command(&self) -> Result<Command> {
        let mut args = vec!["get".to_string()];
        args.extend(self.place()?);
        args.extend(["--watch".into(), "--output-watch-events".into(), "--output=json".into()]);
        self.cluster.command(&args)
    }

    /// Whether there is nothing, which the other cannot say.
    pub fn is_empty(&self) -> bool {
        let Ok(place) = self.place() else { return false };
        let mut args = vec!["get"];
        args.extend(place.iter().map(String::as_str));
        args.extend(["--output=name", "--chunk-size=1"]);
        self.cluster.run(&args, None).is_ok_and(|t| t.trim().is_empty())
    }
}

/// The group is left out: `deployments.apps` is the same as `deployments`.
fn short(kind: &str) -> &str {
    let known = ["apps", "batch", "autoscaling", "networking.k8s.io", "storage.k8s.io", "events.k8s.io"];
    match kind.split_once('.') {
        Some((k, group)) if known.contains(&group) => k,
        _ => kind,
    }
}

/// `true` when it is a number.
pub fn columns(kind: &str) -> Vec<(&'static str, bool)> {
    match short(kind) {
        "pods" => vec![("Listos", false), ("Estado", false), ("Reinicios", true), ("Nodo", false), ("IP", false)],
        "deployments" | "statefulsets" | "daemonsets" => vec![("Listos", false), ("Actualizados", true), ("Disponibles", true), ("Imágenes", false)],
        "replicasets" => vec![("Listos", false), ("De", false), ("Imágenes", false)],
        "jobs" => vec![("Completados", false), ("Estado", false), ("Terminó", false), ("De", false)],
        "cronjobs" => vec![("Programación", false), ("Estado", false), ("En marcha", true), ("Última vez", false), ("Imágenes", false)],
        "services" => vec![("Tipo", false), ("IP del clúster", false), ("IP externa", false), ("Puertos", false)],
        "ingresses" => vec![("Clase", false), ("Hosts", false), ("Dirección", false), ("TLS", false)],
        "configmaps" => vec![("Claves", true), ("Contiene", false)],
        "secrets" => vec![("Tipo", false), ("Claves", true), ("Contiene", false)],
        "horizontalpodautoscalers" => vec![("Escala", false), ("Mínimo", true), ("Máximo", true), ("Réplicas", true)],
        "persistentvolumeclaims" => vec![("Estado", false), ("Volumen", false), ("Capacidad", false), ("Modos", false), ("Clase", false)],
        "persistentvolumes" => vec![("Estado", false), ("Capacidad", false), ("Modos", false), ("Al soltarlo", false), ("Lo usa", false), ("Clase", false)],
        "storageclasses" => vec![("Proveedor", false), ("Al soltarlo", false), ("Se enlaza", false), ("Por defecto", false)],
        "nodes" => vec![("Estado", false), ("Funciones", false), ("Versión", false), ("IP", false), ("Sistema", false), ("CPU total", true), ("Memoria total", false)],
        "namespaces" => vec![("Estado", false)],
        "events" => vec![("Tipo", false), ("Motivo", false), ("Objeto", false), ("Mensaje", false), ("Veces", true), ("Visto", false)],
        _ => vec![("Estado", false)],
    }
}

#[derive(Debug, Default, Serialize, PartialEq)]
pub struct Row {
    pub key: String,
    pub ns: String,
    pub name: String,
    pub uid: String,
    pub created: String,
    pub cells: Vec<String>,
    /// `ok`, `warn`, `bad`, `off` or nothing.
    pub state: &'static str,
    /// What its menu needs.
    pub more: Value,
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn n(v: &Value) -> i64 {
    v.as_i64().unwrap_or_default()
}
fn arr(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
/// A moment, which the interface shows as how long ago it was.
fn at(v: &Value) -> String {
    v.as_str().map(|t| format!("@{t}")).unwrap_or_default()
}
fn join(all: impl Iterator<Item = String>) -> String {
    all.collect::<Vec<_>>().join(", ")
}
pub fn key(o: &Value) -> String {
    format!("{}/{}", s(&o["metadata"]["namespace"]), s(&o["metadata"]["name"]))
}

/// `250m`, `1.5Gi`, `12345n`… as a number of units.
pub fn quantity(text: &str) -> f64 {
    let end = text.find(|c: char| !(c.is_ascii_digit() || "+-.".contains(c))).unwrap_or(text.len());
    let (number, unit) = text.split_at(end);
    let by = match unit {
        "n" => 1e-9, "u" => 1e-6, "m" => 1e-3, "k" => 1e3, "M" => 1e6, "G" => 1e9, "T" => 1e12, "P" => 1e15,
        "Ki" => 1024f64, "Mi" => 1024f64.powi(2), "Gi" => 1024f64.powi(3), "Ti" => 1024f64.powi(4), "Pi" => 1024f64.powi(5),
        _ => 1.0,
    };
    number.parse::<f64>().unwrap_or(0.0) * by
}

/// The same that `kubectl get pods` says.
fn pod_state(o: &Value) -> (String, &'static str) {
    let st = &o["status"];
    let mut reason = if s(&st["reason"]).is_empty() { s(&st["phase"]) } else { s(&st["reason"]) }.to_string();
    let total = arr(&o["spec"]["initContainers"]).count();
    let mut starting = false;
    for (i, c) in arr(&st["initContainerStatuses"]).enumerate() {
        let (ended, waiting) = (&c["state"]["terminated"], s(&c["state"]["waiting"]["reason"]));
        // Those that stay running are of the pod like the others.
        if ended.is_object() && n(&ended["exitCode"]) == 0 || c["started"] == true && c["ready"] == true {
            continue;
        }
        starting = true;
        reason = if ended.is_object() {
            format!("Init:{}", if s(&ended["reason"]).is_empty() { format!("ExitCode:{}", n(&ended["exitCode"])) } else { s(&ended["reason"]).into() })
        } else if !waiting.is_empty() && waiting != "PodInitializing" {
            format!("Init:{waiting}")
        } else {
            format!("Init:{i}/{total}")
        };
        break;
    }
    let mut ready = true;
    if !starting {
        let mut running = false;
        for c in arr(&st["containerStatuses"]) {
            let (waiting, ended) = (s(&c["state"]["waiting"]["reason"]), &c["state"]["terminated"]);
            if !waiting.is_empty() {
                reason = waiting.into();
            } else if ended.is_object() {
                reason = if s(&ended["reason"]).is_empty() { format!("ExitCode:{}", n(&ended["exitCode"])) } else { s(&ended["reason"]).into() };
            } else if c["state"]["running"].is_object() {
                running = true;
            }
            ready &= c["ready"] == true;
        }
        if reason == "Completed" && running {
            reason = if ready { "Running" } else { "NotReady" }.into();
        }
    }
    if !o["metadata"]["deletionTimestamp"].is_null() {
        reason = "Terminating".into();
    }
    let state = match reason.as_str() {
        "Running" => if ready { "ok" } else { "warn" },
        "Completed" | "Succeeded" | "Terminating" => "off",
        "Pending" | "ContainerCreating" | "PodInitializing" | "NotReady" => "warn",
        r if r.strip_prefix("Init:").is_some_and(|r| r.contains('/')) => "warn",
        _ => "bad",
    };
    (reason, state)
}

fn condition<'a>(o: &'a Value, kind: &str) -> &'a str {
    arr(&o["status"]["conditions"]).find(|c| c["type"] == kind).map_or("", |c| s(&c["status"]))
}

pub fn row(kind: &str, o: &Value) -> Row {
    let (meta, spec, st) = (&o["metadata"], &o["spec"], &o["status"]);
    let template = &spec["template"]["spec"];
    let images = |spec: &Value| join(arr(&spec["containers"]).map(|c| s(&c["image"]).to_string()));
    let owner = || arr(&meta["ownerReferences"]).next().map(|r| format!("{}/{}", s(&r["kind"]), s(&r["name"]))).unwrap_or_default();
    let keys = |v: &Value| v.as_object().map(|m| m.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
    let modes = |v: &Value| join(arr(v).map(|m| match s(m) { "ReadWriteOnce" => "RWO", "ReadOnlyMany" => "ROX", "ReadWriteMany" => "RWX", "ReadWriteOncePod" => "RWOP", x => x }.to_string()));
    let selector = |v: &Value| v.as_object().map(|m| m.iter().map(|(k, v)| format!("{k}={}", s(v))).collect::<Vec<_>>().join(",")).unwrap_or_default();
    let names = |spec: &Value| arr(&spec["containers"]).map(|c| s(&c["name"]).to_string()).collect::<Vec<_>>();
    let mut more = json!({});
    let (cells, state): (Vec<String>, &'static str) = match short(kind) {
        "pods" => {
            let (reason, state) = pod_state(o);
            let all = arr(&st["containerStatuses"]);
            let (ready, restarts) = all.fold((0, 0), |(r, t), c| (r + i64::from(c["ready"] == true), t + n(&c["restartCount"])));
            let ports: Vec<Value> = arr(&spec["containers"]).flat_map(|c| arr(&c["ports"])).map(|p| json!([p["containerPort"], p["name"]])).collect();
            more = json!({ "containers": names(spec), "init": arr(&spec["initContainers"]).map(|c| s(&c["name"])).collect::<Vec<_>>(), "ports": ports, "restarts": restarts, "node": spec["nodeName"] });
            (vec![format!("{ready}/{}", arr(&spec["containers"]).count()), reason, restarts.to_string(), s(&spec["nodeName"]).into(), s(&st["podIP"]).into()], state)
        }
        k @ ("deployments" | "statefulsets" | "daemonsets") => {
            let daemon = k == "daemonsets";
            let wanted = if daemon { n(&st["desiredNumberScheduled"]) } else { spec["replicas"].as_i64().unwrap_or(1) };
            let ready = n(&st[if daemon { "numberReady" } else { "readyReplicas" }]);
            more = json!({ "replicas": wanted, "labels": selector(&spec["selector"]["matchLabels"]), "containers": names(template) });
            let state = if wanted == 0 { "off" } else if ready >= wanted { "ok" } else if condition(o, "Progressing") == "False" || ready == 0 && condition(o, "ReplicaFailure") == "True" { "bad" } else { "warn" };
            (vec![format!("{ready}/{wanted}"), n(&st[if daemon { "updatedNumberScheduled" } else { "updatedReplicas" }]).to_string(), n(&st[if daemon { "numberAvailable" } else { "availableReplicas" }]).to_string(), images(template)], state)
        }
        "replicasets" => {
            let (wanted, ready) = (n(&spec["replicas"]), n(&st["readyReplicas"]));
            more = json!({ "replicas": wanted, "labels": selector(&spec["selector"]["matchLabels"]), "containers": names(template) });
            (vec![format!("{ready}/{wanted}"), owner(), images(template)], if wanted == 0 { "off" } else if ready >= wanted { "ok" } else { "warn" })
        }
        "jobs" => {
            let (reason, state) = if condition(o, "Failed") == "True" { ("Fallido", "bad") } else if condition(o, "Complete") == "True" { ("Terminado", "off") } else if spec["suspend"] == true { ("En pausa", "off") } else { ("En marcha", "ok") };
            more = json!({ "labels": selector(&spec["selector"]["matchLabels"]), "containers": names(template) });
            (vec![format!("{}/{}", n(&st["succeeded"]), spec["completions"].as_i64().unwrap_or(1)), reason.into(), at(&st["completionTime"]), owner()], state)
        }
        "cronjobs" => {
            let paused = spec["suspend"] == true;
            more = json!({ "suspended": paused });
            (vec![s(&spec["schedule"]).into(), if paused { "En pausa" } else { "Activo" }.into(), arr(&st["active"]).count().to_string(), at(&st["lastScheduleTime"]), images(&spec["jobTemplate"]["spec"]["template"]["spec"])], if paused { "off" } else { "ok" })
        }
        "services" => {
            let outside = arr(&st["loadBalancer"]["ingress"]).map(|i| if s(&i["ip"]).is_empty() { s(&i["hostname"]) } else { s(&i["ip"]) }.to_string()).chain(arr(&spec["externalIPs"]).map(|i| s(i).to_string()));
            let outside = join(outside);
            let waiting = spec["type"] == "LoadBalancer" && outside.is_empty();
            let ports = join(arr(&spec["ports"]).map(|p| format!("{}{}{}", n(&p["port"]), if p["nodePort"].is_i64() { format!(":{}", n(&p["nodePort"])) } else { String::new() }, if s(&p["protocol"]) == "TCP" { String::new() } else { format!("/{}", s(&p["protocol"])) })));
            more = json!({ "labels": selector(&spec["selector"]), "ports": arr(&spec["ports"]).filter(|p| p["protocol"] != "UDP").map(|p| json!([p["port"], p["name"]])).collect::<Vec<_>>() });
            let outside = if spec["type"] == "ExternalName" { s(&spec["externalName"]).into() } else if waiting { "Esperando…".into() } else { outside };
            (vec![s(&spec["type"]).into(), s(&spec["clusterIP"]).into(), outside, ports], if waiting { "warn" } else { "" })
        }
        "ingresses" => {
            let class = if s(&spec["ingressClassName"]).is_empty() { s(&meta["annotations"]["kubernetes.io/ingress.class"]) } else { s(&spec["ingressClassName"]) };
            let hosts = join(arr(&spec["rules"]).map(|r| if s(&r["host"]).is_empty() { "*" } else { s(&r["host"]) }.to_string()));
            let to = join(arr(&st["loadBalancer"]["ingress"]).map(|i| if s(&i["ip"]).is_empty() { s(&i["hostname"]) } else { s(&i["ip"]) }.to_string()));
            (vec![class.into(), hosts, to, if spec["tls"].is_array() { "Sí" } else { "No" }.into()], "")
        }
        "configmaps" => {
            let all = [keys(&o["data"]), keys(&o["binaryData"])].concat();
            (vec![all.len().to_string(), all.join(", ")], "")
        }
        "secrets" => (vec![s(&o["type"]).into(), keys(&o["data"]).len().to_string(), keys(&o["data"]).join(", ")], ""),
        "horizontalpodautoscalers" => {
            let (now, most) = (n(&st["currentReplicas"]), n(&spec["maxReplicas"]));
            (vec![format!("{}/{}", s(&spec["scaleTargetRef"]["kind"]), s(&spec["scaleTargetRef"]["name"])), spec["minReplicas"].as_i64().unwrap_or(1).to_string(), most.to_string(), now.to_string()], if now >= most { "warn" } else { "ok" })
        }
        "persistentvolumeclaims" => {
            let phase = s(&st["phase"]);
            (vec![phase.into(), s(&spec["volumeName"]).into(), s(&st["capacity"]["storage"]).into(), modes(&spec["accessModes"]), s(&spec["storageClassName"]).into()], match phase { "Bound" => "ok", "Pending" => "warn", _ => "bad" })
        }
        "persistentvolumes" => {
            let phase = s(&st["phase"]);
            let used = &spec["claimRef"];
            let used = if used.is_object() { format!("{}/{}", s(&used["namespace"]), s(&used["name"])) } else { String::new() };
            (vec![phase.into(), s(&spec["capacity"]["storage"]).into(), modes(&spec["accessModes"]), s(&spec["persistentVolumeReclaimPolicy"]).into(), used, s(&spec["storageClassName"]).into()], match phase { "Bound" | "Available" => "ok", "Released" => "off", _ => "bad" })
        }
        "storageclasses" => (vec![s(&o["provisioner"]).into(), s(&o["reclaimPolicy"]).into(), s(&o["volumeBindingMode"]).into(), if meta["annotations"]["storageclass.kubernetes.io/is-default-class"] == "true" { "Sí" } else { "" }.into()], ""),
        "nodes" => {
            let closed = spec["unschedulable"] == true;
            let ready = condition(o, "Ready") == "True";
            let roles = join(keys(&meta["labels"]).iter().filter_map(|k| k.strip_prefix("node-role.kubernetes.io/")).map(String::from));
            let ip = arr(&st["addresses"]).find(|a| a["type"] == "InternalIP").map_or("", |a| s(&a["address"]));
            more = json!({ "closed": closed, "cpu": quantity(s(&st["allocatable"]["cpu"])), "memory": quantity(s(&st["allocatable"]["memory"])) });
            let memory = format!("{:.1} GiB", quantity(s(&st["capacity"]["memory"])) / 1024f64.powi(3));
            (vec![format!("{}{}", if ready { "Ready" } else { "NotReady" }, if closed { ", cerrado" } else { "" }), roles, s(&st["nodeInfo"]["kubeletVersion"]).into(), ip.into(), s(&st["nodeInfo"]["osImage"]).into(), s(&st["capacity"]["cpu"]).into(), memory], if !ready { "bad" } else if closed { "warn" } else { "ok" })
        }
        "namespaces" => (vec![s(&st["phase"]).into()], if st["phase"] == "Active" { "ok" } else { "off" }),
        "events" => {
            let last = ["lastTimestamp", "eventTime"].iter().map(|k| &o[*k]).chain([&o["series"]["lastObservedTime"], &meta["creationTimestamp"]]).find(|v| v.is_string()).unwrap_or(&Value::Null);
            let about = if o["involvedObject"].is_object() { &o["involvedObject"] } else { &o["regarding"] };
            let message = if o["message"].is_string() { &o["message"] } else { &o["note"] };
            let times = [&o["count"], &o["series"]["count"], &o["deprecatedCount"]].iter().map(|v| n(v)).max().unwrap_or(1).max(1);
            (vec![s(&o["type"]).into(), s(&o["reason"]).into(), format!("{}/{}", s(&about["kind"]), s(&about["name"])), s(message).trim().replace('\n', " "), times.to_string(), at(last)], if o["type"] == "Warning" { "warn" } else { "" })
        }
        _ => {
            let ready = condition(o, "Ready");
            let phase = [s(&st["phase"]), s(&st["state"])].into_iter().find(|x| !x.is_empty()).unwrap_or(match ready { "True" => "Ready", "False" => "NotReady", x => x });
            (vec![phase.into()], match ready { "True" => "ok", "False" => "warn", _ => "" })
        }
    };
    let on_its_way = !meta["deletionTimestamp"].is_null() && short(kind) != "pods";
    Row { key: key(o), ns: s(&meta["namespace"]).into(), name: s(&meta["name"]).into(), uid: s(&meta["uid"]).into(), created: s(&meta["creationTimestamp"]).into(), cells, state: if on_its_way { "off" } else { state }, more }
}

/// Reads what a watch prints. Gives each thing as a row, or `Err` with its key when it is gone.
pub fn read_watch(kind: &str, from: impl Read, mut each: impl FnMut(std::result::Result<Row, String>) -> bool) {
    for doc in serde_json::Deserializer::from_reader(BufReader::with_capacity(64 * 1024, from)).into_iter::<Value>() {
        let Ok(v) = doc else { return };
        let o = &v["object"];
        if o["metadata"]["name"].is_null() {
            continue;
        }
        if !each(if v["type"] == "DELETED" { Err(key(o)) } else { Ok(row(kind, o)) }) {
            return;
        }
    }
}

/// Explains why a watch or a log ended.
pub fn why(stderr: &str) -> String {
    problem(stderr).to_string()
}

// ---------- Logs ----------

#[derive(Clone, Debug, Deserialize)]
pub struct Logs {
    #[serde(flatten)]
    pub cluster: Cluster,
    pub ns: String,
    /// A pod, or else every pod with these labels.
    #[serde(default)]
    pub pod: String,
    #[serde(default)]
    pub labels: String,
    /// Empty for all.
    #[serde(default)]
    pub container: String,
    #[serde(default)]
    pub previous: bool,
    #[serde(default)]
    pub times: bool,
    pub tail: u32,
}

impl Logs {
    pub fn command(&self) -> Result<Command> {
        let mut a = vec!["logs".to_string(), format!("--namespace={}", name(&self.ns)?), format!("--tail={}", self.tail)];
        if self.pod.is_empty() {
            a.extend([format!("--selector={}", labels(&self.labels)?), "--prefix".into(), "--max-log-requests=50".into(), "--ignore-errors".into()]);
        } else {
            a.push(name(&self.pod)?.into());
        }
        a.push(if self.container.is_empty() { "--all-containers".into() } else { format!("--container={}", name(&self.container)?) });
        if self.container.is_empty() && !self.pod.is_empty() {
            a.push("--prefix".into());
        }
        a.push(if self.previous { "--previous" } else { "--follow" }.into());
        if self.times {
            a.push("--timestamps".into());
        }
        self.cluster.command(&a)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_say_what_kubectl_says() {
        let pod = |status: Value| json!({ "metadata": { "name": "p", "namespace": "n", "creationTimestamp": "2026-01-01T00:00:00Z" }, "spec": { "containers": [{ "name": "a" }, { "name": "b" }], "initContainers": [{ "name": "i" }, { "name": "j" }] }, "status": status });
        let of = |status: Value| { let r = row("pods", &pod(status)); (r.cells[0].clone(), r.cells[1].clone(), r.state) };
        let up = json!({ "ready": true, "restartCount": 2, "state": { "running": {} } });
        let is = |a: &str, b: &str, c: &'static str| (a.to_string(), b.to_string(), c);
        assert_eq!(of(json!({ "phase": "Running", "containerStatuses": [up, up] })), is("2/2", "Running", "ok"));
        assert_eq!(of(json!({ "phase": "Running", "containerStatuses": [up, { "ready": false, "state": { "waiting": { "reason": "CrashLoopBackOff" } } }] })), is("1/2", "CrashLoopBackOff", "bad"));
        assert_eq!(of(json!({ "phase": "Pending", "initContainerStatuses": [{ "state": { "terminated": { "exitCode": 0 } } }, { "state": { "running": {} } }] })), is("0/2", "Init:1/2", "warn"));
        assert_eq!(of(json!({ "phase": "Succeeded", "containerStatuses": [{ "state": { "terminated": { "reason": "Completed", "exitCode": 0 } } }] })), is("0/2", "Completed", "off"));
        assert_eq!(of(json!({ "phase": "Failed", "reason": "Evicted" })).1, "Evicted");
        let d = row("deployments.apps", &json!({ "metadata": { "name": "d" }, "spec": { "replicas": 3, "selector": { "matchLabels": { "app": "x", "b": "y" } }, "template": { "spec": { "containers": [{ "name": "c", "image": "i:1" }] } } }, "status": { "readyReplicas": 1 } }));
        assert_eq!((d.cells[0].as_str(), d.state, d.more["labels"].as_str()), ("1/3", "warn", Some("app=x,b=y")));
        let v = row("services", &json!({ "metadata": { "name": "s" }, "spec": { "type": "LoadBalancer", "ports": [{ "port": 80, "nodePort": 30080, "protocol": "TCP" }, { "port": 53, "protocol": "UDP" }] } }));
        assert_eq!((v.cells[2].as_str(), v.cells[3].as_str(), v.state), ("Esperando…", "80:30080, 53/UDP", "warn"));
        for kind in ["pods", "deployments.apps", "statefulsets.apps", "daemonsets.apps", "replicasets.apps", "jobs.batch", "cronjobs.batch", "services", "ingresses.networking.k8s.io", "configmaps", "secrets", "horizontalpodautoscalers.autoscaling", "persistentvolumeclaims", "persistentvolumes", "storageclasses.storage.k8s.io", "nodes", "namespaces", "events", "x.y.z"] {
            assert_eq!(row(kind, &json!({})).cells.len(), columns(kind).len(), "{kind}");
        }
        // What a secret keeps never leaves.
        assert!(!serde_json::to_string(&row("secrets", &json!({ "data": { "clave": "c2VjcmV0bw==" } }))).unwrap().contains("c2Vj"));
    }

    #[test]
    fn reads_what_kubectl_prints() {
        assert_eq!((quantity("250m"), quantity("1.5Gi"), quantity("2"), quantity("12345678n")), (0.25, 1610612736.0, 2.0, 0.012345678));
        assert_eq!(kind_of("deployments   deploy   apps/v1   true   Deployment").unwrap(), Kind { id: "deployments.apps".into(), kind: "Deployment".into(), group: "apps".into(), namespaced: true });
        assert_eq!(kind_of("nodes  no  v1  false  Node").unwrap().id, "nodes");
        assert!(kind_of("x").is_none());
        let mut seen = Vec::new();
        read_watch("namespaces", &br#"{"type":"ADDED","object":{"metadata":{"name":"a"}}}
            {"type":"DELETED","object":{"metadata":{"name":"a"}}}{"type":"BOOKMARK","object":{}} {"cut"#[..], |r| { seen.push(r.map(|r| r.name)); true });
        assert_eq!(seen, [Ok("a".to_string()), Err("/a".to_string())]);
        assert!(why("Warning: x\nE1 memcache.go:1\nerror: exec: executable kubelogin not found").starts_with("kubelogin|error: exec"));
        assert!(why("ERROR: Please run 'az login' to setup account.").starts_with("az-login|"));
        assert!(why("Please enter Username: error: EOF").starts_with("credentials|") && why("Error from server (Forbidden): pods is forbidden").starts_with("forbidden|"));
        assert!(why("Unable to connect to the server: dial tcp: i/o timeout").starts_with("unreachable|"));
        for (c, sv, u, is) in [("x", "https://a.hcp.westeurope.azmk8s.io:443", "", "aks"), ("x", "https://A.gr7.eu-west-1.eks.amazonaws.com", "aws", "eks"), ("gke_p_z_c", "https://1.2.3.4", "gke-gcloud-auth-plugin", "gke"), ("minikube", "https://192.168.49.2:8443", "", "minikube")] {
            assert_eq!(provider(c, sv, u), is);
        }
    }

    #[test]
    fn commands_cannot_be_given_flags() {
        let t = tempfile::tempdir().unwrap();
        let config = Config::at(t.path().join("c")).unwrap();
        let c = Cluster { file: String::new(), context: "x".into() };
        for bad in ["--all", "-A", "", "a b", "a;b", "a/b"] {
            assert!(name(bad).is_err(), "{bad}");
        }
        assert!(name("system:node-1.x").is_ok() && labels("app=x,tier in (a,b)").is_ok() && labels("--x").is_err());
        assert!(Watch { cluster: c.clone(), kind: "pods".into(), ns: "--x".into(), labels: String::new(), node: String::new() }.place().is_err());
        assert!(flag("--name", "--file").is_err());
        // Nothing is changed in a cluster for reading, and it does not even need kubectl to know.
        save(&config, &Saved { files: vec![], read_only: vec![c.clone()] }).unwrap();
        for q in [json!({ "op": "delete", "kind": "pods", "names": ["a"] }), json!({ "op": "scale", "kind": "deployments", "ns": "a", "name": "b", "replicas": 0 }), json!({ "op": "apply", "text": "x" }), json!({ "op": "terminal", "what": "exec", "ns": "a", "name": "b", "container": "c" }), json!({ "op": "cordon", "name": "n", "on": true })] {
            let mut q = q;
            q["cluster"] = json!(c);
            let e = ask(&config, serde_json::from_value(q.clone()).unwrap()).unwrap_err().to_string();
            assert!(e.contains("solo lectura"), "{q} {e}");
        }
        let shell = shell_config(&config, &Cluster { file: "/k/uno".into(), context: "x".into() }).unwrap();
        assert!(shell.ends_with("/k/uno") && shell.contains(".context"));
    }
}
