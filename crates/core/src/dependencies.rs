//! What a project depends on, to notice when something is added.

use crate::{python, relative, run::quote, run_types};
use ignore::WalkBuilder;
use serde::Serialize;
use std::{collections::{BTreeMap, BTreeSet, HashSet}, fs, path::{Path, PathBuf}, time::UNIX_EPOCH};

/// Files that say what is needed, and those that change when it is installed.
const FILES: &[&str] = &[
    "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "requirements.txt", "pyproject.toml", "Pipfile", "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts",
    "libs.versions.toml", "build.sbt", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "composer.json", "composer.lock", "Gemfile", "Gemfile.lock", "pubspec.yaml", "pubspec.lock", "mix.exs", "mix.lock", "Package.swift",
    "CMakeLists.txt", "compile_commands.json", "conanfile.txt", "vcpkg.json", "stack.yaml", "packages.lock.json", "tsconfig.json", "jsconfig.json",
];
const EXTS: &[&str] = &["csproj", "fsproj", "sln", "cabal"];
/// Folders where libraries are left, next to the files above.
const PLACES: &[&str] = &["node_modules", "node_modules/@types", "vendor/composer", ".dart_tool", "deps", "obj", "libs", "lib"];

#[derive(Debug, Default, Clone)]
pub struct Snapshot {
    /// To be watched.
    pub dirs: BTreeSet<PathBuf>,
    files: BTreeMap<PathBuf, u128>,
}

fn time(p: &Path) -> Option<u128> {
    let m = fs::metadata(p).ok()?;
    let t = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some(t ^ if m.is_file() { u128::from(m.len()) } else { 0 })
}

fn is_manifest(p: &Path) -> bool {
    p.file_name().is_some_and(|n| FILES.iter().any(|f| n == *f)) || p.extension().is_some_and(|e| EXTS.iter().any(|x| e == *x))
}

impl Snapshot {
    /// Whether a change there may be a new dependency, unlike a log that is written all the time.
    pub fn concerns(&self, p: &Path) -> bool {
        is_manifest(p) || self.files.contains_key(p) || p.parent().is_some_and(|d| self.files.contains_key(d) || self.dirs.contains(d) && p.is_dir())
    }
}

pub fn snapshot(root: &Path) -> Snapshot {
    let mut s = Snapshot::default();
    let mut add = |p: PathBuf| { if let Some(t) = time(&p) { s.files.insert(p, t); } };
    let mut walk = WalkBuilder::new(root);
    walk.max_depth(Some(4)).require_git(false).filter_entry(|e| !e.file_type().is_some_and(|t| t.is_dir()) || e.depth() == 0 || !["node_modules", "vendor", "target", "build", "dist"].iter().any(|n| e.file_name() == *n));
    for e in walk.build().flatten().filter(|e| is_manifest(e.path())) {
        let dir = e.path().parent().unwrap_or(root).to_owned();
        add(e.into_path());
        s.dirs.insert(dir);
    }
    for dir in s.dirs.clone() {
        for p in PLACES.iter().map(|p| dir.join(p)).filter(|p| p.is_dir()) {
            add(p.clone());
            s.dirs.insert(p);
        }
    }
    for dir in std::iter::once(root.to_owned()).chain(python::subprojects(root).into_iter().map(|d| root.join(d))) {
        for p in python::packages(root, &dir) {
            add(p.clone());
            s.dirs.insert(p);
        }
    }
    s
}

