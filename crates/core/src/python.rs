//! Which Python each part of a project uses. In a monorepo every subproject may have its own.

use crate::{relative, tools};
use std::{fs, path::{Path, PathBuf}};

pub const DEFAULT: &str = if cfg!(windows) { "python" } else { "python3" };

fn in_env(env: &Path) -> PathBuf {
    env.join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" })
}

fn env_of(dir: &Path) -> Option<PathBuf> {
    [".venv", "venv", "env"].iter().map(|d| in_env(&dir.join(d))).find(|p| p.is_file())
}

/// The virtual environment closest to a folder: its subproject's, else the one chosen in
/// the project settings, else the one in the project root.
pub fn environment(root: &Path, dir: &Path) -> Option<PathBuf> {
    let near = dir.ancestors().take_while(|d| *d != root && d.starts_with(root)).find_map(env_of);
    near.or_else(|| {
        let chosen = crate::project::settings(root).python;
        if chosen.is_empty() {
            return env_of(root);
        }
        let p = root.join(chosen);
        Some(if p.is_dir() { in_env(&p) } else { p }).filter(|p| p.is_file())
    })
}

pub fn interpreter(root: &Path, dir: &Path) -> Option<PathBuf> {
    environment(root, dir).or_else(|| tools::which(DEFAULT))
}

/// Where programs find the project's own modules: the subproject they are in and the project
/// root, with their `src` folders. Like other IDEs, so that `import app` works from any file.
pub fn search_path(root: &Path, dir: &Path) -> String {
    let own = dir.ancestors().take_while(|d| *d != root && d.starts_with(root)).find(|d| is_project(d));
    let mut paths: Vec<PathBuf> = own.into_iter().chain([root]).flat_map(|d| [d.to_path_buf(), d.join("src")]).filter(|d| d.is_dir()).collect();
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
            let exe = in_env(&r.join(env));
            fs::create_dir_all(exe.parent().unwrap()).unwrap();
            fs::write(exe, "").unwrap();
        }
        fs::create_dir_all(r.join("api/src")).unwrap();
        fs::create_dir_all(r.join("libs/x")).unwrap();
        fs::write(r.join("libs/x/pyproject.toml"), "").unwrap();
        assert_eq!(environment(r, &r.join("api/src")), Some(in_env(&r.join("api/.venv"))));
        assert_eq!(environment(r, &r.join("libs/x")), Some(in_env(&r.join(".venv"))));
        assert_eq!(subprojects(r), ["api", "libs/x"]);
        let path = search_path(r, &r.join("api/src"));
        let paths: Vec<_> = std::env::split_paths(&path).take(3).collect();
        assert_eq!(paths, [r.join("api"), r.join("api/src"), r.to_path_buf()]);
        assert!(is_command("'/a b/.venv/bin/python' -u x.py") && is_command("python3.12 x") && !is_command("pythonista x") && !is_command("npm start"));
    }
}
