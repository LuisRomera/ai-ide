//! Which Python each part of a project uses. In a monorepo every subproject may have its own.

use crate::{invalid, project, relative, resolve, run::quote, tools, Result};
use serde::Serialize;
use std::{collections::HashSet, fs, path::{Path, PathBuf}};

pub const DEFAULT: &str = if cfg!(windows) { "python" } else { "python3" };

/// The interpreter of an environment, which conda leaves at the top on Windows.
fn in_env(env: &Path) -> Option<PathBuf> {
    let places: &[&str] = if cfg!(windows) { &["Scripts/python.exe", "python.exe"] } else { &["bin/python", "bin/python3"] };
    places.iter().map(|p| env.join(p)).find(|p| p.is_file())
}

fn env_of(dir: &Path) -> Option<PathBuf> {
    [".venv", "venv", "env"].iter().find_map(|d| in_env(&dir.join(d)))
}

/// What the user chose for a folder: an interpreter or an environment.
fn chosen(root: &Path, value: &str) -> Option<PathBuf> {
    let p = root.join(value);
    if p.is_dir() { in_env(&p) } else { Some(p).filter(|p| p.is_file()) }
}

/// The virtual environment closest to a folder: that of its subproject, chosen or found, else the
/// one chosen for the project, else the one in the project root.
pub fn environment(root: &Path, dir: &Path) -> Option<PathBuf> {
    let settings = project::settings(root);
    let own = |d: &Path| settings.pythons.get(&relative(root, d)).filter(|v| !v.is_empty()).map_or_else(|| env_of(d), |v| chosen(root, v));
    let near = dir.ancestors().take_while(|d| *d != root && d.starts_with(root)).find_map(own);
    near.or_else(|| if settings.python.is_empty() { env_of(root) } else { chosen(root, &settings.python) })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Venv,
    Conda,
    System,
}

#[derive(Clone, Debug, Serialize)]
pub struct Env {
    pub kind: Kind,
    /// The environment; for the others, the interpreter.
    pub dir: PathBuf,
    pub exe: PathBuf,
    /// `3.13.7`, or empty.
    pub version: String,
    /// What the settings keep: relative inside the project.
    pub value: String,
}

impl Env {
    fn of(root: &Path, exe: PathBuf) -> Self {
        let up = exe.parent().map(|bin| if bin.file_name().is_some_and(|n| n == "bin" || n == "Scripts") { bin.parent().unwrap_or(bin) } else { bin });
        let kind = match up {
            Some(d) if d.join("pyvenv.cfg").is_file() => Kind::Venv,
            Some(d) if d.join("conda-meta").is_dir() => Kind::Conda,
            _ => Kind::System,
        };
        let dir = if kind == Kind::System { exe.clone() } else { up.map(Path::to_owned).unwrap_or_default() };
        let value = if dir.starts_with(root) { relative(root, &dir) } else { dir.to_string_lossy().into_owned() };
        Self { kind, version: version(kind, &dir, &exe), dir, exe, value }
    }

    /// Where its programs are.
    pub(crate) fn programs(&self) -> Vec<PathBuf> {
        if cfg!(windows) { vec![self.dir.join("Scripts"), self.dir.clone()] } else { vec![self.dir.join("bin")] }
    }
}

/// Without running it when a file says it.
fn version(kind: Kind, dir: &Path, exe: &Path) -> String {
    let numbers = |s: &str| s.split('.').take(3).map(|n| n.trim()).take_while(|n| n.starts_with(|c: char| c.is_ascii_digit())).collect::<Vec<_>>().join(".");
    if kind == Kind::Venv {
        let config = fs::read_to_string(dir.join("pyvenv.cfg")).unwrap_or_default();
        let line = config.lines().filter_map(|l| l.split_once('=')).find(|(k, _)| ["version", "version_info"].contains(&k.trim()));
        if let Some((_, v)) = line {
            return numbers(v);
        }
    }
    let out = crate::command(exe).arg("--version").output();
    out.map(|o| numbers(String::from_utf8_lossy(&o.stdout).trim().trim_start_matches("Python "))).unwrap_or_default()
}

