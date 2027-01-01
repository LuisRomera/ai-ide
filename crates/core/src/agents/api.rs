//! The IDE's own agent, for any model that is reached through an API: what it can do, what it
//! has to ask before, and its conversations, which are kept here.

use super::{all_instructions, chat::{diff, read, shorten, Chat, Diff, Item, Usage}, claude::Kept, is_id, now};
use crate::{cli, invalid, project, python, relative, search, shell, tools, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, fmt::Write as _, fs, io::{BufRead, Read}, path::{Component, Path, PathBuf}, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex}, time::{Duration, Instant}};

// ---------- Who serves the models ----------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Provider {
    pub id: String,
    pub name: String,
    /// `anthropic` or `openai`: how it is spoken to. Nearly everybody understands the second.
    pub kind: String,
    pub url: String,
    /// The key, or `$NAME` for that of a variable.
    pub key: String,
    /// Names of models that it does not list.
    pub models: Vec<String>,
    /// Tokens that fit, when it does not say so.
    pub context: u64,
}

impl Provider {
    pub fn secret(&self) -> String {
        match self.key.strip_prefix('$') { Some(name) => std::env::var(name).unwrap_or_default(), None => self.key.clone() }
    }
    /// Some need to get back what the model thought, and others do not accept it.
    pub fn wants_thoughts(&self) -> bool {
        self.url.contains("deepseek") || self.url.contains("openrouter")
    }
}

// ---------- What the model can do ----------

#[derive(Clone)]
pub struct Ability { pub name: &'static str, pub about: &'static str, pub input: Value }

/// Those of the agent itself, and those of the IDE.
pub fn abilities() -> Vec<Ability> {
    [own(), super::ide::abilities()].concat()
}
fn own() -> Vec<Ability> {
    let object = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false });
    let (text, number) = (|d: &str| json!({ "type": "string", "description": d }), |d: &str| json!({ "type": "integer", "description": d }));
    let path = || text("Path of the file, relative to the project root");
    vec![
        Ability { name: "read_file", about: "Reads a text file of the project. Each line comes with its number and a tab, which are not part of the file. Read a file before you change it.", input: object(json!({ "path": path(), "offset": number("First line to read, from 1"), "limit": number("How many lines to read; 2000 if missing") }), &["path"]) },
        Ability { name: "list_files", about: "Lists the files of the project, or of one of its folders, leaving out those ignored by git. Use `pattern` to find files by name.", input: object(json!({ "path": text("Folder, relative to the project root; empty for all"), "pattern": text("Only the paths that contain this text, or match it if it has * or **, such as src/**/*.rs") }), &[]) },
        Ability { name: "search", about: "Looks for text in all the files of the project. Gives the path, the line number and the line.", input: object(json!({ "query": text("What to look for"), "regex": { "type": "boolean", "description": "It is a regular expression" }, "case_sensitive": { "type": "boolean" }, "path": text("Only inside this folder or file") }), &["query"]) },
        Ability { name: "edit_file", about: "Replaces a piece of a file with another. `old_text` has to be exactly as it is in the file, spaces included, and be there only once unless `replace_all` is true: include the lines around it if needed.", input: object(json!({ "path": path(), "old_text": text("The text that is there now"), "new_text": text("The text that takes its place"), "replace_all": { "type": "boolean" } }), &["path", "old_text", "new_text"]) },
        Ability { name: "write_file", about: "Creates a file, or replaces all its content. To change part of a file use edit_file.", input: object(json!({ "path": path(), "content": text("All the content of the file") }), &["path", "content"]) },
        Ability { name: "run_command", about: if cfg!(windows) { "Runs a PowerShell command in the project root and gives what it writes. It ends with everything it started, so it is not for programs that go on, such as servers." } else { "Runs a shell command in the project root and gives what it writes. It ends with everything it started, so it is not for programs that go on, such as servers." }, input: object(json!({ "command": text("The command"), "timeout": number("Seconds to wait before stopping it; 120 if missing, 600 at most") }), &["command"]) },
    ]
}

