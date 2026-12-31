//! What can be run: single files in any known language, tasks found in build files,
//! and the user's own configurations.

use crate::{config::Config, python, relative, resolve, Result};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}};

/// How to run one file. Placeholders: `{file}`, `{dir}`, `{name}` (no extension) and
/// `{out}` (a scratch path for the compiled program). All are inserted already quoted.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Language {
    pub name: String,
    pub ext: Vec<String>,
    pub run: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_windows: Option<String>,
}

impl Language {
    fn template(&self) -> &str {
        self.run_windows.as_deref().filter(|_| cfg!(windows)).unwrap_or(&self.run)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunConfig {
    pub name: String,
    pub command: String,
    /// Relative to the project root.
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub kind: Kind,
    /// The program this needs, when it is not installed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Custom,
    Project,
    File,
}

#[rustfmt::skip]
const LANGUAGES: &[(&str, &str, &str, &str)] = &[
    // name, extensions, command, command on Windows ("" = same)
    ("Python", "py", "python3 -u {file}", "python -u {file}"),
    ("JavaScript", "js mjs cjs", "node {file}", ""),
    ("TypeScript", "ts mts cts tsx", "npx --yes tsx {file}", ""),
    ("Java", "java", "java {file}", ""),
    ("Kotlin", "kt", "kotlinc {file} -include-runtime -d {out}.jar && java -jar {out}.jar", ""),
    ("Kotlin Script", "kts", "kotlinc -script {file}", ""),
    ("Groovy", "groovy", "groovy {file}", ""),
    ("Scala", "scala sc", "scala {file}", ""),
    ("Clojure", "clj", "clojure -M {file}", ""),
    ("Rust", "rs", "rustc --edition 2021 {file} -o {out} && {out}", "rustc --edition 2021 {file} -o {out}.exe && {out}.exe"),
    ("C", "c", "cc -Wall -g {file} -o {out} -lm && {out}", "gcc -Wall -g {file} -o {out}.exe && {out}.exe"),
    ("C++", "cpp cc cxx", "c++ -std=c++20 -Wall -g {file} -o {out} && {out}", "g++ -std=c++20 -Wall -g {file} -o {out}.exe && {out}.exe"),
    ("Objective-C", "m", "clang -framework Foundation {file} -o {out} && {out}", ""),
    ("Go", "go", "go run {file}", ""),
    ("Zig", "zig", "zig run {file}", ""),
    ("D", "d", "rdmd {file}", ""),
    ("Nim", "nim", "nim compile --run --hints:off --out:{out} {file}", ""),
    ("V", "v", "v run {file}", ""),
    ("Odin", "odin", "odin run {file} -file -out:{out}", ""),
    ("Crystal", "cr", "crystal run {file}", ""),
    ("Swift", "swift", "swift {file}", ""),
    ("C#", "cs", "dotnet run {file}", ""),
    ("C# Script", "csx", "dotnet script {file}", ""),
    ("F#", "fsx", "dotnet fsi {file}", ""),
    ("Visual Basic Script", "vbs", "cscript //nologo {file}", ""),
    ("Ruby", "rb", "ruby {file}", ""),
    ("PHP", "php", "php {file}", ""),
    ("Perl", "pl", "perl {file}", ""),
    ("Raku", "raku p6", "raku {file}", ""),
    ("Lua", "lua", "lua {file}", ""),
    ("R", "r", "Rscript {file}", ""),
    ("Julia", "jl", "julia {file}", ""),
    ("Dart", "dart", "dart run {file}", ""),
    ("Elixir", "ex exs", "elixir {file}", ""),
    ("Erlang", "erl escript", "escript {file}", ""),
    ("Gleam", "gleam", "gleam run", ""),
    ("Haskell", "hs", "runghc {file}", ""),
    ("OCaml", "ml", "ocaml {file}", ""),
    ("Common Lisp", "lisp lsp", "sbcl --script {file}", ""),
    ("Scheme", "scm", "guile {file}", ""),
    ("Racket", "rkt", "racket {file}", ""),
    ("Prolog", "pro", "swipl {file}", ""),
    ("Fortran", "f90 f95 f03 f", "gfortran {file} -o {out} && {out}", "gfortran {file} -o {out}.exe && {out}.exe"),
    ("COBOL", "cob cbl", "cobc -x -o {out} {file} && {out}", "cobc -x -o {out}.exe {file} && {out}.exe"),
    ("Pascal", "pas", "fpc -o{out} {file} && {out}", "fpc -o{out}.exe {file} && {out}.exe"),
    ("Ada", "adb", "gnatmake {file} -o {out} && {out}", ""),
    ("Assembly (NASM)", "asm", "nasm -f elf64 {file} -o {out}.o && ld {out}.o -o {out} && {out}", ""),
    ("Tcl", "tcl", "tclsh {file}", ""),
    ("Octave", "octave", "octave {file}", ""),
    ("AWK", "awk", "awk -f {file}", ""),
    ("Shell", "sh", "sh {file}", "bash {file}"),
    ("Bash", "bash", "bash {file}", ""),
    ("Zsh", "zsh", "zsh {file}", ""),
    ("Fish", "fish", "fish {file}", ""),
    ("PowerShell", "ps1", "pwsh -File {file}", "powershell -ExecutionPolicy Bypass -File {file}"),
    ("Batch", "bat cmd", "cmd /c {file}", "call {file}"),
    ("Solidity", "sol", "solc --bin {file}", ""),
    ("WebAssembly", "wasm wat", "wasmtime {file}", ""),
];

/// The user's own, from `languages.json` in the config folder.
pub fn custom_languages(config: &Config) -> Vec<Language> {
    fs::read(config.dir().join("languages.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// The user's languages, which win, followed by the built-in ones.
pub fn languages(config: &Config) -> Vec<Language> {
    let mut all = custom_languages(config);
    all.extend(LANGUAGES.iter().map(|(name, ext, run, win)| Language {
        name: name.to_string(),
        ext: ext.split(' ').map(String::from).collect(),
        run: run.to_string(),
        run_windows: (!win.is_empty()).then(|| win.to_string()),
    }));
    all
}

/// How to run this one file, if its language is known.
pub fn for_file(config: &Config, root: &Path, rel: &str) -> Result<Option<RunConfig>> {
    let path = resolve(root, rel)?;
    let Some(ext) = path.extension().map(|e| e.to_string_lossy().to_lowercase()) else { return Ok(None) };
    let langs = languages(config);
    let Some(lang) = langs.iter().find(|l| l.ext.iter().any(|e| e.eq_ignore_ascii_case(&ext))) else {
        return Ok(None);
    };
    let stem = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let out = scratch(root).join(format!("{stem}-{ext}"));
    if lang.template().contains("{out}") {
        fs::create_dir_all(scratch(root))?;
    }
    let parent = path.parent().unwrap_or(root);
    let command = expand(
        lang.template(),
        &[
            ("{file}", quote(&path.to_string_lossy())),
            ("{dir}", quote(&parent.to_string_lossy())),
            ("{name}", quote(&stem)),
            ("{out}", quote(&out.to_string_lossy())),
        ],
    );
    // A project with its own environment runs in it.
    let command = match (command.strip_prefix(python::DEFAULT), python::environment(root, parent)) {
        (Some(rest), Some(py)) if rest.starts_with(' ') => quote(&py.to_string_lossy()) + rest,
        _ => command,
    };
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    Ok(Some(checked(RunConfig { name, command, cwd: relative(root, parent), kind: Kind::File, missing: None })))
}

/// Everything runnable in the project: the user's configurations, then detected tasks.
pub fn for_project(root: &Path) -> Vec<RunConfig> {
    let mut out = custom(root);
    detect(root, "", &mut out);
    // Monorepos: also look one level down.
    if let Ok(entries) = crate::files::list(root, "") {
        for e in entries.iter().filter(|e| e.dir && !e.name.starts_with('.')) {
            if !["node_modules", "target", "build", "dist", "vendor", "venv"].contains(&e.name.as_str()) {
                detect(root, &e.path, &mut out);
            }
        }
    }
    out.truncate(200);
    out.into_iter().map(checked).collect()
}

fn custom_path(root: &Path) -> PathBuf {
    root.join(".ai-ide").join("run.json")
}

pub fn custom(root: &Path) -> Vec<RunConfig> {
    fs::read(custom_path(root)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save_custom(root: &Path, configs: &[RunConfig]) -> Result<()> {
    #[derive(Serialize)]
    struct Saved<'a> {
        name: &'a str,
        command: &'a str,
        cwd: &'a str,
    }
    for c in configs {
        resolve(root, &c.cwd)?;
    }
    let list: Vec<_> = configs.iter().map(|c| Saved { name: &c.name, command: &c.command, cwd: &c.cwd }).collect();
    fs::create_dir_all(root.join(".ai-ide"))?;
    let json = serde_json::to_string_pretty(&list).map_err(std::io::Error::from)?;
    Ok(fs::write(custom_path(root), json + "\n")?)
}

fn detect(root: &Path, sub: &str, out: &mut Vec<RunConfig>) {
    let dir = root.join(sub);
    let has = |f: &str| dir.join(f).is_file();
    let mut add = |name: &str, command: &str| {
        let name = if sub.is_empty() { name.to_owned() } else { format!("{name} ({sub})") };
        out.push(RunConfig { name, command: command.into(), cwd: sub.into(), kind: Kind::Project, missing: None });
    };

    if has("Cargo.toml") {
        for c in ["run", "test", "build", "clippy"] {
            add(&format!("cargo {c}"), &format!("cargo {c}"));
        }
    }
    if has("package.json") {
        let pm = [("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("bun.lock", "bun")]
            .iter()
            .find(|(f, _)| has(f))
            .map_or("npm", |(_, p)| p);
        #[derive(Deserialize)]
        struct Package {
            #[serde(default)]
            scripts: BTreeMap<String, String>,
        }
        let package = fs::read(dir.join("package.json")).ok().and_then(|b| serde_json::from_slice::<Package>(&b).ok());
        for script in package.map(|p| p.scripts).unwrap_or_default().keys() {
            add(&format!("{pm} run {script}"), &format!("{pm} run {}", quote(script)));
        }
        add(&format!("{pm} install"), &format!("{pm} install"));
    }
    if has("pom.xml") {
        let mvn = if cfg!(windows) && has("mvnw.cmd") { "mvnw.cmd" } else if cfg!(unix) && has("mvnw") { "sh ./mvnw" } else { "mvn" };
        for goal in ["package", "test", "clean install"] {
            add(&format!("mvn {goal}"), &format!("{mvn} {goal}"));
        }
        if fs::read_to_string(dir.join("pom.xml")).is_ok_and(|p| p.contains("spring-boot")) {
            add("mvn spring-boot:run", &format!("{mvn} spring-boot:run"));
        }
    }
    if has("build.gradle") || has("build.gradle.kts") {
        let gradle = if cfg!(windows) && has("gradlew.bat") { "gradlew.bat" } else if cfg!(unix) && has("gradlew") { "sh ./gradlew" } else { "gradle" };
        for task in ["run", "build", "test"] {
            add(&format!("gradle {task}"), &format!("{gradle} {task}"));
        }
    }
    if has("go.mod") {
        add("go run .", "go run .");
        add("go test ./...", "go test ./...");
    }
    let py = python::environment(root, &dir).map_or(python::DEFAULT.to_owned(), |p| quote(&p.to_string_lossy()));
    if has("manage.py") {
        add("Django runserver", &format!("{py} manage.py runserver"));
    }
    if has("pyproject.toml") || has("pytest.ini") || has("setup.py") {
        add("pytest", &format!("{py} -m pytest"));
    }
    if fs::read_dir(&dir).is_ok_and(|mut d| {
        d.any(|e| e.is_ok_and(|e| [".csproj", ".fsproj", ".sln"].iter().any(|x| e.file_name().to_string_lossy().ends_with(x))))
    }) {
        for c in ["run", "build", "test"] {
            add(&format!("dotnet {c}"), &format!("dotnet {c}"));
        }
    }
    if has("CMakeLists.txt") {
        add("cmake build", "cmake -S . -B build && cmake --build build");
    }
    if has("Package.swift") {
        add("swift run", "swift run");
        add("swift test", "swift test");
    }
    if has("build.zig") {
        add("zig build run", "zig build run");
    }
    if has("mix.exs") {
        add("mix run", "mix run");
        add("mix test", "mix test");
    }
    if has("pubspec.yaml") {
        add("dart run", "dart run");
    }
    if ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"].iter().any(|f| has(f)) {
        add("docker compose up", "docker compose up");
    }
    for mk in ["Makefile", "makefile", "GNUmakefile"] {
        if let Ok(text) = fs::read_to_string(dir.join(mk)) {
            for t in make_targets(&text) {
                add(&format!("make {t}"), &format!("make {t}"));
            }
            break;
        }
    }
}

fn make_targets(text: &str) -> Vec<&str> {
    let mut out: Vec<&str> = Vec::new();
    for line in text.lines() {
        let Some((target, rest)) = line.split_once(':') else { continue };
        let plain = !target.is_empty()
            && !target.starts_with('.')
            && target.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
        if plain && !rest.starts_with('=') && !out.contains(&target) {
            out.push(target);
        }
    }
    out.truncate(30);
    out
}

/// Notes the program a command starts with when it is not on PATH.
fn checked(mut c: RunConfig) -> RunConfig {
    let program = c.command.split_whitespace().next().unwrap_or("");
    let simple = !program.is_empty() && program.chars().all(|ch| ch.is_ascii_alphanumeric() || "-_+.".contains(ch));
    let builtin = ["cd", "echo", "export", "set", "call", "source", ".", "exec", "test"].contains(&program)
        || program.ends_with(".cmd")
        || program.ends_with(".bat");
    c.missing = (simple && !builtin && crate::tools::which(program).is_none()).then(|| program.to_owned());
    c
}

/// Folder for compiled single files: per user and per project, outside the project.
pub(crate) fn scratch(root: &Path) -> PathBuf {
    let base = dirs::cache_dir().unwrap_or_else(std::env::temp_dir);
    base.join("ai-ide").join("run").join(crate::project::key(root))
}

/// Replaces placeholders in one pass, so a file called `{out}` is not expanded again.
fn expand(template: &str, vars: &[(&str, String)]) -> String {
    let mut out = String::new();
    let mut rest = template;
    'outer: while !rest.is_empty() {
        for (key, value) in vars {
            if let Some(after) = rest.strip_prefix(key) {
                out.push_str(value);
                rest = after;
                continue 'outer;
            }
        }
        let c = rest.chars().next().unwrap();
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// Quotes one argument for the shell that [`crate::term`] uses to run commands.
pub fn quote(s: &str) -> String {
    if cfg!(windows) {
        // Runs from a batch file, where % must be doubled. File names cannot contain quotes.
        format!("\"{}\"", s.replace('%', "%%"))
    } else if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+:@".contains(c)) {
        s.to_owned()
    } else {
        format!("'{}'", s.replace('\'', r"'\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn file_commands_are_quoted() {
        let t = tempfile::tempdir().unwrap();
        let cfg = Config::at(t.path().join("cfg")).unwrap();
        let c = for_file(&cfg, t.path(), "a b/it's $(x) {out}.py").unwrap().unwrap();
        assert!(c.command.starts_with("python3 -u '"), "{}", c.command);
        assert!(c.command.ends_with(r"/a b/it'\''s $(x) {out}.py'"), "{}", c.command);
        assert_eq!(c.cwd, "a b");
        assert!(for_file(&cfg, t.path(), "README").unwrap().is_none());
        assert!(for_file(&cfg, t.path(), "x.unknownext").unwrap().is_none());
    }

    #[test]
    fn user_languages_win() {
        let t = tempfile::tempdir().unwrap();
        let cfg = Config::at(t.path().to_path_buf()).unwrap();
        fs::write(t.path().join("languages.json"), r#"[{"name":"Mi Py","ext":["py"],"run":"pypy {file}"}]"#).unwrap();
        let c = for_file(&cfg, t.path(), "x.py").unwrap().unwrap();
        assert!(c.command.starts_with("pypy "));
    }

    #[test]
    fn detects_projects() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("Makefile"), "CC := gcc\n.PHONY: all\nall: x\n\tcc a:b\nx.o: x.c\nall: y\n").unwrap();
        fs::create_dir(t.path().join("web")).unwrap();
        fs::write(t.path().join("web/package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
        save_custom(t.path(), &[RunConfig { name: "Mío".into(), command: "echo hi".into(), cwd: "".into(), kind: Kind::Custom, missing: None }]).unwrap();
        let names: Vec<_> = for_project(t.path()).into_iter().map(|c| (c.name, c.cwd)).collect();
        let s = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(names, [s("Mío", ""), s("make all", ""), s("make x.o", ""), s("npm run dev (web)", "web"), s("npm install (web)", "web")]);
    }

    #[test]
    fn extensions_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for e in LANGUAGES.iter().flat_map(|l| l.1.split(' ')) {
            assert!(seen.insert(e), "duplicated extension: {e}");
        }
    }
}
