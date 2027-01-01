//! A conversation, whoever the agent is, and what changes in it as it goes on.

use super::now;
use crate::{invalid, relative, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use similar::{ChangeTag, TextDiff};
use std::{collections::{BTreeMap, HashMap}, fs, path::{Path, PathBuf}, time::Duration};

/// Of what a command writes, or a tool answers, the part that is kept to show.
const OUTPUT: usize = 60_000;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub id: String,
    /// `user`, `text`, `thought`, `tool`, `note` or `error`.
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<Tool>,
    /// The tool that started the agent this belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default)]
    pub time: u64,
    /// How many pictures went with it.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub images: usize,
}
fn is_zero(n: &usize) -> bool { *n == 0 }

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Tool {
    pub name: String,
    /// `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch` or `other`.
    pub kind: String,
    /// What it is about: a path, a command, something to look for.
    pub target: String,
    /// `pending`, `running`, `done` or `failed`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub input: Value,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub output: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diffs: Vec<Diff>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Diff { pub path: String, pub created: bool, pub added: usize, pub removed: usize, pub hunks: Vec<Hunk> }
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Hunk { pub old: usize, pub new: usize, /** Each with ` `, `-` or `+` before it. */ pub lines: Vec<String> }

/// Something that can be chosen for the conversation: the model, the effort, the mode.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Choice {
    pub id: String,
    /// `model`, `effort`, `mode`, or the name that the agent gives it.
    pub kind: String,
    pub name: String,
    pub value: String,
    pub values: Vec<Alternative>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Alternative { pub value: String, pub name: String, #[serde(default)] pub about: String }

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Order { pub name: String, pub about: String, pub hint: String }

/// Something that waits for the user.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Ask {
    pub id: String,
    /// The tool it is about.
    pub item: String,
    pub title: String,
    pub reason: String,
    pub options: Vec<AskOption>,
    /// To answer with something more than yes or no.
    #[serde(skip_serializing_if = "Value::is_null")]
    pub questions: Value,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub plan: String,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct AskOption { pub id: String, pub name: String, /** `allow_once`, `allow_always`, `reject_once` or `reject_always`. */ pub kind: String }

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Usage {
    /// Tokens of the context that are taken, and how many fit.
    pub used: u64,
    pub size: u64,
    /// Of the whole conversation.
    pub input: u64,
    pub cached: u64,
    pub output: u64,
    pub cost: f64,
    /// What takes the context: its name and how many tokens.
    pub parts: Vec<(String, u64)>,
}

/// How much of what the account allows is spent.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Limit { pub name: String, pub percent: f64, pub resets: String }

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Changed { pub path: String, pub added: usize, pub removed: usize, pub created: bool, pub deleted: bool }

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Plan { pub text: String, pub status: String }

/// What is known about a conversation, apart from what is said in it.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Meta {
    pub agent: String,
    /// The name the agent gives it, to go on with it another day.
    pub session: String,
    pub title: String,
    /// `starting`, `idle`, `working`, `waiting` or `ended`.
    pub state: String,
    pub choices: Vec<Choice>,
    pub orders: Vec<Order>,
    pub asks: Vec<Ask>,
    pub usage: Usage,
    pub limits: Vec<Limit>,
    pub account: String,
    pub plan: Vec<Plan>,
    pub changes: Vec<Changed>,
    /// What the user has written while it was working.
    pub queued: Vec<String>,
    /// Something passing: that it is trying again, that it is making a summary.
    pub note: String,
    /// The agent says that the user has to sign in.
    pub sign_in: bool,
}

#[derive(Default)]
pub struct Chat {
    pub root: PathBuf,
    pub meta: Meta,
    pub items: Vec<Item>,
    at: HashMap<String, usize>,
    /// How each file was before the agent touched it; `None` if there was none.
    originals: BTreeMap<PathBuf, Option<String>>,
    /// What is told from the past does not change files.
    pub past: bool,
    news: Vec<Value>,
    told: Map<String, Value>,
}

impl Chat {
    pub fn new(root: PathBuf, agent: &str) -> Self {
        Self { root, meta: Meta { agent: agent.into(), state: "starting".into(), ..Default::default() }, ..Default::default() }
    }

    /// Everything, for who has just arrived.
    pub fn whole(&mut self) -> Value {
        json!({ "items": self.items, "meta": self.meta })
    }

    /// What is new since the last time.
    pub fn news(&mut self) -> Vec<Value> {
        let mut out = std::mem::take(&mut self.news);
        let Ok(Value::Object(now)) = serde_json::to_value(&self.meta) else { return out };
        let changed: Map<String, Value> = now.iter().filter(|(k, v)| self.told.get(*k) != Some(v)).map(|(k, v)| (k.clone(), v.clone())).collect();
        if !changed.is_empty() {
            out.push(json!({ "meta": changed }));
            self.told = now;
        }
        out
    }
    /// Only what has been said: cheaper, while it is being written.
    pub fn said(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.news)
    }

    pub fn get(&self, id: &str) -> Option<&Item> {
        self.at.get(id).map(|&i| &self.items[i])
    }

    pub fn put(&mut self, mut item: Item) {
        if let Some(&i) = self.at.get(&item.id) {
            item.time = self.items[i].time;
            if self.items[i] != item {
                self.news.push(json!({ "item": item }));
                self.items[i] = item;
            }
            return;
        }
        if item.time == 0 {
            item.time = now();
        }
        self.at.insert(item.id.clone(), self.items.len());
        self.news.push(json!({ "item": item }));
        self.items.push(item);
    }

    pub fn say(&mut self, kind: &str, text: impl Into<String>) {
        let id = format!("{kind}-{}", self.items.len());
        self.put(Item { id, kind: kind.into(), text: text.into(), ..Default::default() });
    }

    /// Adds to something that is being written.
    pub fn add(&mut self, id: &str, kind: &str, parent: Option<&str>, text: &str) {
        match self.at.get(id) {
            Some(&i) => {
                self.items[i].text += text;
                self.news.push(json!({ "add": { "id": id, "text": text } }));
            }
            None => self.put(Item { id: id.into(), kind: kind.into(), text: text.into(), parent: parent.map(Into::into), ..Default::default() }),
        }
    }

    pub fn tool(&mut self, id: &str, parent: Option<&str>, change: impl FnOnce(&mut Tool)) {
        let mut item = self.get(id).cloned().unwrap_or_else(|| Item { id: id.into(), kind: "tool".into(), parent: parent.map(Into::into), tool: Some(Tool { status: "pending".into(), ..Default::default() }), ..Default::default() });
        let Some(tool) = item.tool.as_mut() else { return };
        change(tool);
        if tool.output.len() > OUTPUT {
            tool.output = shorten(&tool.output, OUTPUT);
        }
        self.put(item);
    }

    /// Starts again with the same settings, as after `/clear`.
    pub fn clear(&mut self) {
        self.items.clear();
        self.at.clear();
        self.news.push(json!({ "clear": true }));
    }

    /// What was working will not go on.
    pub fn rest(&mut self) {
        let left: Vec<String> = self.items.iter().filter(|i| i.tool.as_ref().is_some_and(|t| t.status == "pending" || t.status == "running")).map(|i| i.id.clone()).collect();
        for id in left {
            self.tool(&id, None, |t| t.status = "failed".into());
        }
        self.meta.asks.clear();
        self.meta.note.clear();
    }

    // ---------- Files ----------

    /// A path as it is shown: inside the project, from its root.
    pub fn shown(&self, path: &str) -> String {
        let p = Path::new(path);
        if p.is_absolute() && p.starts_with(&self.root) { relative(&self.root, p) } else { path.into() }
    }
    pub fn real(&self, path: &str) -> PathBuf {
        self.root.join(path.strip_prefix("file://").unwrap_or(path))
    }

    /// Call before a file changes, or with how it was.
    pub fn before(&mut self, path: &str, was: Option<Option<String>>) {
        let path = self.real(path);
        // Where Claude Code writes its plans: that is not work.
        let plan = path.parent().is_some_and(|d| d.ends_with(".claude/plans"));
        if !plan && !self.past && !self.originals.contains_key(&path) {
            let was = was.unwrap_or_else(|| read(&path));
            self.originals.insert(path, was);
        }
    }

    /// Counts again what has changed.
    pub fn recount(&mut self) {
        self.meta.changes = self.originals.iter().filter_map(|(p, was)| {
            let is = read(p);
            if *was == is {
                return None;
            }
            let d = diff(was.as_deref().unwrap_or(""), is.as_deref().unwrap_or(""));
            Some(Changed { path: self.shown(&p.to_string_lossy()), added: d.added, removed: d.removed, created: was.is_none(), deleted: is.is_none() })
        }).collect();
    }

    /// How a file was and how it is.
    pub fn both(&self, path: &str) -> Result<(String, String)> {
        let p = self.real(path);
        let Some(was) = self.originals.get(&p) else { return invalid("Ese archivo no lo ha cambiado esta conversación") };
        Ok((was.clone().unwrap_or_default(), read(&p).unwrap_or_default()))
    }

    /// The user is happy with them, or not: then they go back to how they were.
    pub fn settle(&mut self, paths: &[String], keep: bool) -> Result<()> {
        let all: Vec<PathBuf> = if paths.is_empty() { self.originals.keys().cloned().collect() } else { paths.iter().map(|p| self.real(p)).collect() };
        for p in all {
            let Some(was) = self.originals.get(&p).cloned() else { continue };
            if !keep {
                if let (Ok(now), true) = (fs::read(&p), p.starts_with(&self.root)) {
                    crate::history::record(&self.root, &relative(&self.root, &p), &now);
                }
                match was {
                    Some(text) => {
                        if let Some(dir) = p.parent() { fs::create_dir_all(dir)?; }
                        fs::write(&p, text)?;
                    }
                    None if p.exists() => fs::remove_file(&p)?,
                    None => {}
                }
            }
            self.originals.remove(&p);
        }
        self.recount();
        Ok(())
    }
}