/// What a tool does and with what.
pub fn describe(name: &str, input: &Value) -> (&'static str, String) {
    let t = |k: &str| input[k].as_str().unwrap_or_default().to_owned();
    match name {
        "read_file" => ("read", t("path")),
        "edit_file" | "write_file" => ("edit", t("path")),
        "run_command" => ("execute", t("command")),
        "search" => ("search", t("query")),
        "list_files" => ("search", [t("path"), t("pattern")].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ")),
        _ => ("other", super::ide::summary(name, input)),
    }
}

/// Checks what the model has written against what the tool takes: it can come cut or wrong.
pub fn check(name: &str, input: &Value) -> std::result::Result<(), String> {
    let Some(a) = abilities().into_iter().find(|a| a.name == name) else { return Err(format!("There is no tool named {name}")) };
    let Some(given) = input.as_object() else { return Err("INVALID_JSON: the input is not a JSON object".into()) };
    for r in a.input["required"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        if !given.contains_key(r) { return Err(format!("Missing `{r}`")); }
    }
    for (k, v) in given.iter().filter(|(_, v)| !v.is_null()) {
        let right = match a.input["properties"][k]["type"].as_str() { Some("string") => v.is_string(), Some("integer") => v.is_u64(), Some("boolean") => v.is_boolean(), Some("object") => v.is_object(), Some("array") => v.as_array().is_some_and(|a| a.iter().all(Value::is_string)), _ => return Err(format!("There is no `{k}`")) };
        if !right { return Err(format!("`{k}` has the wrong type")); }
        if let Some(of) = a.input["properties"][k]["enum"].as_array() { if !of.contains(v) { return Err(format!("`{k}` has to be one of {}", json!(of))); } }
    }
    Ok(())
}

#[derive(Debug, PartialEq)]
pub enum May { Yes, Ask, No }

/// Whether a tool can go ahead. `mode` is that of the conversation, with the names of Claude Code.
pub fn may(root: &Path, mode: &str, allowed: &BTreeSet<String>, name: &str, input: &Value) -> May {
    let kind = describe(name, input).0;
    if mode == "plan" && ["edit", "execute"].contains(&kind) {
        return May::No;
    }
    if mode == super::acp::FREE {
        return May::Yes;
    }
    match kind {
        "execute" => if allowed.contains(input["command"].as_str().unwrap_or_default()) { May::Yes } else { May::Ask },
        // What is out of the project, or runs by itself, is always asked.
        _ if !is_inside(root, input["path"].as_str().unwrap_or_default()) => May::Ask,
        "edit" => if mode == "acceptEdits" { May::Yes } else { May::Ask },
        _ => May::Yes,
    }
}

fn place(root: &Path, path: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for c in root.join(path).components() {
        match c { Component::ParentDir => { out.pop(); } Component::CurDir => {} c => out.push(c) }
    }
    out
}
/// In the project, and not where git runs things by itself.
pub fn is_inside(root: &Path, path: &str) -> bool {
    let p = place(root, path);
    // Links may go out: what counts is the first folder that exists.
    let (real, top) = (p.ancestors().find_map(|a| a.canonicalize().ok()), root.canonicalize());
    let inside = matches!((real, top), (Some(r), Ok(t)) if r.starts_with(&t)) && p.starts_with(root);
    inside && !p.strip_prefix(root).is_ok_and(|r| r.components().next().is_some_and(|c| c.as_os_str() == ".git"))
}

/// How a file would be after a tool. What it says when it cannot be is for the model.
pub fn proposed(root: &Path, name: &str, input: &Value) -> std::result::Result<(String, Option<String>, String), String> {
    let t = |k: &str| input[k].as_str().unwrap_or_default();
    let (path, p) = (t("path").to_owned(), place(root, t("path")));
    if p.is_dir() {
        return Err(format!("{path} is a folder"));
    }
    let now = read(&p);
    if now.is_none() && p.exists() {
        return Err(format!("{path} is not a text file, or it is too big"));
    }
    if name == "write_file" {
        return Ok((path, now, t("content").into()));
    }
    let Some(text) = now else { return Err(format!("{path} does not exist")) };
    let (mut old, mut new) = (t("old_text").to_owned(), t("new_text").to_owned());
    if old.is_empty() || old == new {
        return Err("`old_text` and `new_text` have to be different, and the first one not empty".into());
    }
    // Models always end lines in the same way.
    if text.contains("\r\n") && !old.contains('\r') {
        (old, new) = (old.replace('\n', "\r\n"), new.replace('\n', "\r\n"));
    }
    match text.matches(&old).count() {
        0 => Err(format!("`old_text` is not in {path}. Read the file again and copy it exactly")),
        n if n > 1 && input["replace_all"] != true => Err(format!("`old_text` is {n} times in {path}. Include more lines around it, or use replace_all")),
        _ => Ok((path, Some(text.clone()), text.replace(&old, &new))),
    }
}

/// The change that a tool would make, to show it.
pub fn preview(root: &Path, name: &str, input: &Value) -> Option<Diff> {
    let (path, old, new) = proposed(root, name, input).ok()?;
    Some(Diff { path, created: old.is_none(), ..diff(old.as_deref().unwrap_or(""), &new) })
}

/// Does it, and gives what the model has to know.
pub fn act(root: &Path, name: &str, input: &Value, stop: &AtomicBool, show: &dyn Fn(&str)) -> std::result::Result<String, String> {
    let t = |k: &str| input[k].as_str().unwrap_or_default();
    let n = |k: &str, or: u64| input[k].as_u64().unwrap_or(or);
    match name {
        "read_file" => {
            let p = place(root, t("path"));
            if p.is_dir() { return Err(format!("{} is a folder: use list_files", t("path"))); }
            if !p.exists() { return Err(format!("{} does not exist", t("path"))); }
            let Some(text) = read(&p) else { return Err("It is not a text file, or it is too big".into()) };
            let (from, limit) = (n("offset", 1).max(1) as usize, n("limit", 2000) as usize);
            let all = text.lines().count();
            let mut out = String::new();
            for (i, l) in text.lines().enumerate().skip(from - 1).take(limit) {
                let _ = writeln!(out, "{}\t{}", i + 1, if l.len() > 2000 { shorten(l, 2000) } else { l.into() });
                if out.len() > 200_000 { let _ = writeln!(out, "[cut here: read from line {}]", i + 2); return Ok(out); }
            }
            if from - 1 + limit < all { let _ = writeln!(out, "[the file has {all} lines]"); }
            Ok(if out.is_empty() { "[empty]".into() } else { out })
        }
        "list_files" => {
            let (dir, pattern) = (t("path").trim_matches('/').trim_start_matches("./"), t("pattern"));
            let fits = glob(pattern);
            let all: Vec<String> = search::files(root).into_iter().filter(|f| (dir.is_empty() || dir == "." || f.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))) && fits(f)).collect();
            let mut out = all.iter().take(1000).cloned().collect::<Vec<_>>().join("\n");
            if all.len() > 1000 { let _ = write!(out, "\n[and {} more: use `path` or `pattern`]", all.len() - 1000); }
            Ok(if out.is_empty() { "No files".into() } else { out })
        }
        "search" => {
            let q = serde_json::from_value(json!({ "q": t("query"), "case": input["case_sensitive"] == true, "word": false, "regex": input["regex"] == true })).map_err(|e| e.to_string())?;
            let dir = t("path").trim_matches('/').trim_start_matches("./");
            let found = search::text(root, &q).map_err(|e| e.to_string())?;
            let all: Vec<_> = found.hits.iter().filter(|h| dir.is_empty() || dir == "." || h.path == dir || h.path.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))).collect();
            let mut out = all.iter().take(200).map(|h| format!("{}:{}: {}", h.path, h.line, h.text.trim())).collect::<Vec<_>>().join("\n");
            if all.len() > 200 || found.truncated { out += "\n[there are more: be more specific]"; }
            Ok(if out.is_empty() { "Nothing found".into() } else { out })
        }
        "edit_file" | "write_file" => {
            let (path, old, new) = proposed(root, name, input)?;
            let p = place(root, &path);
            let wrong = |e: std::io::Error| e.to_string();
            if let (Some(old), true) = (&old, p.starts_with(root)) { crate::history::record(root, &relative(root, &p), old.as_bytes()); }
            if let Some(dir) = p.parent() { fs::create_dir_all(dir).map_err(wrong)?; }
            fs::write(&p, &new).map_err(wrong)?;
            Ok(if old.is_some() { format!("{path} changed") } else { format!("{path} created") })
        }
        "run_command" => run(root, t("command"), n("timeout", 120).clamp(1, 600), stop, show),
        _ => Err(format!("There is no tool named {name}")),
    }
}

