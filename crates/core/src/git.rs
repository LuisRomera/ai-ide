//! Git through the user's own `git`, so their credentials, hooks and signing apply.

use crate::{files, history, invalid, resolve, Error, Result};
use serde::Serialize;
use std::{io::Write, path::Path, time::Duration};

#[derive(Debug, Default, Serialize)]
pub struct Status {
    pub repo: bool,
    pub branch: String,
    /// The commit where it is; empty before the first one.
    pub head: String,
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
    answer(command(root, args).stdin(std::process::Stdio::null()).output())
}

fn command(root: &Path, args: &[&str]) -> std::process::Command {
    let mut c = crate::command("git");
    c.arg("-C")
        .arg(root)
        .args(["-c", "core.quotepath=off"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        // Accept the proposed message instead of waiting for an editor nobody can see.
        .env("GIT_EDITOR", if cfg!(windows) { "cmd /c rem" } else { "true" })
        .env("GIT_MERGE_AUTOEDIT", "no");
    c
}

fn answer(out: std::io::Result<std::process::Output>) -> Result<String> {
    let out = out.map_err(|e| Error::Invalid(format!("No se pudo ejecutar git: {e}")))?;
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
    let head = git(root, &["rev-parse", "--verify", "--quiet", "HEAD"]).unwrap_or_default().trim().to_owned();
    Ok(Status { head, ..parse_status(&raw, prefix.trim_end_matches('\n')) })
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

/// Who wrote a line, when and in which commit.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Blame {
    /// Empty if it is not in any commit yet.
    pub hash: String,
    pub author: String,
    pub time: i64,
    pub subject: String,
}

/// With the text that is being written, if it is not the one of the disk.
pub fn blame(root: &Path, rel: &str, line: u32, text: Option<&str>) -> Result<Blame> {
    resolve(root, rel)?;
    let range = format!("{line},{line}");
    let mut args = vec!["blame", "--porcelain", "-L", &range];
    if text.is_some() { args.extend(["--contents", "-"]); }
    args.extend(["--", rel]);
    let mut c = command(root, &args);
    c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = c.spawn()?;
    let mut stdin = child.stdin.take();
    let out = std::thread::scope(|s| {
        s.spawn(move || if let (Some(w), Some(t)) = (stdin.as_mut(), text) { let _ = w.write_all(t.as_bytes()); });
        child.wait_with_output()
    });
    Ok(parse_blame(&answer(out)?))
}

fn parse_blame(raw: &str) -> Blame {
    let mut lines = raw.lines();
    let hash = lines.next().and_then(|l| l.split(' ').next()).unwrap_or_default();
    let mut b = Blame { hash: if hash.bytes().all(|b| b == b'0') { String::new() } else { hash.into() }, ..Default::default() };
    for l in lines.take_while(|l| !l.starts_with('\t')) {
        match l.split_once(' ') {
            Some(("author", v)) => b.author = v.into(),
            Some(("author-time", v)) => b.time = v.parse().unwrap_or(0),
            Some(("summary", v)) => b.subject = v.into(),
            _ => {}
        }
    }
    b
}

/// Asks the remote what is new, unless it was asked less than these minutes ago, here or in a
/// terminal. It never asks for a password. Says whether it did it.
pub fn fetch(root: &Path, minutes: u64) -> Result<bool> {
    if git(root, &["remote"])?.trim().is_empty() {
        return Ok(false);
    }
    let last = root.join(git(root, &["rev-parse", "--git-path", "FETCH_HEAD"])?.trim());
    let age = last.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
    if age.is_some_and(|a| a < Duration::from_secs(minutes * 60)) {
        return Ok(false);
    }
    let mut c = command(root, &["fetch", "--quiet"]);
    c.env("GIT_ASKPASS", "true").env("SSH_ASKPASS_REQUIRE", "never").env("GCM_INTERACTIVE", "never");
    if std::env::var_os("GIT_SSH_COMMAND").is_none() && git(root, &["config", "core.sshCommand"]).is_err() {
        c.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=15");
    }
    answer(c.stdin(std::process::Stdio::null()).output())?;
    Ok(true)
}

/// Of these, only the name is told.
pub(crate) fn is_secret(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    let end = name.rsplit_once('.').map_or("", |n| n.1);
    (name.starts_with(".env") && !name.ends_with(".example")) || name.starts_with("id_") || name.starts_with("credentials") || name.starts_with("secret") || [".npmrc", ".pypirc", ".netrc", ".git-credentials"].contains(&name.as_str())
        || ["pem", "key", "p12", "pfx", "jks", "keystore", "tfstate", "tfvars"].contains(&end)
}
/// What programs write, where there is nothing to tell.
fn is_made(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.ends_with(".lock") || name.ends_with(".min.js") || name.ends_with(".map") || name.ends_with(".svg") || ["package-lock.json", "pnpm-lock.yaml", "go.sum"].contains(&name)
}
fn cut(text: &str, most: usize) -> String {
    match text.char_indices().nth(most) { Some((at, _)) => format!("{}\n[…]", &text[..at]), None => text.to_owned() }
}

/// What would be committed, for somebody who has to write the message: the changes, and how the last messages were.
pub fn describe(root: &Path, paths: &[String], amend: bool) -> Result<(String, String)> {
    for p in paths {
        resolve(root, p)?;
    }
    const EMPTY: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    let base = if amend { "HEAD~1" } else { "HEAD" };
    let base = if git(root, &["rev-parse", "--verify", "--quiet", base]).is_ok() { base } else { EMPTY };
    let mut all: Vec<String> = paths.to_vec();
    if amend {
        all.extend(git(root, &["diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "--relative", "HEAD"])?.lines().map(str::to_owned));
        all.sort();
        all.dedup();
    }
    // The same room for each one, so that a big file does not hide the others.
    let room = (60_000 / all.len().max(1)).clamp(600, 16_000);
    let mut out = String::new();
    for p in &all {
        if out.len() > 70_000 {
            out += &format!("{p}: changed\n");
            continue;
        }
        if is_secret(p) || is_made(p) {
            out += &format!("{p}: changed (content not shown)\n");
            continue;
        }
        let known = git(root, &["ls-files", "--error-unmatch", "--", p]).is_ok() || git(root, &["cat-file", "-e", &format!("{base}:./{p}")]).is_ok();
        let text = if known {
            git(root, &["diff", "--no-color", "--no-ext-diff", "--relative", base, "--", p])?
        } else {
            let bytes = std::fs::read(root.join(p)).unwrap_or_default();
            if bytes.contains(&0) { format!("{p}: new binary file\n") } else { format!("{p}: new file\n{}\n", String::from_utf8_lossy(&bytes)) }
        };
        out += &cut(&text, room);
        out.push('\n');
    }
    let log = git(root, &["log", "-12", "--no-merges", "--format=%B%x00"]).unwrap_or_default();
    let log: Vec<String> = log.split('\0').map(str::trim).filter(|m| !m.is_empty()).map(|m| cut(m, 500)).collect();
    Ok((out, log.join("\n---\n")))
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

/// Takes the changes of these paths back to the last commit. New files stop being added and, with
/// `erase`, go to the trash. What is lost is kept in the local history, or in the trash if it cannot be there.
pub fn rollback(root: &Path, paths: &[String], erase: bool) -> Result<()> {
    for p in paths {
        resolve(root, p)?;
    }
    let (mut back, mut new, mut gone) = (Vec::new(), Vec::new(), Vec::new());
    for c in status(root)?.changes.into_iter().filter(|c| paths.contains(&c.path)) {
        match c.status {
            '?' if erase => gone.push(c.path),
            '?' => {}
            'R' => {
                back.extend(c.from);
                gone.push(c.path.clone());
                new.push(c.path);
            }
            _ => back.push(c.path),
        }
    }
    // Those that the last commit does not have cannot be taken from it.
    let mut known = std::collections::HashSet::new();
    for some in back.chunks(200) {
        let some: Vec<&str> = some.iter().map(String::as_str).collect();
        let out = git(root, &[&["ls-tree", "-z", "--name-only", "HEAD", "--"], some.as_slice()].concat()).unwrap_or_default();
        known.extend(out.split('\0').map(str::to_owned));
    }
    let (back, added): (Vec<String>, Vec<String>) = back.into_iter().partition(|p| known.contains(p));
    if erase {
        gone.extend(added.iter().cloned());
    }
    new.extend(added);
    for p in &back {
        let file = root.join(p);
        if file.symlink_metadata().is_ok_and(|m| m.is_file()) && !history::keep(root, p, &std::fs::read(&file)?) {
            to_trash(root, p)?;
        }
    }
    for p in &gone {
        if root.join(p).symlink_metadata().is_ok() {
            to_trash(root, p)?;
        }
    }
    for (args, list) in [(&["rm", "--cached", "-f", "-q", "--ignore-unmatch", "--"][..], &new), (&["checkout", "HEAD", "--"][..], &back)] {
        for some in list.chunks(200) {
            let some: Vec<&str> = some.iter().map(String::as_str).collect();
            git(root, &[args, some.as_slice()].concat())?;
        }
    }
    Ok(())
}

fn to_trash(root: &Path, rel: &str) -> Result<()> {
    // The tests are not to fill the trash of whoever runs them.
    if cfg!(test) { Ok(std::fs::remove_file(root.join(rel))?) } else { files::delete(root, rel) }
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
    fn blames_and_describes() {
        let b = parse_blame("0123abcd 1 1 1\nauthor Ana Ruiz\nauthor-time 1700000000\nsummary Uno\nfilename a\n\tauthor otro\n");
        assert_eq!(b, Blame { hash: "0123abcd".into(), author: "Ana Ruiz".into(), time: 1_700_000_000, subject: "Uno".into() });
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let set = |a: &[&str]| git(root, a).unwrap();
        set(&["init", "-q"]);
        set(&["config", "user.name", "t"]);
        set(&["config", "user.email", "t@example.com"]);
        fs::write(root.join("a.txt"), "uno\ndos\n").unwrap();
        fs::write(root.join(".env"), "CLAVE=1234\n").unwrap();
        let all = ["a.txt".to_owned(), ".env".to_owned()];
        // Before the first commit.
        let (diff, log) = describe(root, &all, false).unwrap();
        assert!(diff.contains("dos") && diff.contains(".env") && !diff.contains("1234") && log.is_empty(), "{diff}");
        commit(root, &all, "Primero", false).unwrap();
        fs::write(root.join("a.txt"), "uno\ntres\n").unwrap();
        let (diff, log) = describe(root, &all[..1], false).unwrap();
        assert!(diff.contains("-dos\n+tres") && log == "Primero", "{diff}");
        assert!(describe(root, &[], true).unwrap().0.contains("+uno"));
        assert_eq!(blame(root, "a.txt", 1, None).unwrap().subject, "Primero");
        assert_eq!(blame(root, "a.txt", 2, None).unwrap().hash, "");
        assert_eq!(blame(root, "a.txt", 2, Some("nuevo\nuno\n")).unwrap().subject, "Primero");
        assert!(!fetch(root, 15).unwrap());
    }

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
        rollback(r, &["a".into()], false).unwrap();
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

    #[test]
    fn takes_back_only_what_is_chosen() {
        let t = tempfile::tempdir().unwrap();
        let top = t.path();
        init(top).unwrap();
        for (k, v) in [("user.name", "t"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            git(top, &["config", k, v]).unwrap();
        }
        // The project is a folder of the repository.
        let r = &top.join("sub");
        fs::create_dir(r).unwrap();
        for f in ["a", "b", "gone", "old", "[x]"] {
            fs::write(r.join(f), format!("{f} 1\n2\n3\n4\n")).unwrap();
        }
        let names = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        commit(r, &names(&["a", "b", "gone", "old", "[x]"]), "uno", false).unwrap();
        let left = || status(r).unwrap().changes.into_iter().map(|c| format!("{}{}", c.status, c.path)).collect::<Vec<_>>();
        let change = || {
            for f in ["a", "b", "[x]", "added", "new"] {
                fs::write(r.join(f), "otro\n").unwrap();
            }
            let _ = fs::remove_file(r.join("gone"));
            if r.join("old").exists() {
                git(r, &["mv", "old", "moved"]).unwrap();
            }
            git(r, &["add", "a", "added"]).unwrap();
        };
        change();
        rollback(r, &names(&["a", "gone", "added", "new", "moved"]), false).unwrap();
        assert_eq!(left(), ["M[x]", "Mb", "?added", "?new"]);
        assert!(r.join("old").exists() && !r.join("moved").exists() && r.join("gone").exists());
        assert!(fs::read_to_string(r.join("a")).unwrap().starts_with("a 1"));

        change();
        rollback(r, &names(&["a", "[x]", "gone", "added", "new", "moved", "nada"]), true).unwrap();
        assert_eq!(left(), ["Mb"]);
        assert!(!r.join("added").exists() && !r.join("new").exists());
        assert!(rollback(r, &names(&["../fuera"]), true).is_err());

        // In the middle of a conflict.
        commit(r, &names(&["b"]), "dos", false).unwrap();
        git(r, &["switch", "-q", "-c", "otra", "HEAD~1"]).unwrap();
        fs::write(r.join("b"), "de otra\n").unwrap();
        commit(r, &names(&["b"]), "tres", false).unwrap();
        assert!(git(r, &["merge", "-"]).is_err());
        assert_eq!(left(), ["Ub"]);
        rollback(r, &names(&["b"]), false).unwrap();
        assert_eq!((left().len(), fs::read_to_string(r.join("b")).unwrap().as_str()), (0, "de otra\n"));
    }
}