/// A text file, if it is one and not too big to compare.
pub fn read(path: &Path) -> Option<String> {
    if fs::metadata(path).ok()?.len() > 4_000_000 {
        return None;
    }
    String::from_utf8(fs::read(path).ok()?).ok()
}

pub fn diff(old: &str, new: &str) -> Diff {
    let mut out = Diff::default();
    let d = TextDiff::configure().timeout(Duration::from_millis(400)).diff_lines(old, new);
    for group in d.grouped_ops(3) {
        let Some(first) = group.first() else { continue };
        let mut h = Hunk { old: first.old_range().start + 1, new: first.new_range().start + 1, lines: Vec::new() };
        for c in group.iter().flat_map(|op| d.iter_changes(op)) {
            let sign = match c.tag() {
                ChangeTag::Equal => ' ',
                ChangeTag::Delete => { out.removed += 1; '-' }
                ChangeTag::Insert => { out.added += 1; '+' }
            };
            h.lines.push(format!("{sign}{}", c.value().trim_end_matches(['\n', '\r'])));
        }
        out.hunks.push(h);
    }
    out
}

/// Without its middle when it is too long: the end is usually what matters.
pub fn shorten(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.into();
    }
    let (mut a, mut b) = (max / 3, text.len() - max * 2 / 3);
    while !text.is_char_boundary(a) { a -= 1; }
    while !text.is_char_boundary(b) { b += 1; }
    format!("{}\n\n[… {} …]\n\n{}", &text[..a], b - a, &text[b..])
}