/// `*` inside a name, `**` through folders; without them, any part of the path.
fn glob(pattern: &str) -> Box<dyn Fn(&str) -> bool> {
    if !pattern.contains('*') {
        let p = pattern.to_lowercase();
        return Box::new(move |f| f.to_lowercase().contains(&p));
    }
    let re = regex::escape(pattern.trim_start_matches("./")).replace(r"\*\*/", "(?:.*/)?").replace(r"\*\*", ".*").replace(r"\*", "[^/]*");
    let whole = if pattern.contains('/') { format!("^{re}$") } else { format!("(?:^|/){re}$") };
    match regex::Regex::new(&whole) { Ok(r) => Box::new(move |f| r.is_match(f)), Err(_) => Box::new(|_| false) }
}

fn run(root: &Path, command: &str, seconds: u64, stop: &AtomicBool, show: &dyn Fn(&str)) -> std::result::Result<String, String> {
    let mut c = if cfg!(windows) {
        let mut c = crate::command("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        c
    } else {
        let mut c = crate::command(tools::which("bash").unwrap_or_else(|| "sh".into()));
        c.args(["-c", command]);
        c
    };
    c.current_dir(root).envs(tools::env());
    if let Some(e) = python::for_terminal(root, root) { c.envs(shell::variables(&e)); }
    // Nobody is there to move through pages or to answer.
    c.envs([("PAGER", "cat"), ("GIT_PAGER", "cat"), ("GIT_TERMINAL_PROMPT", "0"), ("TERM", "dumb"), ("NO_COLOR", "1")]);
    finish(c, seconds, stop, show)
}

/// Runs something to its end, and gives all that it writes.
pub fn finish(c: std::process::Command, seconds: u64, stop: &AtomicBool, show: &dyn Fn(&str)) -> std::result::Result<String, String> {
    let (mut run, mut from) = cli::start_joined_with(c).map_err(|e| e.to_string())?;
    let said = Arc::new(Mutex::new(Vec::new()));
    let to = said.clone();
    let reader = std::thread::spawn(move || {
        let mut b = [0; 8192];
        while let Ok(n @ 1..) = from.read(&mut b) {
            let mut all = to.lock().unwrap();
            all.extend_from_slice(&b[..n]);
            // Of something that never stops writing, what counts is the end.
            if all.len() > 4_000_000 { all.drain(..3_000_000); }
        }
    });
    let (start, mut shown, mut end) = (Instant::now(), 0, None);
    let text = || String::from_utf8_lossy(&said.lock().unwrap()).into_owned();
    while end.is_none() && start.elapsed() < Duration::from_secs(seconds) && !stop.load(Ordering::Relaxed) {
        end = run.0.try_wait().map_err(|e| e.to_string())?;
        if end.is_none() {
            std::thread::sleep(Duration::from_millis(if start.elapsed().as_millis() < 500 { 10 } else { 120 }));
            let len = said.lock().unwrap().len();
            if len != shown && start.elapsed().as_millis() > 500 { shown = len; show(&text()); }
        }
    }
    drop(run);
    for _ in 0..50 { if reader.is_finished() { break; } std::thread::sleep(Duration::from_millis(5)); }
    let out = shorten(text().trim_end(), 30_000);
    let note = match end {
        Some(s) if s.success() => return Ok(if out.is_empty() { "[no output]".into() } else { out }),
        Some(s) => s.code().map_or("[ended by a signal]".into(), |c| format!("[exit code {c}]")),
        None if stop.load(Ordering::Relaxed) => "[stopped by the user]".into(),
        None => format!("[stopped after {seconds} seconds]"),
    };
    Err(format!("{out}\n{note}").trim().into())
}

// ---------- What it is told ----------

pub fn system(root: &Path) -> String {
    let mut out = format!(
        "You are a software engineering agent inside AI IDE, a code editor. You work in the project at {} on {} through your tools, and the user sees what you write and each thing you do.\n\n\
        - Look at the code before you answer about it or change it, and follow its style.\n\
        - Make the changes yourself with edit_file and write_file instead of showing the code for the user to copy. Change only what the task needs.\n\
        - When you can, check your work: run the tests or the build.\n\
        - With the tools that begin with ide_ you can use what the user has in the IDE: databases, Kubernetes, Docker, clouds, terminals and the browser. Use them instead of looking for passwords or writing your own connections.\n\
        - Some tools need the user's permission. If they say no, do not look for another way to do the same: ask what they prefer.\n\
        - Answer in the language of the user, briefly, in Markdown. Name code as `path/file.ext:line`.",
        root.display(), match std::env::consts::OS { "macos" => "macOS", "windows" => "Windows", _ => "Linux" });
    if let Some(t) = all_instructions(root) {
        let _ = write!(out, "\n\nThe project and the user give these instructions:\n\n{}", shorten(&t, 120_000));
    }
    out
}

pub const PLAN: &str = "[Plan mode: look at whatever you need, but do not change anything nor run commands. Write a plan and wait for the user to approve it.]";
pub const SUMMARY: &str = "Write a summary of this conversation for going on with the work without having it: what the user wants, in their words; what has been done and decided, with the files and the names; what has been found out; what is left, and what you were doing just now. Write only the summary.";

// ---------- Its conversations ----------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Head { pub title: String, pub provider: String, pub model: String, pub effort: String, pub mode: String, pub updated: u64 }

/// What is sent to the model, as its provider wants it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Talk {
    pub kind: String,
    /// The provider it was with: what only that one understands is not sent to others.
    pub provider: String,
    pub system: String,
    pub messages: Vec<Value>,
    pub allowed: BTreeSet<String>,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Body { items: Vec<Item>, usage: Usage, talk: Talk }

fn folder(root: &Path) -> PathBuf {
    tools::data_dir().join("agents").join(project::key(root))
}
fn file(dir: &Path, id: &str) -> Result<PathBuf> {
    if is_id(id) { Ok(dir.join(format!("{id}.json"))) } else { invalid("Conversación no válida") }
}

/// Two lines: what is shown in the list, and all the rest.
pub fn keep(root: &Path, id: &str, head: &Head, chat: &Chat, talk: &Talk) -> Result<()> {
    keep_in(&folder(root), id, head, chat, talk)
}
fn keep_in(dir: &Path, id: &str, head: &Head, chat: &Chat, talk: &Talk) -> Result<()> {
    fs::create_dir_all(dir)?;
    let text = format!("{}\n{}", json!(Head { updated: now(), ..head.clone() }), json!({ "items": chat.items, "usage": chat.meta.usage, "talk": talk }));
    let (to, new) = (file(dir, id)?, dir.join(format!("{id}.new")));
    crate::k8s::private(&new, text.as_bytes())?;
    Ok(fs::rename(new, to)?)
}

fn head(path: &Path) -> Option<Head> {
    let mut line = String::new();
    std::io::BufReader::new(fs::File::open(path).ok()?).read_line(&mut line).ok()?;
    serde_json::from_str(&line).ok()
}
pub fn sessions(root: &Path) -> Vec<Kept> {
    sessions_in(&folder(root))
}
fn sessions_in(dir: &Path) -> Vec<Kept> {
    let mut all: Vec<Kept> = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "json"))
        .filter_map(|p| { let h = head(&p)?; Some(Kept { session: p.file_stem()?.to_str()?.into(), title: h.title, updated: h.updated, busy: false }) }).collect();
    all.sort_by_key(|k| std::cmp::Reverse(k.updated));
    all
}

