//! Git through the user's own `git`, so their credentials, hooks and signing apply.

use crate::{invalid, resolve, Error, Result};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Default, Serialize)]
pub struct Status {
    pub repo: bool,
    pub branch: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changes: Vec<Change>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Change {
    pub path: String,
    /// Previous path of a renamed file.
    pub from: Option<String>,
    /// `A` added, `M` modified, `D` deleted, `R` renamed, `?` untracked, `U` conflicted.
    pub status: char,
}

fn git(root: &Path, args: &[&str]) -> Result<String> {
    let out = crate::command("git")
        .arg("-C")
        .arg(root)
        .args(["-c", "core.quotepath=off"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        // Accept the proposed message instead of waiting for an editor nobody can see.
        .env("GIT_EDITOR", if cfg!(windows) { "cmd /c rem" } else { "true" })
        .env("GIT_MERGE_AUTOEDIT", "no")
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| Error::Invalid(format!("No se pudo ejecutar git: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let text = if err.trim().is_empty() { String::from_utf8_lossy(&out.stdout) } else { err };
        return invalid(text.trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn status(root: &Path) -> Result<Status> {
    // Git reports paths from the top of the repository; the project may be a subfolder.
    let Ok(prefix) = git(root, &["rev-parse", "--show-prefix"]) else { return Ok(Status::default()) };
    let raw = git(root, &["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all", "--", "."])?;
    Ok(parse_status(&raw, prefix.trim_end_matches('\n')))
}

fn parse_status(raw: &str, prefix: &str) -> Status {
    let mut st = Status { repo: true, ..Default::default() };
    let local = |p: &str| p.strip_prefix(prefix).unwrap_or(p).to_owned();
    let mut parts = raw.split('\0').filter(|s| !s.is_empty());
    while let Some(p) = parts.next() {
        if let Some(head) = p.strip_prefix("## ") {
            let head = head.strip_prefix("No commits yet on ").unwrap_or(head);
            let (names, counts) = head.split_once(" [").unwrap_or((head, ""));
            let (branch, upstream) = names.split_once("...").map_or((names, None), |(b, u)| (b, Some(u)));
            st.branch = branch.to_owned();
            st.upstream = upstream.map(str::to_owned);
            for c in counts.trim_end_matches(']').split(", ") {
                match c.split_once(' ') {
                    Some(("ahead", n)) => st.ahead = n.parse().unwrap_or(0),
                    Some(("behind", n)) => st.behind = n.parse().unwrap_or(0),
                    _ => {}
                }
            }
            continue;
        }
        let (Some(code), Some(path)) = (p.get(..2), p.get(3..)) else { continue };
        let from = code.contains(['R', 'C']).then(|| parts.next().map(local)).flatten();
        let status = match code {
            "??" => '?',
            "DD" | "AA" => 'U',
            c if c.contains('U') => 'U',
            c if c.contains('R') => 'R',
            c if c.contains('D') => 'D',
            c if c.contains(['A', 'C']) => 'A',
            _ => 'M',
        };
        st.changes.push(Change { path: local(path), from, status });
    }
    st
}

/// A file as it is in the last commit; empty if it is not there.
pub fn original(root: &Path, rel: &str) -> Result<String> {
    resolve(root, rel)?;
    Ok(git(root, &["show", &format!("HEAD:./{rel}")]).unwrap_or_default())
}

/// Commits exactly these paths, leaving anything else that was staged as it was.
pub fn commit(root: &Path, paths: &[String], message: &str, amend: bool) -> Result<String> {
    if message.trim().is_empty() {
        return invalid("Escribe un mensaje de commit");
    }
    if paths.is_empty() && !amend {
        return invalid("Selecciona al menos un archivo");
    }
    for p in paths {
        resolve(root, p)?;
    }
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    // `add` fails on a path that is gone from both disk and index (the old side of a staged
    // rename), and `commit` already knows about those.
    let present: Vec<&str> = paths
        .iter()
        .copied()
        .filter(|p| root.join(p).symlink_metadata().is_ok() || git(root, &["ls-files", "--error-unmatch", "--", p]).is_ok())
        .collect();
    if !present.is_empty() {
        git(root, &[&["add", "-A", "--"], present.as_slice()].concat())?;
    }
    let amend: &[&str] = if amend { &["--amend"] } else { &[] };
    git(root, &[&["commit", "--only", "-m", message], amend, &["--"], paths.as_slice()].concat())?;
    Ok(git(root, &["log", "-1", "--format=%h %s"])?.trim().to_owned())
}

/// Returns a tracked file to the last commit.
pub fn revert(root: &Path, rel: &str) -> Result<()> {
    resolve(root, rel)?;
    git(root, &["checkout", "HEAD", "--", rel]).map(drop)
}

pub fn branches(root: &Path) -> Result<Vec<String>> {
    let out = git(root, &["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"])?;
    Ok(out.lines().map(str::to_owned).collect())
}

pub fn switch(root: &Path, branch: &str, create: bool) -> Result<()> {
    if branch.is_empty() || branch.starts_with('-') {
        return invalid("Nombre de rama no válido");
    }
    if create {
        git(root, &["switch", "-c", branch]).map(drop)
    } else {
        git(root, &["switch", branch]).map(drop)
    }
}

/// Runs any git command; the user has a terminal, so this allows nothing new.
pub fn run(root: &Path, args: &[String]) -> Result<String> {
    git(root, &args.iter().map(String::as_str).collect::<Vec<_>>())
}

pub fn init(root: &Path) -> Result<()> {
    git(root, &["init"]).map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn parses_branch_and_changes() {
        let raw = "## main...origin/main [ahead 2, behind 1]\0 M sub/a b.txt\0R  sub/new\0sub/old\0?? sub/ñ\0UU sub/c\0";
        let s = parse_status(raw, "sub/");
        assert_eq!((s.branch.as_str(), s.upstream.as_deref(), s.ahead, s.behind), ("main", Some("origin/main"), 2, 1));
        let got: Vec<_> = s.changes.iter().map(|c| (c.path.as_str(), c.from.as_deref(), c.status)).collect();
        assert_eq!(got, [("a b.txt", None, 'M'), ("new", Some("old"), 'R'), ("ñ", None, '?'), ("c", None, 'U')]);
    }

    #[test]
    fn commits_only_the_selected_paths() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        assert!(!status(r).unwrap().repo);
        init(r).unwrap();
        git(r, &["config", "user.name", "t"]).unwrap();
        git(r, &["config", "user.email", "t@example.com"]).unwrap();
        git(r, &["config", "commit.gpgsign", "false"]).unwrap();
        // On Windows, Git changes the ends of the lines by default.
        git(r, &["config", "core.autocrlf", "false"]).unwrap();
        for f in ["a", "b", "[x]"] {
            fs::write(r.join(f), "1\n").unwrap();
        }
        commit(r, &["a".into(), "[x]".into()], "primero", false).unwrap();
        let left: Vec<_> = status(r).unwrap().changes.into_iter().map(|c| c.path).collect();
        assert_eq!(left, ["b"]);

        fs::write(r.join("a"), "2\n").unwrap();
        assert_eq!(original(r, "a").unwrap(), "1\n");
        assert_eq!(original(r, "b").unwrap(), "");
        revert(r, "a").unwrap();
        assert_eq!(fs::read_to_string(r.join("a")).unwrap(), "1\n");

        git(r, &["mv", "a", "z"]).unwrap();
        fs::remove_file(r.join("[x]")).unwrap();
        commit(r, &["z".into(), "a".into(), "[x]".into()], "mover y borrar", false).unwrap();
        assert_eq!(status(r).unwrap().changes.len(), 1);
        commit(r, &[], "otro mensaje", true).unwrap();
        assert_eq!(run(r, &["log".into(), "--format=%s".into()]).unwrap(), "otro mensaje\nprimero\n");
        assert_eq!(status(r).unwrap().changes.len(), 1);

        switch(r, "otra", true).unwrap();
        assert_eq!(status(r).unwrap().branch, "otra");
        assert_eq!(branches(r).unwrap().len(), 2);
        assert!(switch(r, "--orphan", false).is_err());
        assert!(commit(r, &["b".into()], " ", false).is_err());
    }
}
