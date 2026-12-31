//! The kinds of run configuration (Python, Vite, Spring Boot, pytest…): their fields, the command
//! they become, and which ones a project uses. They are data, in `run_types.json`.
//!
//! In a command, `{x}` is the value of a field, quoted; `{x*}`, as written; `{x|y}`, `y` when it is
//! empty; `{x?}`, nothing, but only goes on when it is checked. What is between `[` and `]` is left
//! out unless all the values inside are there.

use crate::{config::Config, python, resolve, run::{self, quote, Kind, RunConfig}, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{collections::{BTreeMap, HashMap, HashSet}, fs, path::{Path, PathBuf}, sync::OnceLock};

/// Where programs started to be debugged wait for the debugger. Maven and Gradle use it too.
const JAVA_DEBUG: &str = "-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5005";

#[derive(Debug, Serialize, Deserialize)]
pub struct Type {
    pub id: String,
    pub name: String,
    pub group: String,
    pub icon: String,
    pub run: Command,
    pub fields: Vec<Field>,
    /// Fields of which one has to be filled in.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub oneof: Vec<String>,
    /// Files that say a project uses this: `name`, `*.ext` or `name:regular expression`.
    #[serde(default, skip_serializing)]
    pub detect: Vec<String>,
    /// And those that say it does not.
    #[serde(default, skip_serializing)]
    pub but: Vec<String>,
    #[serde(default, skip_serializing)]
    pub env: BTreeMap<String, String>,
    /// The page it serves.
    #[serde(default)]
    pub url: Option<String>,
    /// Whether to open that page.
    #[serde(default = "yes")]
    pub open: bool,
    /// How the interface debugs it. Absent: from its command.
    #[serde(default)]
    pub debug: Option<String>,
}
fn yes() -> bool { true }

#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Command {
    One(String),
    Java { maven: String, gradle: String },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Field {
    pub id: String,
    pub label: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub value: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub hint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggest: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
    #[serde(default)]
    pub required: bool,
}

pub fn all() -> &'static [Type] {
    static ALL: OnceLock<Vec<Type>> = OnceLock::new();
    ALL.get_or_init(|| serde_json::from_str(include_str!("run_types.json")).expect("run_types.json"))
}

fn find(id: &str) -> Option<&'static Type> {
    all().iter().find(|t| t.id == id)
}