pub fn recall(root: &Path, id: &str, chat: &mut Chat) -> Result<(Head, Talk)> {
    recall_in(&folder(root), id, chat)
}
fn recall_in(dir: &Path, id: &str, chat: &mut Chat) -> Result<(Head, Talk)> {
    let text = fs::read_to_string(file(dir, id)?).map_err(|_| Error::NotFound(id.into()))?;
    let (h, b) = text.split_once('\n').unwrap_or((&text, "{}"));
    let (h, b): (Head, Body) = (serde_json::from_str(h).unwrap_or_default(), serde_json::from_str(b).map_err(std::io::Error::from)?);
    for i in b.items { chat.put(i); }
    chat.meta.title = h.title.clone();
    chat.meta.usage = b.usage;
    chat.rest();
    Ok((h, b.talk))
}
pub fn delete(root: &Path, id: &str) -> Result<()> {
    Ok(fs::remove_file(file(&folder(root), id)?)?)
}
pub fn rename(root: &Path, id: &str, name: &str) -> Result<()> {
    let path = file(&folder(root), id)?;
    let text = fs::read_to_string(&path)?;
    let (h, b) = text.split_once('\n').unwrap_or((&text, "{}"));
    let h = Head { title: name.into(), ..serde_json::from_str(h).unwrap_or_default() };
    crate::k8s::private(&path, format!("{}\n{b}", json!(h)).as_bytes())
}

