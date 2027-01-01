//! Azure, AWS and Google Cloud, through their own programs, which already know how to sign in.
//!
//! What there is of each one is in a table, `azure.txt` and the others:
//!
//! ```text
//! # Group
//! id [< parent] | Name of many | name of one | command that lists them [| where they are in its answer]
//!   vars name=path id=path        what other commands may use, as {name}; {up.name} is that of the parent
//!   cols Title=path; #Number=path; %Bytes=path; Date=@path; ?Secret=path
//!   show command                  all about one
//!   tab Title | command           something else to read about one
//!   hidden Title | command        the same, for a secret
//!   follow Title | command        a log that goes on
//!   do Title | command            changes one; with `do!` what it answers is shown
//!   new Title | command           makes one
//!   del Title | command           deletes one
//!   term Title | command          needs a terminal
//!   web address / k8s kind
//! ```
//! `id!` is for what costs money to ask. In a path, `[]` is each one of a list, `#Name` the tag with that name,
//! `~` at the end takes only the last part, `:-3` the third from the end, and `a|b` is the first that has something.
//! In a command `<Label=default>` is asked to the user; `<Label:one,two>` is to choose, `<Label?example>` has an example,
//! `<!Label>` is a secret, `<Label+>` is several, and what goes in `[ ]` is left out when it is empty.

use crate::{cli, config::Config, debug::split, invalid, k8s::Row, tools, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{collections::{BTreeMap, HashMap}, fs, path::PathBuf, process::Command, sync::{atomic::{AtomicU64, Ordering}, LazyLock, Mutex}, time::{Duration, SystemTime}};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cloud { Azure, Aws, Google }
use Cloud::{Aws, Azure, Google};

impl Cloud {
    fn program(self) -> &'static str {
        match self { Azure => "az", Aws => "aws", Google => "gcloud" }
    }
    fn id(self) -> &'static str {
        match self { Azure => "azure", Aws => "aws", Google => "google" }
    }
}

// ---------- The tables ----------

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Param {
    label: String,
    value: Option<String>,
    options: Vec<String>,
    hint: String,
    secret: bool,
    many: bool,
    /// May be left empty.
    free: bool,
}
#[derive(Clone, Debug, PartialEq)]
enum Part { Text(String), Var(String), Ask(Param) }
/// The words of a command, each with the number of the optional group it is in, or 0.
#[derive(Clone, Debug, Default, PartialEq)]
struct Template(Vec<(Vec<Part>, usize)>);

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Does { Show, Tab, Hidden, Follow, Do, Tell, New, Del, Term }
impl Does {
    fn reads(self) -> bool {
        matches!(self, Does::Show | Does::Tab | Does::Hidden | Does::Follow)
    }
}

#[derive(Debug, Serialize)]
pub struct Act {
    does: Does,
    label: String,
    params: Vec<Param>,
    #[serde(skip)]
    command: Template,
}
#[derive(Debug, Serialize)]
pub struct Service {
    pub id: &'static str,
    group: &'static str,
    name: &'static str,
    one: &'static str,
    up: &'static str,
    /// Asking costs money, so it is done only when the user wants.
    pub dear: bool,
    /// What its list may be asked for.
    params: Vec<Param>,
    acts: Vec<Act>,
    web: &'static str,
    k8s: &'static str,
    #[serde(skip)]
    list: Template,
    #[serde(skip)]
    rows: &'static str,
    #[serde(skip)]
    vars: Vec<(&'static str, &'static str)>,
    #[serde(skip)]
    cols: Vec<(char, &'static str, &'static str)>,
}

static TABLES: LazyLock<[Vec<Service>; 3]> = LazyLock::new(|| [table(include_str!("azure.txt")), table(include_str!("aws.txt")), table(include_str!("google.txt"))]);
fn services(cloud: Cloud) -> &'static [Service] {
    &TABLES[match cloud { Azure => 0, Aws => 1, Google => 2 }]
}
fn service(cloud: Cloud, id: &str) -> Result<&'static Service> {
    services(cloud).iter().find(|s| s.id == id).ok_or_else(|| Error::Invalid(format!("error|Servicio desconocido: {id}")))
}

fn table(text: &'static str) -> Vec<Service> {
    let mut out: Vec<Service> = Vec::new();
    let mut group = "";
    for line in text.lines() {
        if let Some(g) = line.strip_prefix("# ") {
            group = g;
            continue;
        }
        let Some(rest) = line.strip_prefix("  ") else {
            let p: Vec<&str> = line.split(" | ").collect();
            let [head, name, one, list, ..] = p[..] else { continue };
            let (id, up) = head.split_once(" < ").unwrap_or((head, ""));
            let command = Template::new(list);
            out.push(Service { id: id.trim_end_matches('!'), dear: id.ends_with('!'), group, name, one, up, params: command.params(), acts: vec![], web: "", k8s: "", list: command, rows: p.get(4).copied().unwrap_or("[]"), vars: vec![], cols: vec![] });
            continue;
        };
        let (Some(s), Some((what, rest))) = (out.last_mut(), rest.split_once(' ')) else { continue };
        let does = match what {
            "vars" => { s.vars.extend(rest.split(' ').filter_map(|v| v.split_once('='))); continue; }
            "cols" => {
                s.cols.extend(rest.split("; ").filter_map(|c| c.split_once('=')).map(|(n, p)| match n.chars().next() { Some(k @ ('#' | '%' | '?')) => (k, &n[1..], p), _ if p.len() > 1 && p[1..].starts_with(|c: char| c.is_alphabetic()) && p.starts_with('@') => ('@', n, &p[1..]), _ => (' ', n, p) }));
                continue;
            }
            "web" => { s.web = rest; continue; }
            "k8s" => { s.k8s = rest; continue; }
            "show" => Does::Show, "tab" => Does::Tab, "hidden" => Does::Hidden, "follow" => Does::Follow, "do" => Does::Do, "do!" => Does::Tell, "new" => Does::New, "del" => Does::Del, "term" => Does::Term,
            _ => continue,
        };
        let (label, command) = if does == Does::Show { ("Resumen", rest) } else { rest.split_once(" | ").unwrap_or((rest, "")) };
        let command = Template::new(command);
        s.acts.push(Act { does, label: label.into(), params: command.params(), command });
    }
    out
}

fn param(text: &str) -> Param {
    let (secret, text) = text.strip_prefix('!').map_or((false, text), |t| (true, t));
    let (many, text) = text.strip_suffix('+').map_or((false, text), |t| (true, t));
    let mut p = Param { label: text.into(), value: None, options: vec![], hint: String::new(), secret, many, free: false };
    if let Some(at) = text.find(['=', ':', '?']) {
        let (label, rest) = (&text[..at], &text[at + 1..]);
        p.label = label.into();
        match text.as_bytes()[at] {
            b'=' => { p.value = Some(rest.into()); p.free = rest.is_empty(); }
            b':' => { p.options = rest.split(',').map(Into::into).collect(); p.value = p.options.first().cloned(); }
            _ => p.hint = rest.into(),
        }
    }
    p
}