/// Works out the command, variables and page of a configuration. What it lacks goes in `problem`.
pub fn fill(config: &Config, root: &Path, mut c: RunConfig, debug: bool) -> Result<RunConfig> {
    c.normalize();
    let Some(t) = find(&c.type_) else {
        c.problem = Some(format!("Esta versión del IDE no conoce el tipo «{}»", c.type_));
        return Ok(c);
    };
    // A field that was never touched has its initial value; one left empty has none.
    let mut values: HashMap<&str, String> = t.fields.iter().filter(|f| !f.value.is_empty()).map(|f| (f.id.as_str(), f.value.clone())).collect();
    for (k, v) in &c.values {
        values.insert(k, v.trim().to_owned());
    }
    values.retain(|_, v| !v.is_empty() && v != "false");
    c.problem = if let Some(f) = t.fields.iter().find(|f| f.required && !values.contains_key(f.id.as_str())) {
        Some(format!("Falta «{}»", f.label))
    } else if !t.oneof.is_empty() && !t.oneof.iter().any(|f| values.contains_key(f.as_str())) {
        Some(format!("Falta «{}»", t.fields.iter().filter(|f| t.oneof.contains(&f.id)).map(|f| f.label.as_str()).collect::<Vec<_>>().join(" ")))
    } else {
        None
    };
    if c.problem.is_some() {
        c.command.clear();
        return Ok(c);
    }

    let dir = resolve(root, &c.cwd)?;
    let script = values.get("script").map(|s| dir.join(s));
    values.insert(if debug { "debug" } else { "run" }, "true".into());
    if t.id == "file" {
        let rel = Path::new(&c.cwd).join(&values["script"]);
        match run::for_file(config, root, &rel.to_string_lossy())? {
            Some(file) => values.insert("lang", file.command),
            None => {
                c.problem = Some("No se sabe cómo ejecutar este tipo de archivo. Se puede añadir en Ajustes, Ejecución".into());
                return Ok(c);
            }
        };
    }
    let template = match &t.run {
        Command::One(run) => run,
        Command::Java { gradle, .. } if is_gradle(&dir) => gradle,
        Command::Java { maven, .. } => maven,
    };
    c.vars = BTreeMap::new();
    if template.contains("{vm*}") {
        if debug {
            let vm = values.entry("vm").or_default();
            *vm = format!("{JAVA_DEBUG} {vm}").trim().to_owned();
        }
    } else if let Some(vm) = values.get("vm") {
        // Gradle has no option for this, but the program it starts reads the variable.
        c.vars.insert("JAVA_TOOL_OPTIONS".into(), vm.clone());
    }
    if template.contains("{out}") {
        fs::create_dir_all(run::scratch(root))?;
    }

    let near = script.as_deref().and_then(Path::parent).unwrap_or(&dir);
    let value = |name: &str| -> Option<String> {
        let js = || manager(root, &dir);
        Some(match name {
            "python" => python::environment(root, near).map_or(python::DEFAULT.to_owned(), |p| quote(&p.to_string_lossy())),
            "npx" => match js() { "pnpm" => "pnpm exec", "yarn" => "yarn", "bun" => "bunx", _ => "npx" }.into(),
            "pm" => js().into(),
            "npm" => return (js() == "npm").then(|| "true".into()),
            "notnpm" => return (js() != "npm").then(|| "true".into()),
            "mvn" => maven(&dir).into(),
            "gradle" => gradle(&dir).into(),
            "cc" => {
                let plus = script.as_ref().and_then(|s| s.extension()).is_some_and(|e| e != "c");
                match (cfg!(windows), plus) { (false, false) => "cc", (false, true) => "c++", (true, false) => "gcc", (true, true) => "g++" }.into()
            }
            "out" => {
                let stem = script.as_ref().and_then(|s| s.file_name()).unwrap_or_default().to_string_lossy().replace('.', "-");
                quote(&run::scratch(root).join(stem + if cfg!(windows) { ".exe" } else { "" }).to_string_lossy())
            }
            _ => return values.get(name).cloned(),
        })
    };
    c.command = render(template, &value).0;
    for (k, v) in &t.env {
        if let (v, true) = render_plain(v, &value) {
            c.vars.insert(k.clone(), v);
        }
    }
    c.vars.extend(c.env.clone());
    c.url = t.url.as_ref().map(|u| render_plain(u, &value).0);
    c.open = c.url.is_some() && c.values.get("open").map_or(t.open, |v| v == "true");
    let mut c = run::checked(c);
    if let Some(program) = &c.missing {
        let file = if cfg!(windows) { format!("{program}.exe") } else { program.clone() };
        if python::for_terminal(root, &dir).is_some_and(|e| e.programs().iter().any(|d| d.join(&file).is_file())) {
            c.missing = None;
        }
    }
    Ok(c)
}

/// The names put in by the IDE are already quoted when they need it.
const READY: [&str; 6] = ["python", "npx", "pm", "mvn", "gradle", "out"];

fn render(template: &str, value: &dyn Fn(&str) -> Option<String>) -> (String, bool) {
    part(&mut template.chars(), value, true, false)
}
/// For what does not go through a shell.
fn render_plain(template: &str, value: &dyn Fn(&str) -> Option<String>) -> (String, bool) {
    part(&mut template.chars(), value, false, false)
}

/// The text up to the end or the `]`, and whether everything it names has a value.
fn part(chars: &mut std::str::Chars, value: &dyn Fn(&str) -> Option<String>, shell: bool, inner: bool) -> (String, bool) {
    let (mut out, mut complete, mut quoted) = (String::new(), true, false);
    while let Some(c) = chars.next() {
        match c {
            '[' => {
                if let (text, true) = part(chars, value, shell, true) {
                    out.push_str(&text);
                }
            }
            ']' if inner => break,
            '{' => {
                let spec: String = chars.by_ref().take_while(|&c| c != '}').collect();
                let (name, default) = spec.split_once('|').map_or((spec.as_str(), None), |(n, d)| (n, Some(d)));
                let plain = name.trim_end_matches(['*', '?']);
                let Some(v) = value(plain).or(default.map(String::from)) else {
                    complete = false;
                    continue;
                };
                if name.ends_with('?') {
                } else if name.ends_with('*') && quoted {
                    out.push_str(&v.replace('"', "\\\""));
                } else if !shell || name.ends_with('*') || READY.contains(&plain) {
                    out.push_str(&v);
                } else {
                    out.push_str(&quote(&v));
                }
            }
            // What is left out leaves no gaps.
            ' ' if out.is_empty() && !inner || out.ends_with(' ') => {}
            c => {
                quoted ^= c == '"';
                out.push(c);
            }
        }
    }
    if !inner {
        out.truncate(out.trim_end().len());
    }
    (out, complete)
}