// ---------- The two ways to speak ----------

/// A tool that the model wants to use.
#[derive(Clone, Debug, PartialEq)]
pub struct Call { pub id: String, pub name: String, pub input: Value }

impl Talk {
    /// Gets ready to speak with this provider, whoever it was with before.
    pub fn turn_to(&mut self, p: &Provider) {
        if self.kind != p.kind && !self.kind.is_empty() {
            self.messages = if p.kind == "anthropic" { to_anthropic(&self.messages) } else { to_openai(&self.messages) };
        } else if self.provider != p.id && p.kind == "openai" {
            for m in &mut self.messages { plain(m); }
        }
        self.kind = p.kind.clone();
        self.provider = p.id.clone();
    }

    pub fn say(&mut self, text: &str, images: &[(String, String)]) {
        let anthropic = self.kind == "anthropic";
        let mut content: Vec<Value> = images.iter().map(|(kind, data)| if anthropic { json!({ "type": "image", "source": { "type": "base64", "media_type": kind, "data": data } }) } else { json!({ "type": "image_url", "image_url": { "url": format!("data:{kind};base64,{data}") } }) }).collect();
        content.push(json!({ "type": "text", "text": text }));
        self.messages.push(json!({ "role": "user", "content": if images.is_empty() && !anthropic { json!(text) } else { json!(content) } }));
    }

    pub fn answer(&mut self, results: &[(Call, std::result::Result<String, String>)]) {
        if self.kind == "anthropic" {
            let all: Vec<Value> = results.iter().map(|(c, r)| json!({ "type": "tool_result", "tool_use_id": c.id, "content": r.as_ref().unwrap_or_else(|e| e), "is_error": r.is_err() })).collect();
            self.messages.push(json!({ "role": "user", "content": all }));
        } else {
            self.messages.extend(results.iter().map(|(c, r)| json!({ "role": "tool", "tool_call_id": c.id, "content": match r { Ok(t) => t.clone(), Err(e) => format!("ERROR: {e}") } })));
        }
    }

    /// The conversation is now only its summary.
    pub fn replace(&mut self, summary: &str) {
        self.messages.clear();
        self.say(&format!("This is the summary of the conversation until now:\n\n{summary}"), &[]);
        self.messages.push(if self.kind == "anthropic" { json!({ "role": "assistant", "content": [{ "type": "text", "text": "Understood." }] }) } else { json!({ "role": "assistant", "content": "Understood." }) });
    }
}

/// Leaves only what everybody understands.
fn plain(m: &mut Value) {
    let Some(o) = m.as_object_mut() else { return };
    o.retain(|k, _| ["role", "content", "tool_calls", "tool_call_id"].contains(&k.as_str()));
    for c in o.get_mut("tool_calls").and_then(Value::as_array_mut).into_iter().flatten() {
        *c = json!({ "id": c["id"], "type": "function", "function": { "name": c["function"]["name"], "arguments": c["function"]["arguments"] } });
    }
}

