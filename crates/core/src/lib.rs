//! IDE engine: everything that touches the machine, with no knowledge of HTTP or UI.

pub mod agents;
pub mod autoimport;
pub mod browser;
pub mod cli;
pub mod cloud;
pub mod config;
pub mod db;
pub mod debug;
pub mod dependencies;
pub mod docker;
pub mod files;
pub mod git;
pub mod history;
pub mod imports;
pub mod k8s;
pub mod libraries;
pub mod lsp;
pub mod project;
pub mod python;
pub mod run;
pub mod run_types;
pub mod search;
pub mod setup;
mod shell;
pub mod term;
pub mod tools;

use std::path::{Component, Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("No existe: {0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

pub(crate) fn invalid<T>(msg: impl Into<String>) -> Result<T> {
    Err(Error::Invalid(msg.into()))
}

/// Joins a project-relative path (always `/`-separated) onto the root, refusing to leave it.
pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf> {
    if !root.is_absolute() {
        return invalid("La raíz del proyecto debe ser una ruta absoluta");
    }
    let mut out = root.to_path_buf();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(p) => out.push(p),
            Component::CurDir => {}
            _ => return invalid(format!("Ruta no válida: {rel}")),
        }
    }
    Ok(out)
}

/// The inverse of [`resolve`]: a `/`-separated path relative to the root.
pub fn relative(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path).to_string_lossy();
    if cfg!(windows) { rel.replace('\\', "/") } else { rel.into_owned() }
}

/// A `Command` that never flashes a console window on Windows.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut c = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

/// Adds the usual toolchain directories to PATH. Apps started from a dock, a menu or a
/// service manager do not get the PATH the user's shell has. Call before starting threads.
pub fn extend_path() {
    let mut paths: Vec<PathBuf> =
        std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    let mut extra: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        for d in [".local/bin", ".cargo/bin", "go/bin", ".deno/bin", ".bun/bin", ".dotnet", ".ghcup/bin", ".opencode/bin"] {
            extra.push(home.join(d));
        }
    }
    if cfg!(unix) {
        for d in ["/usr/local/bin", "/usr/local/go/bin", "/opt/homebrew/bin", "/snap/bin"] {
            extra.push(d.into());
        }
    }
    for e in extra {
        if e.is_dir() && !paths.contains(&e) {
            paths.push(e);
        }
    }
    if let Ok(joined) = std::env::join_paths(paths) {
        std::env::set_var("PATH", joined);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_stays_inside_root() {
        let root = std::env::temp_dir();
        assert_eq!(resolve(&root, "a/./b.txt").unwrap(), root.join("a").join("b.txt"));
        assert_eq!(resolve(&root, "").unwrap(), root);
        for bad in ["../x", "a/../../x", "/etc/passwd"] {
            assert!(resolve(&root, bad).is_err(), "{bad}");
        }
        assert!(resolve(Path::new("rel"), "a").is_err());
    }
}