/// The package manager of a JavaScript project, from its lock file or that of the whole repository.
pub(crate) fn manager(root: &Path, dir: &Path) -> &'static str {
    const LOCKS: [(&str, &str); 5] = [("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("bun.lock", "bun"), ("package-lock.json", "npm")];
    dir.ancestors()
        .take_while(|d| d.starts_with(root))
        .find_map(|d| LOCKS.iter().find(|(f, _)| d.join(f).is_file()))
        .map_or("npm", |(_, m)| m)
}
pub(crate) fn maven(dir: &Path) -> &'static str {
    if cfg!(windows) && dir.join("mvnw.cmd").is_file() { "mvnw.cmd" } else if cfg!(unix) && dir.join("mvnw").is_file() { "sh ./mvnw" } else { "mvn" }
}
pub(crate) fn gradle(dir: &Path) -> &'static str {
    if cfg!(windows) && dir.join("gradlew.bat").is_file() { "gradlew.bat" } else if cfg!(unix) && dir.join("gradlew").is_file() { "sh ./gradlew" } else { "gradle" }
}
fn is_gradle(dir: &Path) -> bool {
    !dir.join("pom.xml").is_file() && ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"].iter().any(|f| dir.join(f).is_file())
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Detected {
    #[serde(rename = "type")]
    pub type_: &'static str,
    pub cwd: String,
}

/// What the project and the folders in it use.
pub fn detected(root: &Path) -> Vec<Detected> {
    run::parts(root).into_iter().flat_map(|cwd| detect(&root.join(&cwd)).into_iter().map(move |t| Detected { type_: &t.id, cwd: cwd.clone() })).collect()
}

fn detect(dir: &Path) -> Vec<&'static Type> {
    /// A name, and what the file has to contain.
    type Rule = (&'static str, Option<Regex>);
    static RULES: OnceLock<Vec<(Vec<Rule>, Vec<Rule>)>> = OnceLock::new();
    let rules = RULES.get_or_init(|| {
        let parse = |list: &'static [String]| {
            list.iter().map(|r| r.split_once(':').map_or((r.as_str(), None), |(f, x)| (f, Some(Regex::new(x).expect("run_types.json"))))).collect()
        };
        all().iter().map(|t| (parse(&t.detect), parse(&t.but))).collect()
    });
    let names: HashSet<String> = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    let mut read: HashMap<String, String> = HashMap::new();
    let mut matches = |(file, text): &Rule| -> bool {
        let found = if let Some(ext) = file.strip_prefix('*') {
            names.iter().find(|n| n.ends_with(ext)).cloned()
        } else if file.contains('/') {
            dir.join(file).exists().then(|| file.to_string())
        } else {
            names.contains(*file).then(|| file.to_string())
        };
        let (Some(found), Some(text)) = (&found, text) else { return found.is_some() };
        let content = read.entry(found.clone()).or_insert_with(|| {
            let path = dir.join(found);
            let small = fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() < 1 << 20);
            if small { fs::read_to_string(path).unwrap_or_default() } else { String::new() }
        });
        text.is_match(content)
    };
    all().iter().zip(rules).filter(|(_, (yes, no))| yes.iter().any(&mut matches) && !no.iter().any(&mut matches)).map(|(t, _)| t).collect()
}