fn to_openai(all: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for m in all {
        let (mut content, mut calls) = (Vec::new(), Vec::new());
        let parts = match &m["content"] { Value::String(t) => vec![json!({ "type": "text", "text": t })], v => v.as_array().cloned().unwrap_or_default() };
        for b in &parts {
            match b["type"].as_str().unwrap_or_default() {
                "text" => content.push(b.clone()),
                "image" => content.push(json!({ "type": "image_url", "image_url": { "url": format!("data:{};base64,{}", b["source"]["media_type"].as_str().unwrap_or_default(), b["source"]["data"].as_str().unwrap_or_default()) } })),
                "tool_use" => calls.push(json!({ "id": b["id"], "type": "function", "function": { "name": b["name"], "arguments": b["input"].to_string() } })),
                "tool_result" => out.push(json!({ "role": "tool", "tool_call_id": b["tool_use_id"], "content": b["content"] })),
                _ => {}
            }
        }
        let text = content.iter().filter_map(|c| c["text"].as_str()).collect::<Vec<_>>().join("\n");
        let pictures = content.iter().any(|c| c["type"] == "image_url");
        if !calls.is_empty() { out.push(json!({ "role": "assistant", "content": text, "tool_calls": calls })); }
        else if !content.is_empty() { out.push(json!({ "role": m["role"], "content": if pictures { json!(content) } else { json!(text) } })); }
    }
    out
}

fn to_anthropic(all: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for m in all {
        let role = m["role"].as_str().unwrap_or_default();
        let mut content = Vec::new();
        match &m["content"] {
            _ if role == "tool" => {
                let block = json!({ "type": "tool_result", "tool_use_id": safe(&m["tool_call_id"]), "content": m["content"] });
                // All the answers go together.
                if let Some(list) = out.last_mut().filter(|l| l["content"][0]["type"] == "tool_result").and_then(|l| l["content"].as_array_mut()) { list.push(block); continue; }
                content.push(block);
            }
            Value::String(t) if !t.trim().is_empty() => content.push(json!({ "type": "text", "text": t })),
            Value::Array(parts) => content.extend(parts.iter().filter_map(|p| match p["type"].as_str()? {
                "text" => Some(p.clone()),
                "image_url" => { let (kind, data) = p["image_url"]["url"].as_str()?.strip_prefix("data:")?.split_once(";base64,")?; Some(json!({ "type": "image", "source": { "type": "base64", "media_type": kind, "data": data } })) }
                _ => None,
            })),
            _ => {}
        }
        for c in m["tool_calls"].as_array().into_iter().flatten() {
            content.push(json!({ "type": "tool_use", "id": safe(&c["id"]), "name": c["function"]["name"], "input": arguments(c["function"]["arguments"].as_str().unwrap_or_default()).unwrap_or(json!({})) }));
        }
        if !content.is_empty() { out.push(json!({ "role": if role == "assistant" { "assistant" } else { "user" }, "content": content })); }
    }
    out
}
/// Claude only takes these letters in the name of a call.
fn safe(id: &Value) -> String {
    id.as_str().unwrap_or_default().chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect()
}

fn arguments(text: &str) -> Option<Value> {
    if text.trim().is_empty() { Some(json!({})) } else { serde_json::from_str(text).ok() }
}

/// An answer that comes in pieces, of those who speak like OpenAI.
#[derive(Default)]
pub struct Pieces { pub text: String, pub thought: String, calls: Vec<Value>, pub reason: String, pub usage: Value }