impl Template {
    fn new(text: &str) -> Template {
        let (mut words, mut word, mut open, mut quote) = (Vec::new(), Vec::new(), false, false);
        let (mut inside, mut groups) = (0, 0);
        let mut rest = text;
        let add = |word: &mut Vec<Part>, c: char| match word.last_mut() { Some(Part::Text(t)) => t.push(c), _ => word.push(Part::Text(c.into())) };
        while let Some(c) = rest.chars().next() {
            let next = &rest[c.len_utf8()..];
            // `Tags=[{…}]` is of the command; only one that starts a word is ours.
            let end_of_group = c == ']' && inside > 0 && (next.is_empty() || next.starts_with(' '));
            match c {
                '\'' => { quote = !quote; open = true; }
                ' ' if !quote => { if open { words.push((std::mem::take(&mut word), inside)); open = false; } }
                '[' if !quote && !open && next.starts_with('-') => { groups += 1; inside = groups; }
                ']' if !quote && end_of_group => { if open { words.push((std::mem::take(&mut word), inside)); open = false; } inside = 0; }
                '<' if !quote && next.contains('>') => {
                    let (name, after) = next.split_once('>').unwrap_or((next, ""));
                    word.push(Part::Ask(param(name)));
                    open = true;
                    rest = after;
                    continue;
                }
                '{' if next.find('}').is_some_and(|e| e > 0 && next[..e].chars().all(|c| c.is_ascii_lowercase() || c == '.')) => {
                    let (name, after) = next.split_once('}').unwrap_or((next, ""));
                    word.push(Part::Var(name.into()));
                    open = true;
                    rest = after;
                    continue;
                }
                c => { add(&mut word, c); open = true; }
            }
            rest = next;
        }
        if open { words.push((word, inside)); }
        Template(words)
    }
    fn params(&self) -> Vec<Param> {
        let mut out: Vec<Param> = Vec::new();
        for (word, group) in &self.0 {
            for p in word {
                if let Part::Ask(p) = p {
                    if !out.iter().any(|x| x.label == p.label) {
                        out.push(Param { free: p.free || *group > 0, ..p.clone() });
                    }
                }
            }
        }
        out
    }
}

// ---------- Reading answers ----------

fn last(text: &str) -> &str {
    text.trim_end_matches('/').rsplit(['/', ':']).next().unwrap_or(text)
}
/// The segments of a path; a dot in a name is written `\.`.
fn segments(path: &str) -> Vec<String> {
    path.replace("\\.", "\0").split('.').map(|s| s.replace('\0', ".")).collect()
}
fn find<'a>(v: &'a Value, path: &str) -> Vec<&'a Value> {
    let mut now = vec![v];
    for part in segments(path) {
        let (name, each) = part.strip_suffix("[]").map_or((part.as_str(), false), |n| (n, true));
        let (name, at) = name.strip_suffix(']').and_then(|n| n.split_once('[')).and_then(|(n, i)| Some((n, i.parse::<usize>().ok()?))).map_or((name, None), |(n, i)| (n, Some(i)));
        let (name, tag) = name.split_once('#').map_or((name, None), |(n, t)| (n, Some(t)));
        now = now.into_iter().filter_map(|v| match name { "" | "@" => Some(v), n => v.as_array().and_then(|a| a.get(n.parse::<usize>().ok()?)).or_else(|| v.get(n)) }).collect();
        if let Some(i) = at { now = now.into_iter().filter_map(|v| v.get(i)).collect(); }
        if let Some(t) = tag { now = now.into_iter().filter_map(|v| v.as_array()?.iter().find(|x| x["Key"] == t)?.get("Value")).collect(); }
        if each { now = now.into_iter().flat_map(|v| match v { Value::Array(a) => a.iter().collect(), Value::Null => vec![], other => vec![other] }).collect(); }
    }
    now.retain(|v| !v.is_null());
    now
}

fn said(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => (if *b { "Sí" } else { "No" }).into(),
        Value::Number(n) => match n.as_f64() { Some(f) if !n.is_i64() && !n.is_u64() => format!("{f:.2}"), _ => n.to_string() },
        Value::Array(a) => a.iter().map(said).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(", "),
        Value::Object(o) => match (o.get("Key").or(o.get("key")), o.get("Value").or(o.get("value"))) {
            (Some(k), Some(v)) if o.len() == 2 => format!("{}={}", said(k), said(v)),
            _ => o.iter().map(|(k, v)| format!("{k}={}", said(v))).collect::<Vec<_>>().join(", "),
        },
    }
}
/// What a path of a table says, as text.
fn text_at(v: &Value, paths: &str) -> String {
    paths.split('|').map(|p| {
        let (p, short) = p.strip_suffix('~').map_or((p, false), |p| (p, true));
        let (p, from_end) = p.split_once(":-").and_then(|(a, n)| Some((a, n.parse::<usize>().ok()?))).map_or((p, 0), |(a, n)| (a, n));
        find(v, p).into_iter().map(|v| {
            let all: Vec<String> = match v { Value::Array(a) if short => a.iter().map(said).collect(), _ => vec![said(v)] };
            all.iter().map(|t| if short { last(t) } else if from_end > 0 { t.rsplit('/').nth(from_end - 1).unwrap_or_default() } else { t }).collect::<Vec<_>>().join(", ")
        }).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(", ")
    }).find(|t| !t.is_empty()).unwrap_or_default()
}

fn bytes(n: f64) -> String {
    let unit = ["B", "kB", "MB", "GB", "TB", "PB"];
    let i = if n < 1.0 { 0 } else { ((n.log10() / 3.0) as usize).min(5) };
    let v = n / 1000f64.powi(i as i32);
    if i == 0 || v >= 100.0 { format!("{v:.0} {}", unit[i]) } else { format!("{v:.1} {}", unit[i]) }
}
/// Some give a date, and others how many seconds or milliseconds since 1970.
fn date(text: &str) -> String {
    match text.parse::<f64>() {
        Ok(n) if n > 0.0 => iso((if n > 1e11 { n / 1000.0 } else { n }) as i64),
        _ => text.into(),
    }
}
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, doy - (153 * mp + 2) / 5 + 1)
}
fn iso(secs: i64) -> String {
    let ((y, m, d), t) = (civil(secs.div_euclid(86_400)), secs.rem_euclid(86_400));
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", t / 3600, t / 60 % 60, t % 60)
}
fn today() -> i64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64 / 86_400)
}

