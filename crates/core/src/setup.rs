//! How a project is started, told by an AI: what it is shown of the project, and what is taken from its answer.

use crate::{git, project, python, resolve, run, run::RunConfig, run_types, search, Result};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::{collections::BTreeMap, fs, io::Read, path::Path, sync::OnceLock};

/// Names of files that say how a project works, the most telling first.
const TELLING: &[&str] = &[
    "ai-ide.md", "claude.md", "agents.md", "readme.md", "readme.rst", "readme.txt", "readme", "package.json", "pyproject.toml", "requirements.txt", "setup.py", "pipfile", "environment.yml", "manage.py", "main.py", "app.py", "wsgi.py", "asgi.py",
    "procfile", "makefile", "justfile", "taskfile.yml", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "dockerfile", ".env.example", ".env.sample", ".python-version", ".nvmrc", ".tool-versions",
    "pom.xml", "build.gradle", "build.gradle.kts", "application.yml", "application.properties", "cargo.toml", "go.mod", "composer.json", "gemfile", "mix.exs", "pubspec.yaml", "vite.config.ts", "vite.config.js", "next.config.js", "angular.json", "launch.json", "tasks.json",
    "server.js", "index.js", "server.ts", "main.go", "program.cs", "launchsettings.json",
];
const EACH: usize = 5_000;
const WHOLE: usize = 70_000;

#[derive(Debug, Default, Serialize, PartialEq)]
pub struct Step {
    pub title: String,
    pub command: String,
    pub cwd: String,
}

#[derive(Debug, Default, Serialize)]
pub struct Proposal {
    pub configs: Vec<RunConfig>,
    /// What has to be done once, before the first time.
    pub steps: Vec<Step>,
    /// The Python of each folder, among those there are.
    pub pythons: BTreeMap<String, String>,
    pub notes: Vec<String>,
}