#[derive(Debug, PartialEq)]
pub enum New<'a> { Text(&'a str), Thought(&'a str) }

impl Pieces {
    pub fn add<'a>(&mut self, v: &'a Value) -> Vec<New<'a>> {
        let mut out = Vec::new();
        for u in [&v["usage"], &v["x_groq"]["usage"], &v["choices"][0]["usage"]] {
            if u.is_object() { self.usage = u.clone(); }
        }
        let (c, d) = (&v["choices"][0], &v["choices"][0]["delta"]);
        if let Some(r) = c["finish_reason"].as_str() { self.reason = r.into(); }
        if let Some(t) = ["reasoning_content", "reasoning"].iter().find_map(|k| d[k].as_str()).filter(|t| !t.is_empty()) {
            self.thought += t;
            out.push(New::Thought(t));
        }
        if let Some(t) = d["content"].as_str().filter(|t| !t.is_empty()) {
            self.text += t;
            out.push(New::Text(t));
        }
        for c in d["tool_calls"].as_array().into_iter().flatten() {
            let id = c["id"].as_str().filter(|i| !i.is_empty());
            let at = c["index"].as_u64().map(|i| i as usize).filter(|i| *i < self.calls.len());
            // Some count badly: another name is another call.
            let same = match (at, id) { (Some(i), Some(id)) => self.calls[i]["id"] == id, (Some(_), None) => true, (None, Some(id)) => c["index"].is_null() && self.calls.last().is_some_and(|l| l["id"] == id), (None, None) => c["index"].is_null() && !self.calls.is_empty() && c["function"]["name"].is_null() };
            if !same {
                let mut new = c.clone();
                if let Some(o) = new.as_object_mut() { o.remove("index"); }
                if id.is_none() { new["id"] = json!(format!("call_{}", super::new_id().replace('-', ""))); }
                new["type"] = json!("function");
                // Some give them as they are, not as text.
                let args = match &c["function"]["arguments"] { Value::String(t) => t.clone(), Value::Null => String::new(), v => v.to_string() };
                new["function"]["arguments"] = json!(args);
                self.calls.push(new);
            } else {
                let i = at.unwrap_or(self.calls.len() - 1);
                let more = c["function"]["arguments"].as_str().unwrap_or_default();
                let all = format!("{}{more}", self.calls[i]["function"]["arguments"].as_str().unwrap_or_default());
                self.calls[i]["function"]["arguments"] = json!(all);
            }
        }
        out
    }

    pub fn calls(&self) -> Vec<Call> {
        self.calls.iter().map(|c| Call { id: c["id"].as_str().unwrap_or_default().into(), name: c["function"]["name"].as_str().unwrap_or_default().into(), input: arguments(c["function"]["arguments"].as_str().unwrap_or_default()).unwrap_or(Value::Null) }).collect()
    }

    /// As it has to go back. `whole` is false when it was stopped before its end.
    pub fn message(&self, whole: bool, thoughts: bool) -> Option<Value> {
        let mut m = json!({ "role": "assistant", "content": self.text });
        if whole && !self.calls.is_empty() {
            let mut calls = self.calls.clone();
            // What cannot be read would be refused.
            for c in &mut calls { if arguments(c["function"]["arguments"].as_str().unwrap_or_default()).is_none_or(|a| !a.is_object()) { c["function"]["arguments"] = json!("{}"); } }
            m["tool_calls"] = json!(calls);
        } else if self.text.trim().is_empty() {
            return None;
        }
        if thoughts && whole && !self.thought.is_empty() { m["reasoning_content"] = json!(self.thought); }
        Some(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn go(root: &Path, name: &str, input: Value) -> std::result::Result<String, String> {
        check(name, &input)?;
        act(root, name, &input, &AtomicBool::new(false), &|_| {})
    }

    #[test]
    fn tools_do_what_they_say() {
        let t = tempfile::tempdir().unwrap();
        let r = &t.path().canonicalize().unwrap();
        assert_eq!(go(r, "write_file", json!({"path": "src/a.rs", "content": "uno\ndos\ndos\n"})).unwrap(), "src/a.rs created");
        assert!(go(r, "edit_file", json!({"path": "src/a.rs", "old_text": "dos", "new_text": "x"})).unwrap_err().contains("2 times"));
        assert!(go(r, "edit_file", json!({"path": "src/a.rs", "old_text": "tres", "new_text": "x"})).unwrap_err().contains("is not in"));
        assert!(go(r, "edit_file", json!({"path": "src/a.rs", "old_text": "dos"})).unwrap_err().contains("new_text"));
        assert!(go(r, "read_file", json!({"path": 3})).unwrap_err().contains("wrong type") && go(r, "nada", json!({})).is_err() && check("read_file", &Value::Null).unwrap_err().starts_with("INVALID_JSON"));
        go(r, "edit_file", json!({"path": "src/a.rs", "old_text": "dos", "new_text": "tres", "replace_all": true})).unwrap();
        assert_eq!(go(r, "read_file", json!({"path": "src/a.rs", "offset": 2, "limit": 1})).unwrap(), "2\ttres\n[the file has 3 lines]\n");
        fs::write(r.join("w.txt"), "a\r\nb\r\n").unwrap();
        go(r, "edit_file", json!({"path": "w.txt", "old_text": "a\nb", "new_text": "a\nc"})).unwrap();
        assert_eq!(fs::read_to_string(r.join("w.txt")).unwrap(), "a\r\nc\r\n");
        assert_eq!(go(r, "list_files", json!({"pattern": "src/**/*.rs"})).unwrap(), "src/a.rs");
        assert_eq!(go(r, "list_files", json!({"pattern": "*.txt"})).unwrap(), "w.txt");
        assert_eq!(go(r, "search", json!({"query": "TRES", "path": "src"})).unwrap().lines().count(), 2);
        let d = preview(r, "write_file", &json!({"path": "n", "content": "x"})).unwrap();
        assert!(d.created && d.added == 1 && !r.join("n").exists());
    }

    #[cfg(unix)]
    #[test]
    fn commands_end() {
        let t = tempfile::tempdir().unwrap();
        assert_eq!(go(t.path(), "run_command", json!({"command": "echo a; echo b >&2"})).unwrap(), "a\nb");
        assert_eq!(go(t.path(), "run_command", json!({"command": "echo a; exit 3"})).unwrap_err(), "a\n[exit code 3]");
        let start = Instant::now();
        assert!(go(t.path(), "run_command", json!({"command": "echo a; sleep 30", "timeout": 1})).unwrap_err().contains("after 1 seconds"));
        assert!(go(t.path(), "run_command", json!({"command": "sleep 30 & echo b"})).unwrap() == "b" && start.elapsed().as_secs() < 5);
    }

    #[test]
    fn asks_what_it_must() {
        let t = tempfile::tempdir().unwrap();
        let r = &t.path().canonicalize().unwrap();
        let none = BTreeSet::new();
        let m = |mode: &str, name: &str, k: &str, v: &str| may(r, mode, &none, name, &json!({ k: v }));
        assert_eq!(m("default", "read_file", "path", "a/b"), May::Yes);
        assert_eq!(m("default", "read_file", "path", "../x"), May::Ask);
        assert_eq!(m("default", "read_file", "path", "/etc/passwd"), May::Ask);
        assert_eq!(m("default", "edit_file", "path", "a"), May::Ask);
        assert_eq!(m("acceptEdits", "edit_file", "path", "a"), May::Yes);
        assert_eq!(m("acceptEdits", "edit_file", "path", ".git/hooks/pre-commit"), May::Ask);
        assert_eq!(m("acceptEdits", "run_command", "command", "ls"), May::Ask);
        assert_eq!(m("plan", "write_file", "path", "a"), May::No);
        assert_eq!(m("bypassPermissions", "run_command", "command", "ls"), May::Yes);
        assert_eq!(may(r, "default", &["ls".to_owned()].into(), "run_command", &json!({"command": "ls"})), May::Yes);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc", r.join("fuera")).unwrap();
            assert_eq!(m("acceptEdits", "edit_file", "path", "fuera/hosts"), May::Ask);
        }
    }

    #[test]
    fn puts_the_pieces_together() {
        let mut p = Pieces::default();
        let d = |v: Value| json!({"choices": [{"delta": v}]});
        let first = d(json!({"reasoning": "pienso"}));
        assert_eq!(p.add(&first), [New::Thought("pienso")]);
        p.add(&d(json!({"content": "ho"})));
        p.add(&d(json!({"content": "la"})));
        p.add(&d(json!({"tool_calls": [{"index": 0, "id": "a", "function": {"name": "read_file", "arguments": "{\"pa"}, "extra_content": {"google": {"thought_signature": "z"}}}]})));
        p.add(&d(json!({"tool_calls": [{"index": 0, "function": {"arguments": "th\":\"x\"}"}}]})));
        p.add(&d(json!({"tool_calls": [{"index": 0, "id": "b", "function": {"name": "search", "arguments": "{\"qu"}}]})));
        p.add(&json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}], "usage": {"prompt_tokens": 3}}));
        let calls = p.calls();
        assert_eq!((calls.len(), calls[0].input.clone(), calls[1].input.clone()), (2, json!({"path": "x"}), Value::Null));
        let m = p.message(true, false).unwrap();
        assert!(m["tool_calls"][0]["extra_content"].is_object() && m["tool_calls"][1]["function"]["arguments"] == "{}" && m["content"] == "hola");
        assert_eq!(p.message(false, true).unwrap(), json!({"role": "assistant", "content": "hola"}));
        assert_eq!((p.reason.as_str(), p.usage["prompt_tokens"].as_u64()), ("tool_calls", Some(3)));
    }

    #[test]
    fn can_change_of_provider() {
        let p = |id: &str, kind: &str| Provider { id: id.into(), kind: kind.into(), ..Default::default() };
        let mut t = Talk::default();
        t.turn_to(&p("g", "openai"));
        t.say("mira", &[("image/png".into(), "AA".into())]);
        t.messages.push(json!({"role": "assistant", "content": "", "reasoning_content": "x", "tool_calls": [{"id": "a.1", "type": "function", "extra_content": {}, "function": {"name": "search", "arguments": "{\"query\":\"q\"}"}}, {"id": "b", "type": "function", "function": {"name": "search", "arguments": ""}}]}));
        let c = |id: &str| Call { id: id.into(), name: "search".into(), input: json!({}) };
        t.answer(&[(c("a.1"), Ok("1".into())), (c("b"), Err("no".into()))]);
        t.turn_to(&p("h", "openai"));
        assert!(t.messages[1]["tool_calls"][0].get("extra_content").is_none() && t.messages[1].get("reasoning_content").is_none());
        t.turn_to(&p("c", "anthropic"));
        assert_eq!(t.messages[0]["content"][0]["source"]["data"], "AA");
        assert_eq!(t.messages[1]["content"][0], json!({"type": "tool_use", "id": "a_1", "name": "search", "input": {"query": "q"}}));
        assert_eq!((t.messages.len(), t.messages[2]["content"][0]["tool_use_id"].as_str(), t.messages[2]["content"][1]["content"].as_str()), (3, Some("a_1"), Some("ERROR: no")));
        t.turn_to(&p("g", "openai"));
        assert_eq!(t.messages.iter().map(|m| m["role"].as_str().unwrap()).collect::<Vec<_>>(), ["user", "assistant", "tool", "tool"]);
        t.replace("resumen");
        assert_eq!(t.messages.len(), 2);
    }

    #[test]
    fn keeps_conversations() {
        let t = tempfile::tempdir().unwrap();
        let mut c = Chat::new("/p".into(), "api");
        c.say("user", "hola");
        let h = Head { title: "T".into(), model: "m".into(), ..Default::default() };
        keep_in(t.path(), "x1", &h, &c, &Talk { kind: "openai".into(), ..Default::default() }).unwrap();
        assert_eq!(sessions_in(t.path())[0].title, "T");
        let mut d = Chat::new("/p".into(), "api");
        let (h, talk) = recall_in(t.path(), "x1", &mut d).unwrap();
        assert!(h.model == "m" && talk.kind == "openai" && d.items == c.items && recall_in(t.path(), "../x", &mut d).is_err());
    }
}