/// The environment used in a folder, or the interpreter if there is none.
pub fn current(root: &Path, dir: &Path) -> Option<Env> {
    interpreter(root, dir).map(|exe| Env::of(root, exe))
}

/// The one a terminal opens in. At the top of a project whose only environment is that of a
/// subproject, it is that one.
pub fn for_terminal(root: &Path, dir: &Path) -> Option<Env> {
    let exe = environment(root, dir).or_else(|| {
        if dir != root || !project::settings(root).python.is_empty() {
            return None;
        }
        let mut all = subprojects(root).into_iter().filter_map(|d| environment(root, &root.join(d))).collect::<HashSet<_>>().into_iter();
        all.next().filter(|_| all.next().is_none())
    });
    exe.map(|exe| Env::of(root, exe)).filter(|e| e.kind != Kind::System)
}

/// The folder whose environment a file uses: its subproject, or the project itself.
pub fn owner(root: &Path, dir: &Path) -> String {
    let own = |d: &&Path| is_project(d) || project::settings(root).pythons.contains_key(&relative(root, d));
    dir.ancestors().take_while(|d| *d != root && d.starts_with(root)).find(own).map(|d| relative(root, d)).unwrap_or_default()
}

/// Every environment and interpreter on this machine that the project could use.
pub fn available(root: &Path) -> Vec<Env> {
    let children = |dir: &Path| -> Vec<PathBuf> {
        let mut all: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        all.sort();
        all
    };
    let mut found: Vec<PathBuf> = Vec::new();
    for sub in std::iter::once(String::new()).chain(subprojects(root)) {
        found.extend(children(&root.join(sub)).iter().filter(|d| d.join("pyvenv.cfg").is_file() || d.join("conda-meta").is_dir()).filter_map(|d| in_env(d)));
    }
    let home = dirs::home_dir().unwrap_or_default();
    // Those of virtualenvwrapper, pipenv and poetry.
    let mut places = vec![home.join(".virtualenvs"), home.join(".local/share/virtualenvs")];
    places.extend(dirs::cache_dir().map(|d| if cfg!(windows) { d.join("pypoetry/Cache/virtualenvs") } else { d.join("pypoetry/virtualenvs") }));
    found.extend(places.iter().flat_map(|p| children(p)).filter_map(|d| in_env(&d)));
    let conda = fs::read_to_string(home.join(".conda/environments.txt")).unwrap_or_default();
    found.extend(conda.lines().filter_map(|l| in_env(Path::new(l.trim()))));
    found.extend(tools::which(DEFAULT));
    found.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).filter(|d| !d.ends_with("WindowsApps")).flat_map(|dir| {
        let mut names: Vec<_> = fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| {
            n.trim_end_matches(".exe").strip_prefix("python").is_some_and(|v| v.is_empty() || v.starts_with(['2', '3']) && v.chars().all(|c| c.is_ascii_digit() || c == '.'))
        }).collect();
        names.sort_by_key(|n| (n.trim_end_matches(".exe") != DEFAULT, n.clone()));
        names.into_iter().map(move |n| dir.join(n)).filter(|p| p.is_file())
    }));

    // The interpreters that uv and pyenv install.
    let uv = if cfg!(windows) { dirs::data_dir().map(|d| d.join("uv/python")) } else { Some(home.join(".local/share/uv/python")) };
    found.extend(uv.into_iter().chain([home.join(".pyenv/versions")]).flat_map(|p| children(&p)).filter_map(|d| in_env(&d)));

    // An environment is its own even if its interpreter is a link to that of the system.
    let mut seen = HashSet::new();
    found.retain(|exe| {
        let bin = exe.parent().unwrap_or(exe);
        let env = bin.parent().is_some_and(|d| d.join("pyvenv.cfg").is_file()) || bin.join("pyvenv.cfg").is_file();
        seen.insert(if env { exe.clone() } else { fs::canonicalize(exe).unwrap_or(exe.clone()) })
    });
    found.truncate(60);
    // Some have to be run to know their version.
    std::thread::scope(|s| found.into_iter().map(|exe| s.spawn(|| Env::of(root, exe))).collect::<Vec<_>>().into_iter().filter_map(|t| t.join().ok()).collect())
}