/// Configurations ready to run for the web frameworks in a folder.
pub(crate) fn ready(root: &Path, sub: &str) -> Vec<RunConfig> {
    let dir = root.join(sub);
    let web = detect(&dir).into_iter().filter(|t| ["Frontend", "Backend"].contains(&t.group.as_str()));
    web.filter_map(|t| {
        let mut values = BTreeMap::new();
        for f in t.fields.iter().filter(|f| f.required) {
            match &f.suggest {
                Some(kind) => { values.insert(f.id.clone(), suggest(&dir, kind).into_iter().next()?); }
                None if f.value.is_empty() => return None,
                None => {}
            }
        }
        let name = if sub.is_empty() { t.name.clone() } else { format!("{} ({sub})", t.name) };
        Some(RunConfig { name, type_: t.id.clone(), values, cwd: sub.into(), kind: Kind::Project, ..Default::default() })
    })
    .collect()
}

/// Values for a field, found in the project.
pub fn suggest(dir: &Path, kind: &str) -> Vec<String> {
    let read = |f: &str| fs::read_to_string(dir.join(f)).unwrap_or_default();
    let stems = |sub: &str| -> Vec<String> {
        let entries = fs::read_dir(dir.join(sub)).into_iter().flatten().flatten().map(|e| e.path());
        entries.filter(|p| p.is_dir() || p.extension().is_some_and(|e| e == "rs")).filter_map(|p| Some(p.file_stem()?.to_string_lossy().into_owned())).collect()
    };
    let mut out: Vec<String> = match kind {
        "npm-scripts" => scripts(dir),
        "make-targets" => ["Makefile", "makefile", "GNUmakefile"].iter().map(|f| read(f)).find(|t| !t.is_empty()).map(|t| run::make_targets(&t).into_iter().map(String::from).collect()).unwrap_or_default(),
        "cargo-bins" => {
            let toml = read("Cargo.toml");
            let name = Regex::new(r#"(?m)^\[(\[bin\]|package)\][^\[]*?^name\s*=\s*"([^"]+)""#).unwrap();
            let main = dir.join("src/main.rs").is_file();
            name.captures_iter(&toml).filter(|c| &c[1] != "package" || main).map(|c| c[2].to_owned()).chain(stems("src/bin")).collect()
        }
        "cargo-examples" => stems("examples"),
        "compose-services" => ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"].iter().map(|f| read(f)).find(|t| !t.is_empty()).map(|t| services(&t)).unwrap_or_default(),
        "go-packages" => {
            let mut found: Vec<String> = sources(dir, "go").into_iter().filter(|(_, text)| text.lines().any(|l| l.trim_end() == "package main")).map(|(p, _)| {
                let parent = p.rsplit_once('/').map_or("", |(d, _)| d);
                if parent.is_empty() { ".".into() } else { format!("./{parent}") }
            }).collect();
            found.sort();
            found
        }
        "flask-app" | "fastapi-app" => {
            let app = Regex::new(if kind == "flask-app" { r"(?m)^(\w+)[^=\n]*=\s*(?:flask\.)?Flask\(" } else { r"(?m)^(\w+)[^=\n]*=\s*(?:fastapi\.)?FastAPI\(" }).unwrap();
            let factory = Regex::new(r"(?m)^def (create_app)\(").unwrap();
            sources(dir, "py").into_iter().filter_map(|(p, text)| {
                let found = app.captures(&text).or_else(|| (kind == "flask-app").then(|| factory.captures(&text)).flatten())?;
                let module = p.trim_end_matches(".py").replace('/', ".");
                Some(format!("{}:{}", module.trim_end_matches(".__init__"), &found[1]))
            }).collect()
        }
        _ => Vec::new(),
    };
    let mut seen = HashSet::new();
    out.retain(|v| seen.insert(v.clone()));
    out.truncate(100);
    out
}

pub(crate) fn scripts(dir: &Path) -> Vec<String> {
    #[derive(Deserialize)]
    struct Package {
        #[serde(default)]
        scripts: BTreeMap<String, serde_json::Value>,
    }
    let package = fs::read(dir.join("package.json")).ok().and_then(|b| serde_json::from_slice::<Package>(&b).ok());
    package.map(|p| p.scripts.into_keys().collect()).unwrap_or_default()
}

/// The keys right under `services:`.
fn services(yaml: &str) -> Vec<String> {
    let mut indent = None;
    let inside = yaml.lines().skip_while(|l| l.trim_end() != "services:").skip(1).take_while(|l| l.trim().is_empty() || l.starts_with([' ', '#']));
    inside.filter_map(|l| {
        let name = l.trim_start();
        if name.is_empty() || name.starts_with('#') {
            return None;
        }
        let deep = l.len() - name.len();
        (*indent.get_or_insert(deep) == deep).then(|| name.split(':').next().unwrap_or_default().trim_matches(['"', '\'']).to_owned())
    }).collect()
}

/// The source files close to a folder, with their text. The nearest come first.
fn sources(dir: &Path, ext: &str) -> Vec<(String, String)> {
    let walk = ignore::WalkBuilder::new(dir).max_depth(Some(4)).filter_entry(|e| {
        let name = e.file_name().to_string_lossy();
        !["node_modules", "venv", "env", "vendor", "site-packages", "tests"].contains(&name.as_ref())
    }).build();
    let mut files: Vec<PathBuf> = walk.flatten().map(|e| e.into_path()).filter(|p| p.extension().is_some_and(|e| e == ext)).take(500).collect();
    files.sort_by_key(|p| (p.components().count(), p.clone()));
    files.into_iter().filter_map(|p| Some((crate::relative(dir, &p), fs::read_to_string(&p).ok()?))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        for (f, text) in files {
            let p = t.path().join(f);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        t
    }
    fn filled(t: &tempfile::TempDir, type_: &str, cwd: &str, values: &[(&str, &str)], debug: bool) -> RunConfig {
        let cfg = Config::at(t.path().join("cfg")).unwrap();
        let values = values.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        fill(&cfg, t.path(), RunConfig { type_: type_.into(), values, cwd: cwd.into(), ..Default::default() }, debug).unwrap()
    }

    /// Every type gives a sound command with nothing but what it requires, and with everything.
    #[test]
    fn the_catalogue_is_sound() {
        let t = project(&[("pom.xml", ""), ("g/build.gradle", "")]);
        let own = ["run", "debug", "npm", "notnpm", "cc", "lang"];
        for ty in all() {
            let templates = match &ty.run { Command::One(a) => vec![a], Command::Java { maven, gradle } => vec![maven, gradle] };
            for name in templates.iter().map(|s| s.as_str()).chain(ty.env.values().map(String::as_str)).chain(ty.url.as_deref()).flat_map(|s| s.split('{').skip(1)) {
                let name = name.split(['}', '|']).next().unwrap().trim_end_matches(['*', '?']);
                assert!(READY.contains(&name) || own.contains(&name) || ty.fields.iter().any(|f| f.id == name), "{}: {name}", ty.id);
            }
            let ids: HashSet<_> = ty.fields.iter().map(|f| &f.id).collect();
            assert_eq!(ids.len(), ty.fields.len(), "{}", ty.id);
            for cwd in ["", "g"] {
                let must = |f: &&Field| f.required || ty.oneof.first() == Some(&f.id);
                let sample = |f: &Field| (f.id.clone(), match f.kind.as_str() { "check" => "true".into(), "select" => f.options[0].clone(), _ if f.id == "script" => "x.py".into(), _ => "v".to_string() });
                for every in [false, true] {
                    let values: BTreeMap<_, _> = ty.fields.iter().filter(|f| every || must(f)).map(sample).collect();
                    let refs: Vec<_> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                    let c = filled(&t, &ty.id, cwd, &refs, every);
                    assert_eq!(c.problem, None, "{}", ty.id);
                    assert!(!c.command.contains(['{', '[', '|']) && !c.command.contains("  "), "{}: {}", ty.id, c.command);
                    assert_eq!(c.command.is_empty(), ["web", "compound"].contains(&ty.id.as_str()), "{}", ty.id);
                }
            }
            let _ = detect(t.path());
        }
    }

    #[cfg(unix)]
    #[test]
    fn commands() {
        let t = project(&[("web/pnpm-lock.yaml", ""), ("api/pom.xml", ""), ("api/mvnw", ""), ("g/build.gradle", "")]);
        let c = |ty, cwd, v: &[(&str, &str)]| filled(&t, ty, cwd, v, false).command;
        assert_eq!(c("python", "", &[("script", "a b.py"), ("args", "--x 'y z'")]), "python3 -u 'a b.py' --x 'y z'");
        assert_eq!(c("vite", "web", &[("port", "5200")]), "pnpm exec vite --port 5200 --strictPort");
        assert_eq!(c("npm", "web", &[("script", "dev"), ("args", "--x")]), "pnpm run dev --x");
        assert_eq!(c("npm", "", &[("script", "dev"), ("args", "--x")]), "npm run dev -- --x");
        assert_eq!(c("cargo", "", &[("release", "true"), ("bin", "x"), ("args", "1 2")]), "cargo run --release --bin x -- 1 2");
        assert_eq!(c("django", "", &[("host", "0.0.0.0")]), "python3 manage.py runserver 0.0.0.0:8000");
        assert_eq!(c("fastapi", "", &[]), "python3 -u -m uvicorn main:app --reload");
        assert_eq!(c("cmake", "", &[("program", "build/app"), ("args", "1")]), "cmake -S . -B build -DCMAKE_BUILD_TYPE=Debug && cmake --build build && build/app 1");
        assert_eq!(c("shell", "", &[("command", "echo {a} [b] && ls")]), "echo {a} [b] && ls");
        assert_eq!(c("spring", "api", &[("args", "--a=\"b c\"")]), r#"sh ./mvnw spring-boot:run "-Dspring-boot.run.arguments=--a=\"b c\"""#);
        let s = filled(&t, "spring", "g", &[("profiles", "dev"), ("port", "81"), ("vm", "-Xmx1g")], true);
        assert_eq!(s.command, "gradle bootRun --debug-jvm");
        assert_eq!(s.vars.into_iter().collect::<Vec<_>>(), [("JAVA_TOOL_OPTIONS", "-Xmx1g"), ("SERVER_PORT", "81"), ("SPRING_PROFILES_ACTIVE", "dev")].map(|(a, b)| (a.to_string(), b.to_string())));
        assert_eq!((s.url.as_deref(), s.open), (Some("http://localhost:81"), false));
        assert!(filled(&t, "spring", "api", &[], true).command.contains("suspend=y"));
        assert_eq!(filled(&t, "python", "", &[], false).problem.as_deref(), Some("Falta «Script o un módulo»"));
        assert!(filled(&t, "nope", "", &[], false).problem.is_some());
    }

    #[test]
    fn finds_what_a_project_uses() {
        let t = project(&[
            ("web/package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6","vitest":"3"}}"#),
            ("kit/package.json", r#"{"devDependencies":{"vite":"6","@sveltejs/kit":"2"}}"#),
            ("api/requirements.txt", "FastAPI==0.1\n"), ("api/app/main.py", "from fastapi import FastAPI\n\nservice: FastAPI = FastAPI()\n"),
            ("compose.yml", "services:\n  db:\n    image: x\n  # no\n  web:\n    ports:\n      - 1\nvolumes:\n  data:\n"),
        ]);
        let found = detected(t.path());
        let has = |ty, cwd: &str| found.iter().any(|d| d.type_ == ty && d.cwd == cwd);
        assert!(has("compose", "") && has("vite", "web") && has("vitest", "web") && has("npm", "web") && has("svelte", "kit") && has("fastapi", "api"), "{found:?}");
        assert!(!has("vite", "kit") && !has("react", "web"));
        assert_eq!(suggest(t.path(), "compose-services"), ["db", "web"]);
        let r = ready(t.path(), "api");
        assert_eq!((r[0].name.as_str(), r[0].values["app"].as_str()), ("FastAPI (api)", "app.main:service"));
        let c = project(&[("Cargo.toml", "[package]\nname = \"uno\"\n[[bin]]\npath = \"x\"\nname = \"dos\"\n"), ("src/main.rs", ""), ("src/bin/tres.rs", ""), ("cmd/x/main.go", "package main\n"), ("examples/e.rs", "")]);
        assert_eq!(suggest(c.path(), "cargo-bins"), ["uno", "dos", "tres"]);
        assert_eq!((suggest(c.path(), "cargo-examples"), suggest(c.path(), "go-packages")), (vec!["e".to_string()], vec!["./cmd/x".to_string()]));
    }
}