fn tone(state: &str) -> &'static str {
    let t = state.to_lowercase();
    let has = |all: &[&str]| all.iter().any(|x| t.contains(x));
    if t.is_empty() { "" }
    else if has(&["fail", "error", "unhealthy", "rollback", "alarm", "degraded", "suspended", "incompatible", "timed_out", "false", "aborted"]) && t != "suspended" { "bad" }
    else if has(&["stopped", "deallocated", "disabled", "terminated", "paused", "inactive", "suspended", "deleted", "notregistered", "unregistered", "cancel", "not-opted"]) { "off" }
    else if has(&["ing", "pending", "insufficient", "in_progress", "warn"]) && !has(&["running", "existing"]) { "warn" }
    else if has(&["run", "available", "active", "ready", "succe", "enabled", "online", "complete", "ok", "true", "issued", "in-use", "registered", "healthy", "attached", "start"]) { "ok" }
    else { "" }
}

fn rows(s: &Service, answer: &Value) -> Vec<Row> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    find(answer, s.rows).into_iter().map(|v| {
        let mut vars: Map<String, Value> = s.vars.iter().map(|(k, p)| (k.to_string(), json!(text_at(v, p)))).collect();
        let created = vars.remove("created").map(|c| date(c.as_str().unwrap_or_default())).unwrap_or_default();
        let get = |k: &str| vars.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
        let (name, mut key) = (get("name"), get("id"));
        let n = seen.entry(key.clone()).or_default();
        *n += 1;
        if *n > 1 { key = format!("{key}\n{n}"); }
        let mut secret = Map::new();
        let cells: Vec<String> = s.cols.iter().map(|(kind, title, path)| {
            let t = text_at(v, path);
            match kind {
                '%' => t.parse::<f64>().map(bytes).unwrap_or(t),
                '@' if !t.is_empty() => format!("@{}", date(&t)),
                '#' => t.parse::<f64>().map(|f| if f.fract() == 0.0 { format!("{f:.0}") } else { format!("{f:.2}") }).unwrap_or(t),
                _ if *title == "Estado" && matches!(t.as_str(), "True" | "False" | "Unknown") => (match t.as_str() { "True" => "Ready", "False" => "Failed", _ => "Changing" }).into(),
                '?' => { secret.insert(title.to_string(), json!(t)); "••••••".into() }
                _ => t,
            }
        }).collect();
        let state = s.cols.iter().position(|c| c.1 == "Estado").map_or("", |i| tone(&cells[i]));
        let mut more = json!({ "vars": vars });
        if !secret.is_empty() { more["secret"] = json!(secret); }
        Row { key, name, created, cells, state, more, ..Row::default() }
    }).collect()
}
pub fn columns(w: &Watch) -> Vec<(&'static str, bool)> {
    service(w.cloud, &w.service).map(|s| s.cols.iter().map(|(k, n, _)| (*n, matches!(k, '#' | '%'))).collect()).unwrap_or_default()
}

// ---------- Running ----------

/// Something wrong that has a remedy the interface can offer, as `code|message`.
fn problem(text: &str) -> Error {
    let t = text.to_lowercase();
    let has = |all: &[&str]| all.iter().any(|x| t.contains(x));
    let code = if has(&["az login", "aws login", "sso login", "aadsts", "unable to locate credentials", "expiredtoken", "token has expired", "security token included in the request is", "invalidclienttokenid", "error loading sso token", "active account selected", "gcloud auth login", "problem refreshing your current auth", "invalid_grant", "partial credentials"]) {
        "login"
    } else if has(&["specify a region", "must specify a region"]) {
        "region"
    } else if has(&["corresponding extension is installed"]) {
        "extension"
    } else if has(&["service_disabled", "has not been used in project", "it is disabled", "api is not enabled", "api [", "not enabled on project"]) {
        "api"
    } else if has(&["subscriptionnotregistered", "missingsubscriptionregistration", "not registered to use namespace"]) {
        "provider"
    } else if has(&["sessionmanagerplugin is not found"]) {
        "session-manager"
    } else if has(&["authorizationfailed", "does not have authorization", "accessdenied", "access denied", "unauthorizedoperation", "is not authorized to perform", "permission_denied", "does not have permission", "forbidden", "you do not have the required permissions"]) {
        "forbidden"
    } else if has(&["could not connect to the endpoint", "failed to establish a new connection", "name or service not known", "getaddrinfo", "network is unreachable", "deadline exceeded", "connection aborted"]) {
        "unreachable"
    } else {
        "error"
    };
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("WARNING:")).collect();
    let from = lines.len().saturating_sub(14);
    Error::Invalid(format!("{code}|{}", if lines.is_empty() { text.trim().into() } else { lines[from..].join("\n") }))
}
/// Explains why something that was running ended.
pub fn why(stderr: &str) -> String {
    problem(stderr).to_string()
}

fn program(cloud: Cloud) -> Result<PathBuf> {
    let p = cloud.program();
    tools::which(p).ok_or_else(|| Error::Invalid(format!("missing-{p}|Hace falta {p}, que no está instalado en la máquina donde se ejecuta el IDE.")))
}
const ENV: &[(&str, &str)] = &[
    ("AZURE_CORE_NO_COLOR", "true"), ("AZURE_CORE_ONLY_SHOW_ERRORS", "true"), ("AZURE_EXTENSION_USE_DYNAMIC_INSTALL", "no"),
    ("AWS_PAGER", ""), ("AWS_CLI_AUTO_PROMPT", "off"),
    ("CLOUDSDK_CORE_DISABLE_PROMPTS", "1"), ("CLOUDSDK_SURVEY_DISABLE_PROMPTS", "1"), ("CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK", "1"),
    ("PYTHONIOENCODING", "utf-8"),
];
fn command(cloud: Cloud, args: &[String]) -> Result<Command> {
    let mut c = crate::command(program(cloud)?);
    c.args(args).envs(ENV.iter().copied());
    Ok(c)
}
const READ: Duration = Duration::from_secs(120);
/// Many changes only end when they are done.
const CHANGE: Duration = Duration::from_secs(1200);