/// What lists the packages that a folder needs.
pub fn requirements(dir: &Path) -> Option<&'static str> {
    ["requirements.txt", "pyproject.toml", "setup.py"].into_iter().find(|f| dir.join(f).is_file())
}

/// The command that makes an environment inside a folder of the project, to be run in that folder.
pub fn create(root: &Path, folder: &str, name: &str, base: &str, install: bool) -> Result<String> {
    let dir = resolve(root, folder)?;
    let name = name.trim();
    if name.is_empty() || name.contains(['/', '\\']) || name == "." || name == ".." {
        return invalid("El nombre del entorno es el de una carpeta, por ejemplo .venv");
    }
    if dir.join(name).exists() {
        return invalid(format!("Ya existe {name} en esa carpeta. Elígelo en la lista, o usa otro nombre"));
    }
    let base = if base.is_empty() { DEFAULT } else { base };
    let needs = requirements(&dir).filter(|_| install).map(|f| if f == "requirements.txt" { "-r requirements.txt" } else { "-e ." });
    let exe = if cfg!(windows) { format!("{name}\\Scripts\\python.exe") } else { format!("{name}/bin/python") };
    let (make, add) = if tools::which("uv").is_some() {
        // Much faster. It leaves pip out unless asked.
        (format!("uv venv --seed --python {} {}", quote(base), quote(name)), format!("uv pip install --python {}", quote(name)))
    } else {
        (format!("{} -m venv {}", quote(base), quote(name)), format!("{} -m pip install", quote(&exe)))
    };
    Ok(needs.map_or(make.clone(), |n| format!("{make} && {add} {n}")))
}

/// Where the packages of the environment of a folder are, without running it.
pub fn packages(root: &Path, dir: &Path) -> Vec<PathBuf> {
    let Some(env) = environment(root, dir).and_then(|exe| Some(exe.parent()?.parent()?.to_owned())) else { return vec![] };
    let versions = fs::read_dir(env.join("lib")).into_iter().flatten().flatten().map(|e| e.path().join("site-packages"));
    versions.chain([env.join("Lib/site-packages")]).filter(|p| p.is_dir()).collect()
}

pub fn interpreter(root: &Path, dir: &Path) -> Option<PathBuf> {
    environment(root, dir).or_else(|| tools::which(DEFAULT))
}

/// Where programs find the project's own modules: the subproject they are in and the project
/// root, with their `src` folders. Like other IDEs, so that `import app` works from any file.
pub(crate) fn own_paths(root: &Path, dir: &Path) -> Vec<PathBuf> {
    let own = dir.ancestors().take_while(|d| *d != root && d.starts_with(root)).find(|d| is_project(d));
    own.into_iter().chain([root]).flat_map(|d| [d.to_path_buf(), d.join("src")]).filter(|d| d.is_dir()).collect()
}

/// The same, as `PYTHONPATH` wants it.
pub fn search_path(root: &Path, dir: &Path) -> String {
    let mut paths = own_paths(root, dir);
    if let Some(old) = std::env::var_os("PYTHONPATH") {
        paths.extend(std::env::split_paths(&old));
    }
    std::env::join_paths(paths).unwrap_or_default().to_string_lossy().into_owned()
}

fn is_project(dir: &Path) -> bool {
    ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"].iter().any(|f| dir.join(f).is_file()) || env_of(dir).is_some()
}

/// Whether a command line starts with a Python interpreter.
pub fn is_command(command: &str) -> bool {
    let first = first_word(command);
    let name = first.rsplit(['/', '\\']).next().unwrap_or_default();
    name.strip_prefix("python").is_some_and(|rest| rest.trim_end_matches(".exe").chars().all(|c| c.is_ascii_digit() || c == '.'))
}