#[derive(Debug, Default, Serialize, PartialEq)]
pub struct Change {
    /// Files and folders, with their whole path.
    pub changed: Vec<PathBuf>,
    /// What a file asks for that is not there yet.
    pub missing: Vec<Missing>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Missing {
    pub file: String,
    pub names: Vec<String>,
    pub cwd: String,
    pub command: String,
}

/// What is different from before, or None.
pub fn compare(root: &Path, old: &Snapshot, new: &Snapshot) -> Option<Change> {
    let keys: BTreeSet<_> = old.files.keys().chain(new.files.keys()).collect();
    let changed: Vec<PathBuf> = keys.into_iter().filter(|k| old.files.get(*k) != new.files.get(*k)).cloned().collect();
    let missing = changed.iter().filter_map(|p| missing(root, p)).collect();
    (!changed.is_empty()).then_some(Change { changed, missing })
}

fn missing(root: &Path, file: &Path) -> Option<Missing> {
    let dir = file.parent()?;
    let text = fs::read_to_string(file).ok()?;
    let json = || serde_json::from_str::<serde_json::Value>(&text).ok();
    let keys = |v: &serde_json::Value, names: &[&str]| -> Vec<String> { names.iter().filter_map(|k| v[*k].as_object()).flat_map(|o| o.keys().cloned()).collect() };
    let (names, command): (Vec<String>, String) = match file.file_name()?.to_str()? {
        "package.json" => {
            let there = |n: &String| dir.ancestors().take_while(|d| d.starts_with(root)).any(|d| d.join("node_modules").join(n).exists());
            (keys(&json()?, &["dependencies", "devDependencies"]).into_iter().filter(|n| !there(n)).collect(), format!("{} install", run_types::manager(root, dir)))
        }
        "composer.json" => (keys(&json()?, &["require", "require-dev"]).into_iter().filter(|n| n.contains('/') && !dir.join("vendor").join(n).exists()).collect(), "composer install".into()),
        "requirements.txt" => {
            // Without an environment they would go to the system.
            let exe = python::environment(root, dir)?;
            let normal = |s: &str| s.to_lowercase().replace(['_', '.'], "-");
            let there: HashSet<String> = python::packages(root, dir).iter().flat_map(|d| fs::read_dir(d).into_iter().flatten().flatten())
                .filter_map(|e| Some(normal(e.file_name().to_string_lossy().strip_suffix(".dist-info")?.rsplit_once('-')?.0))).collect();
            let wanted = text.lines().map(|l| l.split(['#', ';']).next().unwrap_or_default().trim()).filter(|l| !l.is_empty() && !l.starts_with('-') && !l.contains("://"))
                .map(|l| l.split(|c: char| !(c.is_alphanumeric() || "-_.".contains(c))).next().unwrap_or_default().to_string());
            let install = if crate::tools::which("uv").is_some() { format!("uv pip install --python {}", quote(&exe.to_string_lossy())) } else { format!("{} -m pip install", quote(&exe.to_string_lossy())) };
            (wanted.filter(|n| !n.is_empty() && !there.contains(&normal(n))).collect(), format!("{install} -r requirements.txt"))
        }
        _ => return None,
    };
    (!names.is_empty()).then(|| Missing { file: relative(root, file), names, cwd: relative(root, dir), command })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notices_new_dependencies() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        let write = |p: &str, text: &str| { let p = r.join(p); fs::create_dir_all(p.parent().unwrap()).unwrap(); fs::write(p, text).unwrap() };
        write("web/package.json", r#"{"dependencies":{"a":"1"}}"#);
        write("web/node_modules/a/package.json", "{}");
        write("go.mod", "module x\n");
        let bin = if cfg!(windows) { ".venv/Scripts/python.exe" } else { ".venv/bin/python" };
        let site = if cfg!(windows) { ".venv/Lib/site-packages" } else { ".venv/lib/python3.12/site-packages" };
        write(bin, "");
        write(&format!("{site}/Uno_Dos-1.0.dist-info/x"), "");
        write("requirements.txt", "uno-dos>=1\n");
        let old = snapshot(r);
        assert!(old.dirs.contains(&r.join("web/node_modules")) && old.dirs.contains(&r.join("web")));
        assert_eq!(compare(r, &old, &snapshot(r)), None);
        write("web/uno.log", "x");
        let concerns = |p: &str| old.concerns(&r.join(p));
        assert!(!concerns("web/uno.log") && concerns("web/package.json") && concerns("web/node_modules/b") && concerns("web/node_modules") && concerns("Cargo.toml"));
        write("web/package.json", r#"{"dependencies":{"a":"1","@b/c":"2"}}"#);
        write("requirements.txt", "# x\nuno.dos>=1\ntres[extra]==2 ; python_version > '3'\n-e .\n");
        let c = compare(r, &old, &snapshot(r)).unwrap();
        assert_eq!(c.changed.len(), 2);
        let names: Vec<_> = c.missing.iter().map(|m| (m.file.as_str(), m.names.join(","), m.cwd.as_str())).collect();
        assert_eq!(names, [("requirements.txt", "tres".into(), ""), ("web/package.json", "@b/c".into(), "web")]);
        assert_eq!(c.missing[1].command, "npm install");
    }
}
