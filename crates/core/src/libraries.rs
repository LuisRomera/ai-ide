//! The code a project depends on: standard libraries, packages and `.jar` files.

use crate::{files::Entry, invalid, python, tools, Error, Result};
use serde::Serialize;
use std::{collections::BTreeMap, fs, io::Read, path::{Path, PathBuf}};

#[derive(Debug, Serialize)]
pub struct Library {
    pub group: String,
    pub name: String,
    /// A folder, or a `.jar` or `.zip` file.
    pub path: String,
    pub archive: bool,
}

fn output(program: &Path, args: &[&str], cwd: &Path) -> Option<String> {
    let out = crate::command(program).args(args).current_dir(cwd).envs(tools::env()).stdin(std::process::Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn of_project(root: &Path) -> Vec<Library> {
    let files = crate::search::files(root);
    let has_ext = |ext: &str| files.iter().any(|f| f.ends_with(ext));
    let mut out = Vec::new();
    if has_ext(".py") {
        let dirs = std::iter::once(root.to_owned()).chain(python::subprojects(root).into_iter().map(|d| root.join(d)));
        let mut seen = std::collections::HashSet::new();
        for exe in dirs.filter_map(|d| python::interpreter(root, &d)) {
            if seen.insert(exe.clone()) {
                python(root, &exe, &mut out);
            }
        }
    }
    if has_ext(".java") || has_ext(".kt") {
        java(&mut out);
    }
    let mut dirs = vec![root.to_owned()];
    dirs.extend(fs::read_dir(root).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()));
    for d in &dirs {
        if d.join("Cargo.toml").is_file() {
            cargo(d, &mut out);
        }
        if d.join("go.mod").is_file() {
            go(d, &mut out);
        }
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|l| seen.insert((l.group.clone(), l.path.clone())));
    out
}

fn library(group: &str, name: impl Into<String>, path: &Path) -> Library {
    Library { group: group.into(), name: name.into(), path: slashes(path), archive: path.is_file() }
}

fn slashes(p: &Path) -> String {
    let s = p.to_string_lossy();
    if cfg!(windows) { s.replace('\\', "/") } else { s.into_owned() }
}

/// Its version, its standard library and where it looks for modules.
pub(crate) fn python_paths(root: &Path, exe: &Path) -> Option<(String, PathBuf, Vec<PathBuf>)> {
    let script = "import sys,json,sysconfig;print(json.dumps([sys.version.split()[0],sysconfig.get_path('stdlib'),sys.path]))";
    serde_json::from_str(&output(exe, &["-I", "-c", script], root)?).ok()
}

fn python(root: &Path, exe: &Path, out: &mut Vec<Library>) {
    let Some((version, stdlib, paths)) = python_paths(root, exe) else { return };
    // Say which environment it is when it belongs to the project.
    let group = match exe.strip_prefix(root).ok().and_then(|p| p.ancestors().nth(2)) {
        Some(env) => format!("Python {version} ({})", env.display()),
        None => format!("Python {version}"),
    };
    out.push(library(&group, "Biblioteca estándar", &stdlib));
    for p in paths.iter().filter(|p| p.is_dir() && **p != stdlib && !p.ends_with("lib-dynload")) {
        let name = p.file_name().unwrap_or_default().to_string_lossy();
        out.push(library(&group, name, p));
    }
    for l in python::linked(&paths) {
        out.push(library(&group, format!("{} (enlazada)", l.names.join(", ")), &l.dir));
    }
}

fn java(out: &mut Vec<Library>) {
    let Some(javac) = tools::which("javac").and_then(|p| fs::canonicalize(p).ok()) else { return };
    let Some(home) = javac.parent().and_then(Path::parent) else { return };
    // Dependencies come from the language server, which understands Maven and Gradle.
    if let Some(src) = [home.join("lib/src.zip"), home.join("src.zip")].into_iter().find(|p| p.is_file()) {
        out.push(library("Java", "JDK", &src));
    }
}

fn cargo(root: &Path, out: &mut Vec<Library>) {
    if let Some(sysroot) = tools::which("rustc").and_then(|r| output(&r, &["--print", "sysroot"], root)) {
        let std = Path::new(sysroot.trim()).join("lib/rustlib/src/rust/library");
        if std.is_dir() {
            out.push(library("Rust", "Biblioteca estándar", &std));
        }
    }
    let Some(meta) = tools::which("cargo").and_then(|c| output(&c, &["metadata", "--format-version", "1", "--offline"], root)) else { return };
    let Ok(meta) = serde_json::from_str::<serde_json::Value>(&meta) else { return };
    for p in meta["packages"].as_array().into_iter().flatten().filter(|p| !p["source"].is_null()) {
        if let (Some(name), Some(version), Some(dir)) =
            (p["name"].as_str(), p["version"].as_str(), p["manifest_path"].as_str().and_then(|m| Path::new(m).parent()))
        {
            out.push(library("Rust", format!("{name} {version}"), dir));
        }
    }
}

fn go(root: &Path, out: &mut Vec<Library>) {
    let Some(go) = tools::which("go") else { return };
    if let Some(goroot) = output(&go, &["env", "GOROOT"], root) {
        out.push(library("Go", "Biblioteca estándar", &Path::new(goroot.trim()).join("src")));
    }
    let list = output(&go, &["list", "-m", "-f", "{{if not .Main}}{{.Path}} {{.Version}}\t{{.Dir}}{{end}}", "all"], root);
    for (name, dir) in list.unwrap_or_default().lines().filter_map(|l| l.split_once('\t')).filter(|(_, d)| !d.is_empty()) {
        out.push(library("Go", name, Path::new(dir)));
    }
}

/// For a `.jar`, the archive with its source code when it has been downloaded.
pub fn with_sources(jar: &Path) -> PathBuf {
    let name = format!("{}-sources.jar", jar.file_stem().unwrap_or_default().to_string_lossy());
    let beside = jar.with_file_name(&name);
    if beside.is_file() {
        return beside;
    }
    // Gradle keeps every file of a version in its own folder, named by hash.
    let siblings = jar.parent().and_then(Path::parent).filter(|p| p.components().any(|c| c.as_os_str() == "files-2.1"));
    siblings
        .and_then(|v| fs::read_dir(v).ok())
        .and_then(|d| d.flatten().map(|e| e.path().join(&name)).find(|p| p.is_file()))
        .unwrap_or_else(|| jar.to_owned())
}

fn open(archive: &Path) -> Result<zip::ZipArchive<std::io::BufReader<fs::File>>> {
    if !archive.is_absolute() {
        return invalid("Ruta no válida");
    }
    let file = fs::File::open(archive).map_err(|_| Error::NotFound(archive.display().to_string()))?;
    zip::ZipArchive::new(std::io::BufReader::new(file)).map_err(|e| Error::Invalid(format!("No se puede leer el archivo comprimido: {e}")))
}

/// One level of the folders inside an archive.
pub fn archive_list(archive: &Path, dir: &str) -> Result<Vec<Entry>> {
    let zip = open(archive)?;
    let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    let mut found: BTreeMap<&str, bool> = BTreeMap::new();
    for name in zip.file_names() {
        let Some(rest) = name.strip_prefix(&prefix).filter(|r| !r.is_empty()) else { continue };
        match rest.split_once('/') {
            Some((d, _)) => {
                found.insert(d, true);
            }
            // Foo$1.class is part of Foo.class.
            None if rest.ends_with(".class") && rest.contains('$') => {}
            None => {
                found.entry(rest).or_insert(false);
            }
        }
    }
    let mut out: Vec<Entry> =
        found.into_iter().map(|(n, d)| Entry { name: n.into(), path: format!("{prefix}{n}"), dir: d }).collect();
    out.sort_by_cached_key(|e| (!e.dir, e.name.to_lowercase()));
    Ok(out)
}

pub fn archive_read(archive: &Path, entry: &str) -> Result<String> {
    if let Some(class) = entry.strip_suffix(".class") {
        return signatures(archive, class);
    }
    let mut zip = open(archive)?;
    let mut file = zip.by_name(entry).map_err(|_| Error::NotFound(entry.into()))?;
    if file.size() > 20 * 1024 * 1024 {
        return invalid("El archivo es demasiado grande");
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    String::from_utf8(bytes).or_else(|_| invalid("Es un archivo binario"))
}

/// Without sources, at least shows what a class offers.
fn signatures(jar: &Path, class: &str) -> Result<String> {
    let Some(javap) = tools::which("javap") else {
        return invalid("Esta librería no trae el código fuente, y para ver sus clases hace falta un JDK");
    };
    let name = class.replace('/', ".");
    let text = output(&javap, &["-p", "-constants", "-classpath", &jar.to_string_lossy(), &name], jar.parent().unwrap_or(jar));
    match text {
        Some(t) => Ok(format!("// Esta librería no trae el código fuente: solo se muestran las firmas.\n\n{t}")),
        None => invalid("No se pudo leer la clase"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn browses_and_reads_archives() {
        let t = tempfile::tempdir().unwrap();
        let jar = t.path().join("lib-1.jar");
        let mut z = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
        let o = zip::write::SimpleFileOptions::default();
        for (n, c) in [("org/a/Foo.java", "class Foo {}"), ("org/a/Foo$1.class", "x"), ("org/B.java", "class B {}"), ("LICENSE", "mit")] {
            z.start_file(n, o).unwrap();
            z.write_all(c.as_bytes()).unwrap();
        }
        z.finish().unwrap();
        let names = |d: &str| archive_list(&jar, d).unwrap().into_iter().map(|e| (e.path, e.dir)).collect::<Vec<_>>();
        assert_eq!(names(""), [("org".into(), true), ("LICENSE".into(), false)]);
        assert_eq!(names("org"), [("org/a".into(), true), ("org/B.java".into(), false)]);
        assert_eq!(names("org/a"), [("org/a/Foo.java".into(), false)]);
        assert_eq!(archive_read(&jar, "org/a/Foo.java").unwrap(), "class Foo {}");
        assert!(archive_read(&jar, "nope").is_err());

        assert_eq!(with_sources(&jar), jar);
        fs::write(t.path().join("lib-1-sources.jar"), "").unwrap();
        assert!(with_sources(&jar).ends_with("lib-1-sources.jar"));
    }
}