fn first_word(command: &str) -> &str {
    let c = command.trim_start();
    match c.chars().next() {
        Some(q @ ('\'' | '"')) => c[1..].split(q).next().unwrap_or_default(),
        _ => c.split_whitespace().next().unwrap_or_default(),
    }
}

/// Folders that are Python projects of their own, up to two levels down.
pub fn subprojects(root: &Path) -> Vec<String> {
    fn visit(root: &Path, dir: &Path, depth: u8, out: &mut Vec<String>) {
        for e in fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            // `file_type` does not follow links, so there are no cycles.
            if name.starts_with('.') || ["node_modules", "target", "venv", "env", "build", "dist"].contains(&name.as_str()) || !e.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let p = e.path();
            if is_project(&p) {
                out.push(relative(root, &p));
            }
            if depth > 1 {
                visit(root, &p, depth - 1, out);
            }
        }
    }
    let mut out = Vec::new();
    visit(root, root, 2, &mut out);
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearest_environment_wins() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        for env in ["api/.venv", ".venv"] {
            let exe = r.join(env).join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" });
            fs::create_dir_all(exe.parent().unwrap()).unwrap();
            fs::write(exe, "").unwrap();
        }
        fs::create_dir_all(r.join("api/src")).unwrap();
        fs::create_dir_all(r.join("libs/x")).unwrap();
        fs::write(r.join("libs/x/pyproject.toml"), "").unwrap();
        assert_eq!(environment(r, &r.join("api/src")), in_env(&r.join("api/.venv")));
        assert_eq!(environment(r, &r.join("libs/x")), in_env(&r.join(".venv")));
        assert_eq!(subprojects(r), ["api", "libs/x"]);
        let path = search_path(r, &r.join("api/src"));
        let paths: Vec<_> = std::env::split_paths(&path).take(3).collect();
        assert_eq!(paths, [r.join("api"), r.join("api/src"), r.to_path_buf()]);
        assert!(is_command("'/a b/.venv/bin/python' -u x.py") && is_command("python3.12 x") && !is_command("pythonista x") && !is_command("npm start"));
    }

    #[cfg(unix)]
    #[test]
    fn environments_can_be_chosen_and_made() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        for env in ["api/.venv", "otro"] {
            fs::create_dir_all(r.join(env).join("bin")).unwrap();
            fs::write(r.join(env).join("bin/python"), "").unwrap();
            fs::write(r.join(env).join("pyvenv.cfg"), "home = /x\nversion_info = 3.12.4.final.0\n").unwrap();
        }
        fs::write(r.join("api/requirements.txt"), "").unwrap();
        // The only one there is, but only for a terminal at the top.
        assert_eq!(environment(r, r), None);
        let e = for_terminal(r, r).unwrap();
        assert_eq!((e.kind, e.value.as_str(), e.version.as_str()), (Kind::Venv, "api/.venv", "3.12.4"));
        assert_eq!(available(r).iter().take(2).map(|e| e.value.clone()).collect::<Vec<_>>(), ["otro", "api/.venv"]);
        assert_eq!((owner(r, &r.join("api")), owner(r, &r.join("x"))), ("api".into(), String::new()));
        let save = |python: &str, api: &str| {
            let pythons = [("api".to_string(), api.to_string())].into_iter().filter(|_| !api.is_empty()).collect();
            project::save(r, &project::ProjectSettings { python: python.into(), pythons, plain_terminal: false }).unwrap()
        };
        save("otro", "");
        assert_eq!(current(r, r).unwrap().value, "otro");
        assert_eq!(current(r, &r.join("api")).unwrap().value, "api/.venv");
        save("", "otro");
        assert_eq!(current(r, &r.join("api")).unwrap().value, "otro");
        assert!(create(r, "api", ".venv", "", true).is_err() && create(r, "", "../x", "", true).is_err());
        let c = create(r, "api", "mi env", "/usr/bin/python3", true).unwrap();
        assert!(c.contains("venv") && c.contains("'mi env'") && c.ends_with(" -r requirements.txt"), "{c}");
        assert!(!create(r, "", "env", "", true).unwrap().contains("&&"));
    }
}