fn read(cloud: Cloud, args: &[&str]) -> Result<Value> {
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    Ok(parsed(&cli::output(command(cloud, &args)?, None, READ, problem)?))
}
fn parsed(out: &str) -> Value {
    let t = out.trim();
    if t.is_empty() { Value::Null } else { serde_json::from_str(t).unwrap_or_else(|_| json!(out)) }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    /// As `aws:profile`.
    read_only: Vec<String>,
    regions: BTreeMap<String, String>,
}
fn saved(config: &Config) -> Saved {
    fs::read(config.dir().join("cloud.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
fn save(config: &Config, s: &Saved) -> Result<()> {
    Ok(fs::write(config.dir().join("cloud.json"), serde_json::to_vec_pretty(s).map_err(std::io::Error::from)?)?)
}

/// A file only for this user, deleted when it is no longer needed. A secret in the command line would be seen by everyone in the machine.
struct Private(PathBuf);
impl Private {
    fn new(config: &Config, text: &str) -> Result<Private> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = config.dir().join("private");
        fs::create_dir_all(&dir)?;
        // What was left by an IDE that did not end well.
        for e in fs::read_dir(&dir)?.flatten() {
            if e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|t| t > Duration::from_secs(86_400))) { let _ = fs::remove_file(e.path()); }
        }
        let file = Private(dir.join(format!("{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))));
        crate::k8s::private(&file.0, text.as_bytes())?;
        Ok(file)
    }
}
impl Drop for Private {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Where and with what a command is run.
#[derive(Clone, Debug, Deserialize)]
pub struct Target {
    pub cloud: Cloud,
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    region: String,
}
impl Target {
    pub fn key(&self) -> String {
        format!("{}:{}", self.cloud.id(), self.account)
    }
    fn region(&self, config: &Config) -> String {
        if self.region.is_empty() { saved(config).regions.get(&self.key()).cloned().or_else(|| profiles().into_iter().find(|p| p.name == self.account).map(|p| p.region)).unwrap_or_default() } else { self.region.clone() }
    }
    /// The words that say which account, and with `json` how to answer.
    fn tail(&self, config: &Config, args: &[String], json: bool) -> Result<Vec<String>> {
        let account = plain(&self.account)?;
        let mut out: Vec<String> = Vec::new();
        let own = |f: &[&str]| args.iter().any(|a| f.iter().any(|f| a == f || a.starts_with(&format!("{f}="))));
        match self.cloud {
            Azure => {
                if json && !own(&["-o", "--output"]) { out.extend(["-o".into(), "json".into()]); }
                // The directory is of the whole organisation.
                if !account.is_empty() && args.first().is_none_or(|a| a != "ad") && !own(&["--subscription"]) { out.extend(["--subscription".into(), account.into()]); }
            }
            Aws => {
                if json { out.extend(["--output".into(), "json".into()]); }
                out.extend(["--no-cli-pager".into(), "--color".into(), "off".into()]);
                if !account.is_empty() { out.push(format!("--profile={account}")); }
                let region = self.region(config);
                if !region.is_empty() && !own(&["--region"]) { out.push(format!("--region={}", plain(&region)?)); }
            }
            Google => {
                let texts = args.iter().any(|a| matches!(a.as_str(), "log" | "logs" | "get-serial-port-output"));
                if json && !texts && !own(&["--format"]) { out.push("--format=json".into()); }
                if !account.is_empty() { out.push(format!("--project={account}")); }
                out.push("--quiet".into());
            }
        }
        Ok(out)
    }
}
/// The number of the account of a profile.
fn number(t: &Target) -> Result<String> {
    static KNOWN: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Mutex::default);
    #[cfg(test)]
    KNOWN.lock().unwrap().entry("cuenta".into()).or_insert("123456789012".into());
    if let Some(n) = KNOWN.lock().unwrap().get(&t.account) {
        return Ok(n.clone());
    }
    let mut args = vec!["sts".to_string(), "get-caller-identity".into(), "--output=json".into()];
    if !t.account.is_empty() { args.push(format!("--profile={}", plain(&t.account)?)); }
    let n = said(&parsed(&cli::output(command(Aws, &args)?, None, READ, problem)?)["Account"]);
    KNOWN.lock().unwrap().insert(t.account.clone(), n.clone());
    Ok(n)
}

/// What starts a word may not be taken for an option.
fn plain(s: &str) -> Result<&str> {
    if s.starts_with('-') || s.contains('\0') { invalid(format!("error|Valor no válido: {s}")) } else { Ok(s) }
}

/// What a command needs, given by the interface.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Given {
    vars: Value,
    params: HashMap<String, Value>,
    /// The folder of the project, for files that come and go.
    project: String,
}

struct Ready {
    args: Vec<String>,
    /// How it is shown, with neither its secrets nor what goes in all of them.
    shown: Vec<String>,
    files: Vec<Private>,
    out: Option<Private>,
}
fn ready(config: &Config, t: &Target, c: &Template, g: &Given) -> Result<Ready> {
    let var = |name: &str| -> Result<String> {
        Ok(match name {
            "account" => t.account.clone(),
            "number" => number(t)?,
            "month" => { let (y, m, _) = civil(today()); format!("{y:04}-{m:02}-01") }
            "tomorrow" => { let (y, m, d) = civil(today() + 1); format!("{y:04}-{m:02}-{d:02}") }
            "project" => g.project.trim_end_matches(['/', '\\']).to_string(),
            "base" => last(said(&g.vars["name"]).as_str()).to_string(),
            // Of the account, unless the thing has its own.
            "region" if t.cloud == Aws => t.region(config),
            _ => {
                let v = name.split('.').try_fold(&g.vars, |v, k| v.get(k)).map(said).unwrap_or_default();
                if v.is_empty() { return invalid(format!("error|No se sabe qué es {{{name}}}")); }
                v
            }
        })
    };
    // Names of variables inside what is proposed, such as {project}.
    let proposed = |text: &str| -> Result<String> {
        let mut out = String::new();
        for (w, _) in Template::new(&text.replace(['<', ' '], "\0")).0 { for p in w { match p { Part::Text(t) => out.push_str(&t.replace('\0', " ")), Part::Var(v) => out.push_str(&var(&v)?), Part::Ask(_) => {} } } }
        Ok(out)
    };
    let given = |p: &Param| -> Result<Vec<String>> {
        let v = match g.params.get(&p.label) {
            Some(Value::Array(a)) => a.iter().map(said).collect(),
            Some(v) => vec![said(v)],
            None => vec![proposed(p.value.as_deref().unwrap_or_default())?],
        };
        Ok(v.into_iter().map(|x| if p.secret { x } else { x.trim().to_string() }).filter(|x| !x.is_empty()).collect())
    };
    let mut r = Ready { args: vec![], shown: vec![], files: vec![], out: None };
    let empty: Vec<usize> = c.0.iter().filter(|(_, g)| *g > 0).filter_map(|(w, group)| w.iter().any(|p| matches!(p, Part::Ask(a) if given(a).is_ok_and(|v| v.is_empty()))).then_some(*group)).collect();
    for (word, group) in &c.0 {
        if *group > 0 && empty.contains(group) { continue; }
        // One word for each value, when there may be several.
        let mut all = vec![String::new()];
        let mut secret = false;
        for part in word {
            match part {
                Part::Text(x) => all.iter_mut().for_each(|w| w.push_str(x)),
                Part::Var(v) if v == "out" => {
                    let f = Private::new(config, "")?;
                    all.iter_mut().for_each(|w| w.push_str(&f.0.to_string_lossy()));
                    r.out = Some(f);
                }
                Part::Var(v) => { let v = var(v)?; for w in &mut all { if w.is_empty() { plain(&v)?; } w.push_str(&v); } }
                Part::Ask(p) => {
                    let v = given(p)?;
                    secret |= p.secret;
                    if v.is_empty() && !p.free { return invalid(format!("Falta: {}", p.label)); }
                    if v.len() > 1 && p.many { all = all.iter().flat_map(|w| v.iter().map(move |v| format!("{w}{v}"))).collect(); }
                    else { let v = v.first().cloned().unwrap_or_default(); all.iter_mut().for_each(|w| w.push_str(&v)); }
                }
            }
        }
        let asked = matches!(word.first(), Some(Part::Ask(_)));
        for w in all {
            if asked { plain(&w)?; }
            if w.is_empty() { continue; }
            if secret {
                let head = match word.first() { Some(Part::Text(t)) if t.starts_with("--") => t.as_str(), _ => "" };
                let f = Private::new(config, &w[head.len()..])?;
                r.args.push(format!("{head}{}{}", match t.cloud { Azure => "@", Aws => "file://", Google => "" }, f.0.display()));
                r.shown.push(format!("{head}••••••"));
                r.files.push(f);
            } else {
                r.shown.push(if w.is_empty() || w.contains([' ', '"', '\'', '{', '*', '&', '|']) { format!("'{}'", w.replace('\'', "'\\''")) } else { w.clone() });
                r.args.push(w);
            }
        }
    }
    Ok(r)
}

/// A list to be looked at.
#[derive(Clone, Debug, Deserialize)]
pub struct Watch {
    pub cloud: Cloud,
    #[serde(default)]
    account: String,
    pub service: String,
    /// In JSON, as this comes in an address.
    #[serde(default)]
    given: String,
}
impl Watch {
    pub fn target(&self) -> Target {
        Target { cloud: self.cloud, account: self.account.clone(), region: String::new() }
    }
    pub fn dear(&self) -> bool {
        service(self.cloud, &self.service).is_ok_and(|s| s.dear)
    }
}
pub fn list(config: &Config, w: &Watch) -> Result<Vec<Row>> {
    let s = service(w.cloud, &w.service)?;
    let t = w.target();
    let given: Given = serde_json::from_str(&w.given).unwrap_or_default();
    let r = ready(config, &t, &s.list, &given)?;
    let args = [r.args.clone(), t.tail(config, &r.args, true)?].concat();
    let all = parsed(&cli::output(command(w.cloud, &args)?, None, READ, problem)?);
    Ok(rows(s, &all))
}

/// The log of something.
#[derive(Clone, Debug, Deserialize)]
pub struct Follow {
    cloud: Cloud,
    #[serde(default)]
    account: String,
    service: String,
    act: usize,
    #[serde(default)]
    given: String,
}
impl Follow {
    pub fn command(&self, config: &Config) -> Result<Command> {
        let t = Target { cloud: self.cloud, account: self.account.clone(), region: String::new() };
        let act = service(self.cloud, &self.service)?.acts.get(self.act).filter(|a| a.does == Does::Follow);
        let Some(act) = act else { return invalid("error|No tiene logs") };
        let r = ready(config, &t, &act.command, &serde_json::from_str(&self.given).unwrap_or_default())?;
        command(self.cloud, &[r.args.clone(), t.tail(config, &r.args, false)?].concat())
    }
}

// ---------- Accounts ----------

#[derive(Clone, Debug, Default, PartialEq)]
struct Profile { name: String, region: String, detail: String }
fn aws_file(var: &str, name: &str) -> PathBuf {
    std::env::var_os(var).map_or_else(|| dirs::home_dir().unwrap_or_default().join(".aws").join(name), PathBuf::from)
}
/// Only names and regions are taken; the program reads the keys.
fn profiles() -> Vec<Profile> {
    let read = |p: PathBuf| fs::read_to_string(p).unwrap_or_default();
    let mut all = profiles_in(&read(aws_file("AWS_CONFIG_FILE", "config")), &read(aws_file("AWS_SHARED_CREDENTIALS_FILE", "credentials")));
    if !all.iter().any(|p| p.name == "default") && std::env::var_os("AWS_ACCESS_KEY_ID").is_some() {
        all.insert(0, Profile { region: std::env::var("AWS_REGION").or_else(|_| std::env::var("AWS_DEFAULT_REGION")).unwrap_or_default(), detail: "Del entorno".into(), ..Profile::default() });
    }
    all
}
fn profiles_in(config: &str, credentials: &str) -> Vec<Profile> {
    let mut out: Vec<Profile> = Vec::new();
    for (text, own) in [(config, true), (credentials, false)] {
        let mut at: Option<usize> = None;
        for l in text.lines().map(str::trim) {
            if let Some(name) = l.strip_prefix('[').and_then(|l| l.split(']').next()) {
                let name = name.trim();
                let name = if !own || name == "default" { Some(name) } else { name.strip_prefix("profile ").map(str::trim) };
                at = name.map(|n| out.iter().position(|p| p.name == n).unwrap_or_else(|| { out.push(Profile { name: n.into(), ..Profile::default() }); out.len() - 1 }));
            } else if let (Some(i), Some((k, v))) = (at, l.split_once('=')) {
                match k.trim() {
                    "region" => out[i].region = v.trim().into(),
                    "sso_account_id" => out[i].detail = v.trim().into(),
                    "role_arn" => out[i].detail = last(v.trim()).into(),
                    _ => {}
                }
            }
        }
    }
    out
}

#[derive(Debug, Default, Serialize)]
struct Account {
    id: String,
    name: String,
    detail: String,
    region: String,
    /// The one that is used when none is said.
    current: bool,
    off: bool,
    read_only: bool,
}

fn accounts(config: &Config, cloud: Cloud) -> Result<Value> {
    program(cloud)?;
    let s = saved(config);
    let mut users: Vec<Value> = vec![];
    let mut all: Vec<Account> = match cloud {
        Azure => {
            let v = read(Azure, &["account", "list", "--all", "-o", "json"])?;
            let list = v.as_array().cloned().unwrap_or_default();
            for a in &list {
                let u = json!({ "name": a["user"]["name"], "current": a["isDefault"] });
                if !users.iter().any(|x| x["name"] == u["name"]) { users.push(u); }
            }
            list.iter().map(|a| Account { id: said(&a["id"]), name: said(&a["name"]), detail: format!("{}\nDirectorio: {}", said(&a["user"]["name"]), text_at(a, "tenantDisplayName|tenantDefaultDomain|tenantId")), current: a["isDefault"] == true, off: a["state"] != "Enabled", ..Account::default() }).collect()
        }
        Aws => profiles().into_iter().map(|p| Account { id: p.name.clone(), current: p.name == std::env::var("AWS_PROFILE").unwrap_or_else(|_| "default".into()), name: if p.name.is_empty() { "Del entorno".into() } else { p.name }, detail: p.detail, region: p.region, ..Account::default() }).collect(),
        Google => {
            users = read(Google, &["auth", "list", "--format=json"])?.as_array().into_iter().flatten().map(|a| json!({ "name": a["account"], "current": a["status"] == "ACTIVE" })).collect();
            if users.is_empty() { vec![] } else {
                let now = said(&read(Google, &["config", "get", "project", "--format=json", "--quiet"]).unwrap_or_default());
                let list = read(Google, &["projects", "list", "--format=json", "--quiet"])?;
                list.as_array().into_iter().flatten().map(|p| Account { id: said(&p["projectId"]), name: said(&p["name"]), detail: said(&p["projectId"]), current: said(&p["projectId"]) == now, off: p["lifecycleState"] != "ACTIVE", ..Account::default() }).collect()
            }
        }
    };
    for a in &mut all {
        let key = format!("{}:{}", cloud.id(), a.id);
        a.read_only = s.read_only.contains(&key);
        if let Some(r) = s.regions.get(&key) { a.region = r.clone(); }
    }
    Ok(json!({ "accounts": all, "users": users }))
}

// ---------- What the interface asks ----------

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Ask {
    /// Everything that can be seen and done, which does not depend on the account.
    Services { cloud: Cloud },
    Accounts { cloud: Cloud },
    ReadOnly { #[serde(flatten)] to: Target, on: bool },
    /// Makes this account the usual one for its program too.
    Use { #[serde(flatten)] to: Target },
    User { cloud: Cloud, name: String },
    SetRegion { #[serde(flatten)] to: Target, name: String },
    Run { #[serde(flatten)] to: Target, service: String, act: usize, #[serde(flatten)] given: Given },
    /// The command as it would be written, to show it before.
    Plan { #[serde(flatten)] to: Target, service: String, act: usize, #[serde(flatten)] given: Given },
    /// Anything else its program can do.
    Free { #[serde(flatten)] to: Target, text: String },
    Terminal { #[serde(flatten)] to: Target, #[serde(flatten)] what: Terminal },
}
#[derive(Debug, Deserialize)]
#[serde(tag = "what", rename_all = "snake_case")]
pub enum Terminal {
    Act { service: String, act: usize, #[serde(flatten)] given: Given },
    /// With a code for the browser of another machine, unless `here`.
    SignIn { #[serde(default)] here: bool, #[serde(default)] tenant: String },
    SignOut,
    /// A profile of AWS: `keys`, `sso` or `login`.
    Profile { name: String, how: String },
    /// Turns on an API of Google or a provider of Azure.
    Enable { name: String },
    Shell,
}

impl Ask {
    /// The account whose things this may change.
    pub fn changes(&self) -> Option<String> {
        match self {
            Ask::Run { to, service: s, act, .. } => service(to.cloud, s).ok()?.acts.get(*act).filter(|a| !a.does.reads()).map(|_| to.key()),
            Ask::Free { to, .. } => Some(to.key()),
            _ => None,
        }
    }
}

pub fn is_read_only(config: &Config, t: &Target) -> bool {
    saved(config).read_only.contains(&t.key())
}
/// Anything that its program can do, without looking at whether it may.
pub fn free(config: &Config, to: &Target, text: &str) -> Result<Value> {
    let mut args = split(text.trim());
    if args.first().is_some_and(|a| a == to.cloud.program()) { args.remove(0); }
    if args.is_empty() { return invalid("Escribe una orden"); }
    let tail = to.tail(config, &args, true)?;
    args.extend(tail);
    Ok(parsed(&cli::output(command(to.cloud, &args)?, None, CHANGE, problem)?))
}

pub fn ask(config: &Config, q: Ask) -> Result<Value> {
    let writable = |t: &Target| if saved(config).read_only.contains(&t.key()) { invalid("error|Esta cuenta está en solo lectura en el IDE.") } else { Ok(()) };
    let act_of = |t: &Target, s: &str, act: usize| -> Result<&'static Act> {
        let a = service(t.cloud, s)?.acts.get(act).ok_or_else(|| Error::Invalid("error|Acción desconocida".into()))?;
        if !a.does.reads() { writable(t)?; }
        Ok(a)
    };
    match q {
        Ask::Services { cloud } => Ok(json!(services(cloud))),
        Ask::Accounts { cloud } => accounts(config, cloud),
        Ask::ReadOnly { to, on } => {
            let mut s = saved(config);
            s.read_only.retain(|x| *x != to.key());
            if on { s.read_only.push(to.key()); }
            save(config, &s)?;
            accounts(config, to.cloud)
        }
        Ask::Use { to } => {
            match to.cloud {
                Azure => read(Azure, &["account", "set", "--subscription", plain(&to.account)?])?,
                Google => read(Google, &["config", "set", "project", plain(&to.account)?, "--quiet"])?,
                Aws => return invalid("error|En AWS la cuenta de siempre es el perfil default"),
            };
            accounts(config, to.cloud)
        }
        Ask::User { cloud, name } => {
            if cloud != Google { return invalid("error|Solo en Google Cloud"); }
            read(Google, &["config", "set", "account", plain(&name)?, "--quiet"])?;
            accounts(config, cloud)
        }
        Ask::SetRegion { to, name } => {
            let name = name.trim();
            if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') || name.starts_with('-') { return invalid("error|Región no válida"); }
            let mut s = saved(config);
            if name.is_empty() { s.regions.remove(&to.key()); } else { s.regions.insert(to.key(), name.into()); }
            save(config, &s)?;
            accounts(config, to.cloud)
        }
        Ask::Plan { to, service, act, given } => {
            let r = ready(config, &to, &act_of(&to, &service, act)?.command, &given)?;
            Ok(json!(format!("{} {}", to.cloud.program(), r.shown.join(" "))))
        }
        Ask::Run { to, service, act, given } => {
            let a = act_of(&to, &service, act)?;
            if matches!(a.does, Does::Term | Does::Follow) { return invalid("error|Hace falta un terminal"); }
            let r = ready(config, &to, &a.command, &given)?;
            let args = [r.args.clone(), to.tail(config, &r.args, true)?].concat();
            let out = cli::output(command(to.cloud, &args)?, None, if a.does.reads() { READ } else { CHANGE }, problem)?;
            // A secret as it is: 1e5 is not a number here.
            if a.does == Does::Hidden && to.cloud == Google { return Ok(json!(out.strip_suffix('\n').unwrap_or(&out))); }
            // What it wrote apart goes before what the program says about it.
            let more = r.out.as_ref().map(|f| fs::read_to_string(&f.0).unwrap_or_default()).filter(|t| !t.is_empty());
            Ok(match more { Some(t) => json!(format!("{t}\n\n{out}")), None => parsed(&out) })
        }
        Ask::Free { to, text } => {
            writable(&to)?;
            free(config, &to, &text)
        }
        Ask::Terminal { to, what } => terminal(config, &to, what, writable, act_of),
    }
}

fn terminal(config: &Config, to: &Target, what: Terminal, writable: impl Fn(&Target) -> Result<()>, act_of: impl Fn(&Target, &str, usize) -> Result<&'static Act>) -> Result<Value> {
    let run = |args: &[&str]| -> Result<Value> {
        let argv: Vec<String> = std::iter::once(program(to.cloud)?.to_string_lossy().into_owned()).chain(args.iter().map(|a| a.to_string())).collect();
        Ok(json!({ "argv": argv }))
    };
    let profile = format!("--profile={}", plain(&to.account)?);
    let account = to.account.as_str();
    match (what, to.cloud) {
        (Terminal::Act { service, act, given }, _) => {
            let a = act_of(to, &service, act)?;
            if a.does != Does::Term { return invalid("error|No es para un terminal"); }
            let r = ready(config, to, &a.command, &given)?;
            let tail = to.tail(config, &r.args, false)?;
            run(&r.args.iter().chain(&tail).filter(|a| *a != "--quiet").map(String::as_str).collect::<Vec<_>>())
        }
        (Terminal::SignIn { here, tenant }, Azure) => {
            let mut a = vec!["login"];
            if !here { a.push("--use-device-code"); }
            if !tenant.trim().is_empty() { a.extend(["--tenant", plain(tenant.trim())?]); }
            run(&a)
        }
        (Terminal::SignIn { here, .. }, Google) => run(if here { &["auth", "login"] } else { &["auth", "login", "--no-launch-browser"] }),
        (Terminal::SignIn { here, .. }, Aws) => {
            // Each profile signs in as it was made.
            let sso = profile_uses(&to.account, "sso_");
            run(&match (sso, here) { (true, true) => vec!["sso", "login", &profile], (true, false) => vec!["sso", "login", "--use-device-code", &profile], (false, true) => vec!["login", &profile], (false, false) => vec!["login", "--remote", &profile] })
        }
        (Terminal::SignOut, Azure) => run(&["logout"]),
        (Terminal::SignOut, Aws) => run(if profile_uses(&to.account, "sso_") { &["sso", "logout"] } else { &["logout"] }).map(|mut v| { if v["argv"][1] == "logout" { v["argv"].as_array_mut().unwrap().push(json!(profile)); } v }),
        (Terminal::SignOut, Google) => run(&["auth", "revoke"]),
        (Terminal::Profile { name, how }, Aws) => {
            let name = name.trim();
            if name.is_empty() || name.starts_with('-') || !name.chars().all(|c| c.is_alphanumeric() || "-_.@".contains(c)) { return invalid("El nombre solo puede llevar letras, números, puntos y guiones"); }
            let p = format!("--profile={name}");
            run(&match how.as_str() { "sso" => vec!["configure", "sso", "--use-device-code", &p], "login" => vec!["login", "--remote", &p], _ => vec!["configure", &p] })
        }
        (Terminal::Enable { name }, Azure) => { writable(to)?; run(&["provider", "register", "--wait", "-n", plain(&name)?, "--subscription", account]) }
        (Terminal::Enable { name }, Google) => { writable(to)?; run(&["services", "enable", plain(&name)?, &format!("--project={account}")]) }
        (Terminal::Shell, Aws) => {
            let region = to.region(config);
            let mut env = Map::new();
            if !account.is_empty() { env.insert("AWS_PROFILE".into(), json!(account)); }
            if !region.is_empty() { env.insert("AWS_REGION".into(), json!(region)); }
            Ok(json!({ "env": env }))
        }
        (Terminal::Shell, Google) => Ok(json!({ "env": { "CLOUDSDK_CORE_PROJECT": account } })),
        (Terminal::Shell, Azure) => Ok(json!({})),
        _ => invalid("error|No se puede hacer aquí"),
    }
}
/// Whether the settings of a profile have something that starts so.
fn profile_uses(profile: &str, key: &str) -> bool {
    let text = fs::read_to_string(aws_file("AWS_CONFIG_FILE", "config")).unwrap_or_default();
    let head = if profile == "default" { "[default]".into() } else { format!("[profile {profile}]") };
    text.lines().map(str::trim).skip_while(|l| *l != head).skip(1).take_while(|l| !l.starts_with('[')).any(|l| l.starts_with(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filled(cloud: Cloud, s: &Service, t: &Template, config: &Config) -> Vec<String> {
        // As the interface would: the row, its parent and what the user writes.
        let mut vars = json!({});
        let mut at = Some(s);
        let mut chain = vec![];
        while let Some(x) = at {
            chain.push(x);
            at = (!x.up.is_empty()).then(|| service(cloud, x.up).unwrap());
        }
        for x in chain.into_iter().rev() {
            let mut own: Map<String, Value> = x.vars.iter().map(|(k, _)| (k.to_string(), json!(format!("v{k}")))).collect();
            own.insert("up".into(), vars);
            vars = json!(own);
        }
        if std::ptr::eq(t, &s.list) { vars = json!({ "up": vars["up"] }); }
        let params = t.params().into_iter().map(|p| (p.label.clone(), if p.many { json!(["uno", "dos"]) } else { json!(p.value.filter(|v| !v.is_empty() && !v.contains('{')).unwrap_or_else(|| "1".into())) })).collect();
        ready(config, &Target { cloud, account: "cuenta".into(), region: "eu-west-1".into() }, t, &Given { vars, params, project: "/p".into() }).unwrap_or_else(|e| panic!("{} {}: {e}", s.id, cloud.id())).args
    }

    #[test]
    fn tables_make_sense() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config::at(dir.path().into()).unwrap();
        for cloud in [Azure, Aws, Google] {
            let all = services(cloud);
            for s in all {
                assert_eq!(all.iter().filter(|x| x.id == s.id).count(), 1, "{}", s.id);
                assert!(s.vars.iter().any(|v| v.0 == "name") && s.vars.iter().any(|v| v.0 == "id"), "{}", s.id);
                for a in &s.acts {
                    assert!(!a.command.0.is_empty(), "{} {}", s.id, a.label);
                    assert!(!(matches!(a.does, Does::Term | Does::Follow) && a.params.iter().any(|p| p.secret)), "{} {}", s.id, a.label);
                }
            }
        }
        let mut out = String::new();
        for cloud in [Azure, Aws, Google] {
            for s in services(cloud) {
                for (what, t) in std::iter::once(("list".to_string(), &s.list)).chain(s.acts.iter().map(|a| (a.label.clone(), &a.command))) {
                    out += &format!("{}\n", json!([cloud.id(), s.id, what, filled(cloud, s, t, &config)]));
                }
            }
        }
        // To check them against the real programs.
        if let Ok(to) = std::env::var("AIDE_CLOUD_DUMP") { fs::write(to, out).unwrap(); }
    }

    #[test]
    fn commands_are_filled() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config::at(dir.path().into()).unwrap();
        let t = Target { cloud: Azure, account: "s1".into(), region: String::new() };
        let go = |c: &str, vars: Value, params: Value| ready(&config, &t, &Template::new(c), &Given { vars, params: serde_json::from_value(params).unwrap(), project: "/mi proyecto/".into() });
        let r = go("x list -g {up.name} [--prefix <Empieza por>] --tags <T?a=b+> --body '{\"a\":[1]}' T=[{K=<N=z>}]", json!({ "up": { "name": "g" } }), json!({ "T": ["a=1", "b=2"] })).unwrap();
        assert_eq!(r.args, ["x", "list", "-g", "g", "--tags", "a=1", "b=2", "--body", "{\"a\":[1]}", "T=[{K=z}]"]);
        assert_eq!(go("x [--prefix <P>] {name}", json!({ "name": "n" }), json!({ "P": "q" })).unwrap().args, ["x", "--prefix", "q", "n"]);
        assert_eq!(go("cp {name} <Guardar en={project}/{base}>", json!({ "name": "a/b c.txt" }), json!({})).unwrap().args, ["cp", "a/b c.txt", "/mi proyecto/b c.txt"]);
        // Nothing given can become an option, and what is missing is said.
        assert!(go("x <N>", json!({}), json!({ "N": "--yes" })).is_err() && go("x {name}", json!({ "name": "-rf" }), json!({})).is_err() && go("x <N>", json!({}), json!({ "N": " " })).is_err() && go("x {name}", json!({}), json!({})).is_err());
        // Secrets go in a file that is only there meanwhile.
        let r = go("set --value <!Valor>", json!({}), json!({ "Valor": " s3cr " })).unwrap();
        let file = PathBuf::from(r.args[2].strip_prefix('@').unwrap());
        assert!(fs::read_to_string(&file).unwrap() == " s3cr " && !r.shown.join(" ").contains("s3cr"));
        drop(r);
        assert!(!file.exists());
        let r = go("set --settings {name}=<!Valor>", json!({ "name": "K" }), json!({ "Valor": "v" })).unwrap();
        assert_eq!(fs::read_to_string(r.args[2].strip_prefix('@').unwrap()).unwrap(), "K=v");
    }

    #[test]
    fn answers_become_rows() {
        let v = json!({ "Reservations": [{ "Instances": [{ "InstanceId": "i-1", "State": { "Name": "running" }, "Tags": [{ "Key": "Name", "Value": "web" }], "LaunchTime": "2026-01-02T03:04:05+00:00" }] }, { "Instances": [{ "InstanceId": "i-2", "State": { "Name": "stopped" } }] }] });
        let r = rows(service(Aws, "ec2").unwrap(), &v);
        assert_eq!((r[0].name.as_str(), r[0].key.as_str(), r[0].state, r[0].cells[0].as_str()), ("web", "i-1", "ok", "running"));
        assert_eq!((r[1].name.as_str(), r[1].state, r[1].created.as_str()), ("i-2", "off", ""));
        let r = rows(service(Google, "run").unwrap(), &json!([{ "metadata": { "name": "api", "labels": { "cloud.googleapis.com/location": "europe-west1" } }, "status": { "conditions": [{ "status": "True" }] } }]));
        assert_eq!((r[0].more["vars"]["region"].as_str(), r[0].state), (Some("europe-west1"), "ok"));
        assert_eq!(text_at(&json!({ "name": "projects/p/locations/eu/repositories/r" }), "name:-3"), "eu");
        assert_eq!(text_at(&json!(["a/b", "c/d"]), "@~"), "b, d");
        let r = rows(service(Azure, "kvsecret").unwrap(), &json!([{ "id": "https://c.vault.azure.net/secrets/bd", "attributes": { "enabled": true, "expires": "2027-06-01T00:00:00+00:00" } }]));
        assert_eq!((r[0].name.as_str(), &r[0].cells[..]), ("bd", &["Sí".to_string(), String::new(), "@2027-06-01T00:00:00+00:00".into()][..]));
        let r = rows(service(Azure, "webset").unwrap(), &json!([{ "name": "K", "value": "secreto" }]));
        assert!(r[0].cells[0] == "••••••" && r[0].more["secret"]["Valor"] == "secreto");
        assert_eq!(rows(service(Azure, "cost").unwrap(), &json!({ "properties": { "rows": [[1.239, "Storage", "EUR"]] } }))[0].cells, ["1.24", "EUR"]);
        assert_eq!((iso(1_798_761_600).as_str(), date("1767323045000").as_str(), bytes(12_345_678.0).as_str()), ("2027-01-01T00:00:00Z", "2026-01-02T03:04:05Z", "12.3 MB"));
        assert_eq!(["VM running", "VM deallocated", "Failed", "Creating", "CREATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE", "RUNNABLE", "TERMINATED"].map(tone), ["ok", "off", "bad", "warn", "ok", "bad", "ok", "off"]);
    }

    #[test]
    fn profiles_and_errors() {
        let p = profiles_in("[default]\nregion = eu-west-1\n[profile pro]\nsso_account_id=123\nregion=us-east-1\n[sso-session x]\nregion=zz\n", "[default]\naws_secret_access_key = no\n[viejo]\n");
        assert_eq!(p.iter().map(|p| (p.name.as_str(), p.region.as_str(), p.detail.as_str())).collect::<Vec<_>>(), [("default", "eu-west-1", ""), ("pro", "us-east-1", "123"), ("viejo", "", "")]);
        for (t, code) in [("ERROR: Please run 'az login' to setup account.", "login"), ("An error occurred (UnauthorizedOperation) when calling", "forbidden"), ("aws: [ERROR]: You must specify a region.", "region"), ("ERROR: (gcloud.x) PERMISSION_DENIED: Cloud Run Admin API has not been used in project 1 before or it is disabled. reason: SERVICE_DISABLED", "api"), ("algo", "error")] {
            assert!(why(t).starts_with(&format!("{code}|")), "{t} {}", why(t));
        }
    }

    #[test]
    fn read_only_is_respected() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config::at(dir.path().into()).unwrap();
        fs::write(dir.path().join("cloud.json"), r#"{"read_only":["azure:s"]}"#).unwrap();
        for s in services(Azure) {
            for (i, a) in s.acts.iter().enumerate().filter(|(_, a)| !a.does.reads()) {
                let q = |op: &str, what: &str| serde_json::from_value::<Ask>(json!({ "op": op, "what": what, "cloud": "azure", "account": "s", "service": s.id, "act": i })).unwrap();
                let e = ask(&config, if a.does == Does::Term { q("terminal", "act") } else { q("run", "") }).unwrap_err().to_string();
                assert!(e.contains("solo lectura"), "{} {} {e}", s.id, a.label);
            }
        }
        assert!(ask(&config, Ask::Free { to: Target { cloud: Azure, account: "s".into(), region: String::new() }, text: "group list".into() }).unwrap_err().to_string().contains("solo lectura"));
    }
}