/// The first line of something, for a title.
pub fn title(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default();
    if line.chars().count() <= 70 { line.into() } else { format!("{}…", line.chars().take(69).collect::<String>().trim_end()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_only_what_is_new() {
        let mut c = Chat::new("/p".into(), "x");
        assert_eq!(c.news().len(), 1);
        assert!(c.news().is_empty());
        c.add("a", "text", None, "ho");
        c.add("a", "text", None, "la");
        assert_eq!(c.news(), [json!({"item": {"id": "a", "kind": "text", "text": "ho", "time": c.items[0].time}}), json!({"add": {"id": "a", "text": "la"}})]);
        assert_eq!(c.items[0].text, "hola");
        c.meta.state = "idle".into();
        assert_eq!(c.news(), [json!({"meta": {"state": "idle"}})]);
    }

    #[test]
    fn changes_can_be_undone() {
        let t = tempfile::tempdir().unwrap();
        let f = t.path().join("a.txt");
        fs::write(&f, "uno\ndos\n").unwrap();
        let mut c = Chat::new(t.path().into(), "x");
        c.before("a.txt", None);
        c.before(t.path().join("sub/b.txt").to_str().unwrap(), None);
        fs::write(&f, "uno\ntres\n").unwrap();
        fs::create_dir(t.path().join("sub")).unwrap();
        fs::write(t.path().join("sub/b.txt"), "b\n").unwrap();
        c.before("/home/x/.claude/plans/p.md", Some(None));
        c.before("a.txt", None); // the second change does not hide the first
        c.recount();
        assert_eq!(c.meta.changes.iter().map(|x| (x.path.as_str(), x.added, x.removed, x.created)).collect::<Vec<_>>(), [("a.txt", 1, 1, false), ("sub/b.txt", 1, 0, true)]);
        assert_eq!(c.both("a.txt").unwrap(), ("uno\ndos\n".into(), "uno\ntres\n".into()));
        c.settle(&["sub/b.txt".into()], false).unwrap();
        assert!(!t.path().join("sub/b.txt").exists() && c.meta.changes.len() == 1);
        c.settle(&[], false).unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "uno\ndos\n");
        assert!(c.meta.changes.is_empty() && c.both("a.txt").is_err());
    }

    #[test]
    fn differences_and_long_texts() {
        let d = diff("a\nb\nc\n", "a\nB\nc\nd\n");
        assert_eq!((d.added, d.removed, d.hunks.len()), (2, 1, 1));
        assert_eq!(d.hunks[0].lines, [" a", "-b", "+B", " c", "+d"]);
        let long = "ñ".repeat(1000);
        assert!(shorten(&long, 300).len() < 360 && shorten("a", 3) == "a");
        assert_eq!(title("\n  hola  \nx"), "hola");
    }
}