/// Passwords and keys that are written in files that are not only for them.
fn without_secrets(text: &str) -> String {
    static KEYS: OnceLock<[Regex; 2]> = OnceLock::new();
    let [named, inside] = KEYS.get_or_init(|| [
        Regex::new(r#"(?i)([\w.\-]*(?:passw|secret|token|api[_\-]?key|private[_\-]?key|credential)[\w.\-]*["']?\s*[:=]\s*["']?)[^\s"',}]+"#).expect("valid"),
        Regex::new(r"(://[^\s/:@]*:)[^\s/@]+@").expect("valid"),
    ]);
    inside.replace_all(&named.replace_all(text, "${1}***"), "${1}***@").into_owned()
}

/// What an AI needs to know to say how the project is started. Files with secrets are only named.
pub fn describe(root: &Path) -> String {
    let files = search::files(root);
    let depth = |p: &str| p.matches('/').count();
    let mut out = String::from("<files>\n");
    let mut names: Vec<&String> = files.iter().collect();
    names.sort_by_key(|p| depth(p));
    for p in names.iter().take(500) { out += p; out.push('\n'); }
    if names.len() > 500 { out += &format!("… and {} more\n", names.len() - 500); }
    out += "</files>\n";

    let mut told: Vec<(usize, usize, &String)> = names.iter().filter(|p| depth(p) <= 4 && !git::is_secret(p)).filter_map(|p| {
        let name = p.rsplit('/').next().unwrap_or(p).to_lowercase();
        Some((depth(p), TELLING.iter().position(|t| *t == name)?, *p))
    }).collect();
    told.sort();
    for (_, _, p) in told {
        if out.len() > WHOLE { break; }
        let mut text = Vec::new();
        // One more, to know whether it goes on.
        let read = fs::File::open(root.join(p)).and_then(|f| f.take(EACH as u64 + 1).read_to_end(&mut text));
        if read.is_err() || text.contains(&0) { continue; }
        let more = if text.len() > EACH { "\n[…]" } else { "" };
        text.truncate(EACH);
        out += &format!("<file path=\"{p}\">\n{}{more}\n</file>\n", without_secrets(&String::from_utf8_lossy(&text)));
    }

    out += "<detected>\n";
    for d in run_types::detected(root).iter().take(80) { out += &format!("{} in {}\n", d.type_, if d.cwd.is_empty() { "." } else { &d.cwd }); }
    out += "</detected>\n<python>\n";
    let folders = python::subprojects(root);
    if files.iter().any(|f| f.ends_with(".py")) {
        for f in std::iter::once(String::new()).chain(folders).take(20) {
            if let Some(e) = python::current(root, &root.join(&f)) { out += &format!("folder {f:?} uses {} (Python {})\n", if e.kind == python::Kind::System { "the one of the system".into() } else { format!("{:?}", e.value) }, e.version); }
        }
        for e in python::available(root).iter().filter(|e| e.kind != python::Kind::System) { out += &format!("available: {:?} ({:?}, Python {})\n", e.value, e.kind, e.version); }
    }
    out += "</python>\n<existing>\n";
    for c in run::custom(root).iter().take(40) { out += &without_secrets(&format!("{}\n", serde_json::json!({ "name": c.name, "type": c.type_, "values": c.values, "cwd": c.cwd, "before": c.before, "env": c.env.keys().collect::<Vec<_>>() }))); }
    out + "</existing>\n"
}

/// The types of configuration there are, with their fields.
pub fn types() -> String {
    run_types::all().iter().map(|t| {
        let fields: Vec<String> = t.fields.iter().map(|f| format!("{}{}{}", f.id, if f.required { "*" } else { "" }, if f.options.is_empty() { String::new() } else { format!("{}{}", if f.kind == "select" { "=" } else { " such as " }, f.options.join("|")) })).collect();
        format!("{} ({}): {}\n", t.id, t.name, fields.join("; "))
    }).collect()
}

/// Takes from the answer only what this project and this version of the IDE can use.
pub fn read(root: &Path, said: &str) -> Result<Proposal> {
    let inside = said.find('{').zip(said.rfind('}')).filter(|(a, b)| a < b).map_or("", |(a, b)| &said[a..=b]);
    let Ok(v) = serde_json::from_str::<Value>(inside) else { return crate::invalid("La IA no ha respondido con una configuración. Vuelve a intentarlo o elige otro modelo") };
    let list = |k: &str| v[k].as_array().cloned().unwrap_or_default();
    let text = |v: &Value| match v { Value::String(s) => s.trim().to_owned(), Value::Number(_) | Value::Bool(_) => v.to_string(), _ => String::new() };
    let folder = |v: &Value| { let f = text(v); let f = f.trim_start_matches("./").trim_matches('/').to_owned(); if f == "." { String::new() } else { f } };
    let real = |f: &str| f.is_empty() || resolve(root, f).is_ok_and(|p| p.is_dir());
    let map = |v: &Value| -> BTreeMap<String, String> { v.as_object().into_iter().flatten().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.trim().to_owned(), match v { Value::Array(a) => a.iter().map(text).collect::<Vec<_>>().join("\n"), _ => text(v) })).collect() };

    let mut p = Proposal { notes: list("notes").iter().map(text).filter(|n| !n.is_empty()).take(8).collect(), ..Default::default() };
    for c in list("configs").iter().take(30) {
        let (type_, cwd) = (text(&c["type"]), folder(&c["cwd"]));
        let Some(t) = run_types::all().iter().find(|t| t.id == type_) else { continue };
        if !real(&cwd) { continue; }
        let mut values = map(&c["values"]);
        values.retain(|k, v| t.fields.iter().any(|f| f.id == *k && (f.kind != "select" || f.options.contains(v))) || (k == "open" && (v == "true" || v == "false")));
        let mut env = map(&c["env"]);
        env.retain(|k, _| !k.is_empty() && !k.contains(['=', '\0', ' ']));
        let name = text(&c["name"]);
        p.configs.push(RunConfig { name: if name.is_empty() { t.name.clone() } else { name }, type_, values, cwd, env, before: text(&c["before"]), ..Default::default() });
    }
    for s in list("steps").iter().take(12) {
        let s = Step { title: text(&s["title"]), command: text(&s["command"]), cwd: folder(&s["cwd"]) };
        if !s.command.is_empty() && real(&s.cwd) { p.steps.push(s); }
    }
    let wanted = map(&v["pythons"]);
    if !wanted.is_empty() {
        let there = python::available(root);
        let now = project::settings(root);
        for (f, value) in wanted {
            let f = if f == "." { String::new() } else { f };
            let same = if f.is_empty() { now.python == value } else { now.pythons.get(&f) == Some(&value) };
            if real(&f) && !same && there.iter().any(|e| e.value == value) && python::current(root, &root.join(&f)).is_none_or(|e| e.value != value) { p.pythons.insert(f, value); }
        }
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_the_project_without_its_secrets() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        for (f, text) in [(".env", "CLAVE=uno-secreto"), (".env.example", "DB_PASSWORD=dos-secreto\nPORT=8000"), ("package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"^7"},"apiKey": "tres-secreto"}"#), ("app.py", "DB='postgres://yo:cuatro-secreto@host/db'\n"), ("notas.txt", "cinco-secreto")] {
            fs::write(r.join(f), text).unwrap();
        }
        let d = describe(r);
        assert!(!d.contains("-secreto"), "{d}");
        assert!(d.contains("PORT=8000") && d.contains("\n.env\n") && d.contains("@host/db") && d.contains("vite in ."), "{d}");
    }

    #[test]
    fn takes_only_what_can_be_used() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        fs::create_dir(r.join("web")).unwrap();
        let p = read(r, r#"Aquí está: ```json
            {"configs":[
              {"name":"Web","type":"vite","cwd":"./web/","values":{"port":5173,"nada":"x"},"env":{"A":"1","B C":"2","N":null}},
              {"name":"Fuera","type":"vite","cwd":"../x"}, {"name":"Rara","type":"no-existe"}, {"name":"C","type":"cargo","values":{"command":"otro"}},
              {"name":"Todo","type":"compound","values":{"list":["Web","API"]}}],
             "steps":[{"title":"Instalar","command":"npm install","cwd":"web"},{"title":"","command":""}],
             "pythons":{"":"/no/existe"},"notes":["Hace falta Postgres"]}
            ```"#).unwrap();
        assert_eq!(p.configs.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["Web", "C", "Todo"]);
        assert_eq!((p.configs[0].cwd.as_str(), p.configs[0].values.len(), p.configs[0].values["port"].as_str(), p.configs[0].env.len()), ("web", 1, "5173", 1));
        assert_eq!(p.configs[2].values["list"], "Web\nAPI");
        assert!(p.configs[1].values.is_empty());
        assert_eq!((p.steps.len(), p.steps[0].cwd.as_str(), p.pythons.len(), p.notes.len()), (1, "web", 0, 1));
        assert!(read(r, "No sé").is_err());
    }
}
