//! Claude Code: what it says while it works, and the conversations it keeps, which are the same lines.

use super::{chat::{diff, title, Alternative, Ask, AskOption, Chat, Choice, Diff, Hunk, Item, Limit, Order, Plan}, is_id, now};
use crate::{invalid, Error, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, fs, io::{Read, Seek, SeekFrom, Write}, path::{Path, PathBuf}};

/// What has to be remembered between one line and the next.
#[derive(Default)]
pub struct Reader {
    /// Of each message, the parts that have come whole.
    whole: HashMap<String, usize>,
    /// The message being written, by each agent.
    writing: HashMap<String, String>,
    streams: HashMap<String, String>,
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}

/// What each tool does and with what.
fn describe(chat: &Chat, name: &str, input: &Value) -> (&'static str, String) {
    let path = |k: &str| chat.shown(s(input, k));
    match name {
        "Read" => ("read", path("file_path")),
        "Edit" | "MultiEdit" | "Write" => ("edit", path("file_path")),
        "NotebookEdit" => ("edit", path("notebook_path")),
        "Bash" | "PowerShell" => ("execute", s(input, "command").into()),
        "Glob" | "Grep" => ("search", [s(input, "pattern"), &path("path")].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" · ")),
        "WebFetch" => ("fetch", s(input, "url").into()),
        "WebSearch" => ("fetch", s(input, "query").into()),
        "Task" | "Agent" => ("think", s(input, "description").into()),
        "Skill" => ("other", s(input, "skill").into()),
        n if n.starts_with("mcp__ai-ide__") => ("other", super::ide::summary(&n["mcp__ai-ide__".len()..], input)),
        _ => ("other", ["description", "title", "subject", "query", "path", "url", "name"].iter().map(|k| s(input, k)).find(|t| !t.is_empty()).unwrap_or_default().into()),
    }
}

/// The name without what only the program needs: `mcp__server__tool`.
fn plain(name: &str) -> String {
    if let Some(own) = name.strip_prefix("mcp__ai-ide__") { return own.into(); }
    match name.strip_prefix("mcp__").and_then(|n| n.split_once("__")) { Some((server, tool)) => format!("{server} · {tool}"), None => name.into() }
}

/// How a file would be with the change that a tool wants to make.
pub fn proposed(chat: &Chat, name: &str, input: &Value) -> Option<(String, String, String)> {
    let path = s(input, "file_path");
    if path.is_empty() {
        return None;
    }
    let old = super::chat::read(&chat.real(path));
    let change = |text: String, e: &Value| {
        let (from, to) = (s(e, "old_string"), s(e, "new_string"));
        if from.is_empty() { if text.is_empty() { to.into() } else { text } } else if e["replace_all"] == true { text.replace(from, to) } else { text.replacen(from, to, 1) }
    };
    let text = old.clone().unwrap_or_default();
    let new = match name {
        "Write" => s(input, "content").to_owned(),
        "Edit" => change(text, input),
        "MultiEdit" => input["edits"].as_array()?.iter().fold(text, change),
        _ => return None,
    };
    Some((path.into(), old.unwrap_or_default(), new))
}

fn start_tool(chat: &mut Chat, id: &str, name: &str, input: &Value, parent: Option<&str>) {
    let (kind, target) = describe(chat, name, input);
    let mut diffs = Vec::new();
    if kind == "edit" && !chat.past {
        let path = [s(input, "file_path"), s(input, "notebook_path")].concat();
        if !path.is_empty() {
            chat.before(&path, None);
        }
        if let Some((_, old, new)) = proposed(chat, name, input) {
            diffs.push(Diff { path: target.clone(), created: old.is_empty() && !chat.real(&path).exists(), ..diff(&old, &new) });
        }
    }
    if name == "TodoWrite" {
        chat.meta.plan = input["todos"].as_array().into_iter().flatten().map(|t| Plan { text: s(t, "content").into(), status: s(t, "status").into() }).collect();
    }
    // Of a change, what matters is in the difference.
    let kept = if kind == "edit" { Value::Null } else { input.clone() };
    chat.tool(id, parent, |t| {
        t.name = plain(name);
        t.kind = kind.into();
        t.target = target;
        t.input = kept;
        t.status = "running".into();
        if !diffs.is_empty() { t.diffs = diffs; }
    });
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(t) => t.clone(),
        Value::Array(parts) => parts.iter().map(|p| match s(p, "type") { "text" => s(p, "text").into(), "image" => "[imagen]".into(), "tool_reference" => s(p, "tool_name").into(), _ => String::new() }).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

fn end_tool(chat: &mut Chat, block: &Value, result: &Value) {
    let id = s(block, "tool_use_id");
    let failed = block["is_error"] == true;
    let mut output = text_of(&block["content"]);
    for tag in ["<tool_use_error>", "</tool_use_error>"] {
        output = output.replace(tag, "");
    }
    // The change that was really made: the user may have touched it, or it was made without asking.
    let patch = result["structuredPatch"].as_array();
    let mut made = None;
    if let (Some(patch), false) = (patch, failed) {
        let path = s(result, "filePath");
        let original = result["originalFile"].as_str();
        let mut d = Diff { path: chat.shown(path), created: original.is_none() && s(result, "type") == "create", ..Default::default() };
        for h in patch {
            let lines: Vec<String> = h["lines"].as_array().into_iter().flatten().filter_map(|l| l.as_str().map(Into::into)).collect();
            d.added += lines.iter().filter(|l| l.starts_with('+')).count();
            d.removed += lines.iter().filter(|l| l.starts_with('-')).count();
            d.hunks.push(Hunk { old: h["oldStart"].as_u64().unwrap_or(1) as usize, new: h["newStart"].as_u64().unwrap_or(1) as usize, lines });
        }
        if d.hunks.is_empty() && d.created {
            d = Diff { path: d.path, created: true, ..diff("", s(result, "content")) };
        }
        if original.is_some() || d.created {
            chat.before(path, Some(original.map(Into::into)));
        }
        made = Some(d);
    }
    if chat.get(id).is_none() {
        return;
    }
    chat.tool(id, None, |t| {
        t.status = if failed { "failed" } else { "done" }.into();
        // That it went well is already said by the difference.
        t.output = if t.kind == "edit" && !failed { String::new() } else { output };
        if let Some(d) = made.filter(|d| !d.hunks.is_empty()) { t.diffs = vec![d]; }
    });
    if !chat.past {
        chat.recount();
    }
}

/// What a user wrote, without what the program adds around it.
fn written(text: &str) -> Option<(&'static str, String)> {
    let inside = |tag: &str| text.split_once(&format!("<{tag}>")).and_then(|(_, r)| r.split_once(&format!("</{tag}>"))).map(|(t, _)| t.trim().to_owned());
    if let Some(name) = inside("command-name") {
        return Some(("user", format!("{name} {}", inside("command-args").unwrap_or_default()).trim().into()));
    }
    if let Some(out) = inside("local-command-stdout").or_else(|| inside("local-command-stderr")) {
        return (!out.is_empty()).then_some(("note", out));
    }
    let t = text.trim();
    if t.is_empty() || ["<local-command-caveat>", "<task-notification>", "<system-reminder>", "[Request interrupted"].iter().any(|p| t.starts_with(p)) { None } else { Some(("user", t.into())) }
}

fn spent(chat: &mut Chat, u: &Value) {
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    let used = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
    if used > 0 {
        chat.meta.usage.used = used + n("output_tokens");
    }
}

/// Reads a line, of those it writes while it works or of those it keeps.
pub fn read(chat: &mut Chat, r: &mut Reader, m: &Value) {
    let parent = m["parent_tool_use_id"].as_str();
    let who = parent.unwrap_or_default().to_owned();
    match s(m, "type") {
        "stream_event" => {
            let e = &m["event"];
            match s(e, "type") {
                "message_start" => {
                    r.writing.insert(who, s(&e["message"], "id").into());
                    if parent.is_none() { spent(chat, &e["message"]["usage"]); }
                }
                "content_block_start" => {
                    let b = &e["content_block"];
                    if s(b, "type") == "tool_use" {
                        let (id, name) = (s(b, "id"), plain(s(b, "name")));
                        let kind = describe(chat, s(b, "name"), &Value::Null).0;
                        chat.tool(id, parent, |t| { t.name = name; t.kind = kind.into(); });
                    }
                }
                "content_block_delta" => {
                    let Some(msg) = r.writing.get(&who) else { return };
                    let (id, d) = (format!("{msg}:{}", e["index"]), &e["delta"]);
                    match s(d, "type") {
                        "text_delta" => chat.add(&id, "text", parent, s(d, "text")),
                        "thinking_delta" if !s(d, "thinking").is_empty() => chat.add(&id, "thought", parent, s(d, "thinking")),
                        _ => return,
                    }
                    r.streams.insert(who, id);
                }
                "message_delta" if parent.is_none() => spent(chat, &e["usage"]),
                _ => {}
            }
        }
        "assistant" => {
            let msg = &m["message"];
            let id = s(msg, "id");
            let wrong = m["error"].is_string() || m["isApiErrorMessage"] == true;
            if wrong && ["authentication_failed", "oauth_org_not_allowed"].contains(&s(m, "error")) {
                chat.meta.sign_in = true;
            }
            for b in msg["content"].as_array().into_iter().flatten() {
                let n = r.whole.entry(id.into()).or_default();
                let own = format!("{id}:{n}");
                *n += 1;
                let (kind, text) = match s(b, "type") {
                    "text" => (if wrong { "error" } else { "text" }, s(b, "text")),
                    "thinking" => ("thought", s(b, "thinking")),
                    "tool_use" => { start_tool(chat, s(b, "id"), s(b, "name"), &b["input"], parent); continue; }
                    _ => continue,
                };
                if !text.trim().is_empty() && text != "No response requested." {
                    chat.put(Item { id: own, kind: kind.into(), text: text.into(), parent: parent.map(Into::into), time: time(m), ..Default::default() });
                }
            }
            if parent.is_none() && m["isSidechain"] != true {
                spent(chat, &msg["usage"]);
            }
        }
        "user" => {
            let content = &m["message"]["content"];
            let result = if m["tool_use_result"].is_null() { &m["toolUseResult"] } else { &m["tool_use_result"] };
            let parts = match content { Value::Array(a) => a.clone(), Value::String(t) => vec![json!({ "type": "text", "text": t })], _ => vec![] };
            let (mut text, mut images) = (Vec::new(), 0);
            for b in &parts {
                match s(b, "type") {
                    "tool_result" => end_tool(chat, b, result),
                    "text" => text.push(s(b, "text")),
                    "image" => images += 1,
                    _ => {}
                }
            }
            // While it goes on, what the user writes is already there.
            if !chat.past || m["isMeta"] == true || parent.is_some() {
                return;
            }
            if m["isCompactSummary"] == true {
                return chat.say("summary", text.join("\n"));
            }
            if let Some((kind, t)) = written(&text.join("\n")) {
                chat.put(Item { id: s(m, "uuid").into(), kind: kind.into(), text: t, images, time: time(m), ..Default::default() });
            }
        }
        "system" => match s(m, "subtype") {
            "init" => {
                let id = s(m, "session_id");
                if !chat.meta.session.is_empty() && chat.meta.session != id && !chat.items.is_empty() && chat.items.last().is_some_and(|i| i.text.starts_with("/clear")) {
                    chat.clear();
                    chat.meta.title.clear();
                }
                chat.meta.session = id.into();
                pick(chat, "mode", s(m, "permissionMode"));
            }
            "status" => {
                chat.meta.note = if s(m, "status") == "compacting" { "compacting".into() } else { String::new() };
                pick(chat, "mode", s(m, "permissionMode"));
                if s(m, "compact_result") == "failed" { chat.say("error", s(m, "compact_error")); }
            }
            "compact_boundary" => chat.say("note", "compacted"),
            "api_retry" => chat.meta.note = "retrying".into(),
            "local_command_output" | "local_command" => {
                let t = s(m, "content");
                if let Some((_, t)) = written(t).filter(|(k, _)| *k == "note" || !chat.past) { chat.say("note", t); }
            }
            "informational" if !chat.past => chat.say("note", s(m, "content")),
            _ => {}
        },
        "result" => {
            chat.meta.usage.cost = m["total_cost_usd"].as_f64().unwrap_or(chat.meta.usage.cost);
            let (mut input, mut cached, mut output) = (0, 0, 0);
            for u in m["modelUsage"].as_object().into_iter().flat_map(|o| o.values()) {
                let n = |k: &str| u[k].as_u64().unwrap_or(0);
                input += n("inputTokens") + n("cacheCreationInputTokens");
                cached += n("cacheReadInputTokens");
                output += n("outputTokens");
            }
            if input + output > 0 {
                (chat.meta.usage.input, chat.meta.usage.cached, chat.meta.usage.output) = (input, cached, output);
            }
            let why = m["errors"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join("\n");
            let interrupted = s(m, "terminal_reason").starts_with("aborted") || why.contains("aborted") || why.contains("interrupted");
            if s(m, "subtype") != "success" && !interrupted {
                chat.say("error", if why.is_empty() { s(m, "subtype") } else { &why });
            } else if !s(m, "local_command").is_empty() && !s(m, "result").is_empty() && !chat.items.iter().rev().take(3).any(|i| i.text.trim() == s(m, "result").trim()) {
                // What an order of its own answers, as /context.
                chat.say("text", s(m, "result"));
            }
            chat.rest();
            chat.recount();
        }
        "rate_limit_event" => {
            let w = &m["rate_limit_info"]["unifiedWindows"];
            let name = |k: &str| match k { "five_hour" => "5h".to_owned(), "seven_day" => "7d".into(), k => k.replace('_', " ") };
            let all: Vec<Limit> = w.as_object().into_iter().flatten().map(|(k, v)| Limit { name: name(k), percent: v["utilization"].as_f64().unwrap_or(0.0) * 100.0, resets: v["resetsAt"].as_u64().map(|t| (t * 1000).to_string()).unwrap_or_default() }).collect();
            if !all.is_empty() { chat.meta.limits = all; }
        }
        "ai-title" if chat.meta.title.is_empty() || !chat.past => chat.meta.title = s(m, "aiTitle").into(),
        _ => {}
    }
}

fn time(m: &Value) -> u64 {
    millis(s(m, "timestamp")).unwrap_or(0)
}
/// Of a date as `2027-01-01T11:53:14.946Z`.
pub fn millis(t: &str) -> Option<u64> {
    let n = |a: usize, b: usize| t.get(a..b)?.parse::<i64>().ok();
    let (y, mo, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    let (y, m) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + (153 * m + 2) / 5 + d - 1 - 719_468;
    let ms = t.get(19..23).filter(|x| x.starts_with('.')).and_then(|x| x[1..].parse::<i64>().ok()).unwrap_or(0);
    u64::try_from((days * 86_400 + n(11, 13)? * 3600 + n(14, 16)? * 60 + n(17, 19)?) * 1000 + ms).ok()
}

/// Says what value a choice has now.
pub fn pick(chat: &mut Chat, kind: &str, value: &str) {
    if let Some(c) = chat.meta.choices.iter_mut().find(|c| c.kind == kind && !value.is_empty()) {
        c.value = value.into();
    }
}

/// What it says about itself when it starts.
pub fn greet(chat: &mut Chat, hello: &Value, model: &str, effort: &str, mode: &str) {
    chat.meta.orders = hello["commands"].as_array().into_iter().flatten().map(|c| Order { name: s(c, "name").into(), about: s(c, "description").into(), hint: s(c, "argumentHint").into() }).collect();
    let account = &hello["account"];
    chat.meta.account = [s(account, "subscriptionType"), s(account, "apiKeySource")].into_iter().find(|t| !t.is_empty()).unwrap_or_default().into();
    let models: Vec<Alternative> = hello["models"].as_array().into_iter().flatten().map(|m| Alternative { value: s(m, "value").into(), name: s(m, "displayName").into(), about: s(m, "description").into() }).collect();
    let alt = |value: &str| Alternative { value: value.into(), name: value.into(), about: String::new() };
    let mut efforts: Vec<Alternative> = vec![alt("")];
    efforts.extend(["low", "medium", "high", "xhigh", "max"].map(alt));
    let choice = |kind: &str, value: &str, mut values: Vec<Alternative>| {
        if !values.iter().any(|v| v.value == value) { values.push(alt(value)); }
        Choice { id: kind.into(), kind: kind.into(), name: kind.into(), value: value.into(), values }
    };
    chat.meta.choices = vec![
        choice("mode", mode, ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].map(alt).into()),
        choice("model", if model.is_empty() { "default" } else { model }, models),
        choice("effort", effort, efforts),
    ];
}

/// A question about using a tool.
pub fn ask(chat: &mut Chat, id: &str, q: &Value) {
    let (name, input, item) = (s(q, "tool_name"), &q["input"], s(q, "tool_use_id"));
    let option = |id: &str, name: String, kind: &str| AskOption { id: id.into(), name, kind: kind.into() };
    let plan = name == "ExitPlanMode";
    let mut options = if plan { vec![option("mode:default", String::new(), "allow_once"), option("mode:acceptEdits", "acceptEdits".into(), "allow_always")] } else { vec![option("yes", String::new(), "allow_once")] };
    for (i, sug) in q["permission_suggestions"].as_array().into_iter().flatten().enumerate().filter(|_| !plan) {
        let what = match s(sug, "type") {
            "setMode" => s(sug, "mode").to_owned(),
            "addRules" => sug["rules"].as_array().into_iter().flatten().map(|r| match s(r, "ruleContent") { "" => s(r, "toolName").into(), c => format!("{}({c})", s(r, "toolName")) }).collect::<Vec<_>>().join(", "),
            "addDirectories" => sug["directories"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
            _ => continue,
        };
        options.push(option(&format!("always:{i}"), what, "allow_always"));
    }
    options.push(option("no", String::new(), "reject_once"));
    if chat.get(item).is_none() {
        start_tool(chat, item, name, input, None);
    }
    chat.meta.asks.push(Ask {
        id: id.into(), item: item.into(), title: plain(name), reason: [s(q, "decision_reason"), s(q, "blocked_path")].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" · "),
        options, questions: if name == "AskUserQuestion" { input["questions"].clone() } else { Value::Null }, plan: if plan { s(input, "plan").into() } else { String::new() },
    });
}

/// The answer to it. `say` is what to do instead, or the answers to its questions.
pub fn answer(q: &Value, option: &str, say: &str, answers: &Value) -> Value {
    if option == "no" {
        let why = if say.trim().is_empty() { "The user doesn't want to proceed with this tool use. Stop what you are doing and wait for the user to tell you how to proceed.".into() } else { format!("The user doesn't want to proceed with this tool use. They said: {say}") };
        return json!({ "behavior": "deny", "message": why, "interrupt": say.trim().is_empty() });
    }
    let mut input = q["input"].clone();
    if answers.is_object() {
        input["answers"] = answers.clone();
    }
    let mut out = json!({ "behavior": "allow", "updatedInput": input });
    if let Some(sug) = option.strip_prefix("always:").and_then(|i| i.parse::<usize>().ok()).and_then(|i| q["permission_suggestions"].get(i)) {
        out["updatedPermissions"] = json!([sug]);
    }
    if let Some(mode) = option.strip_prefix("mode:") {
        out["updatedPermissions"] = json!([{ "type": "setMode", "mode": mode, "destination": "session" }]);
    }
    out
}

/// What takes the context.
pub fn context(chat: &mut Chat, v: &Value) {
    let u = &mut chat.meta.usage;
    u.size = v["maxTokens"].as_u64().unwrap_or(u.size);
    u.used = v["totalTokens"].as_u64().unwrap_or(u.used);
    u.parts = v["categories"].as_array().into_iter().flatten().filter(|c| s(c, "kind") == "used" || c["kind"].is_null() && !["Free space", "Autocompact buffer"].contains(&s(c, "name")))
        .map(|c| (s(c, "name").to_owned(), c["tokens"].as_u64().unwrap_or(0))).filter(|c| c.1 > 0).collect();
}
pub fn limits(chat: &mut Chat, v: &Value) {
    let l = &v["rate_limits"];
    let all: Vec<Limit> = [("five_hour", "5h"), ("seven_day", "7d"), ("seven_day_opus", "7d Opus"), ("seven_day_sonnet", "7d Sonnet")].into_iter()
        .filter_map(|(k, name)| Some(Limit { name: name.into(), percent: l[k]["utilization_precise"].as_f64().or(l[k]["utilization"].as_f64())?, resets: millis(s(&l[k], "resets_at")).map(|t| t.to_string()).unwrap_or_default() })).collect();
    if !all.is_empty() { chat.meta.limits = all; }
}

// ---------- The conversations it keeps ----------

fn home() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".claude"))
}
fn folder(home: &Path, root: &Path) -> PathBuf {
    let name: String = root.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let all = home.join("projects");
    if name.len() <= 200 {
        return all.join(name);
    }
    // Long ones are cut and get something after them.
    fs::read_dir(&all).into_iter().flatten().flatten().map(|e| e.path()).find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(&name[..200]))).unwrap_or_else(|| all.join(&name[..200]))
}

#[derive(Debug, Default, Serialize)]
pub struct Kept { pub session: String, pub title: String, pub updated: u64, /** Open in another program. */ pub busy: bool }

pub fn sessions(root: &Path) -> Vec<Kept> {
    sessions_in(&home(), root)
}
fn sessions_in(home: &Path, root: &Path) -> Vec<Kept> {
    let open = open_ones(home);
    let mut all: Vec<Kept> = fs::read_dir(folder(home, root)).into_iter().flatten().flatten().filter_map(|e| {
        let p = e.path();
        let id = p.file_stem()?.to_str()?.to_owned();
        if p.extension()? != "jsonl" || !is_id(&id) {
            return None;
        }
        let updated = e.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
        Some(Kept { title: name_of(&p)?, updated, busy: open.contains(&id), session: id })
    }).collect();
    all.sort_by_key(|k| std::cmp::Reverse(k.updated));
    all
}

/// Those open now in a Claude Code.
fn open_ones(home: &Path) -> HashSet<String> {
    fs::read_dir(home.join("sessions")).into_iter().flatten().flatten().filter_map(|e| {
        let v: Value = serde_json::from_slice(&fs::read(e.path()).ok()?).ok()?;
        let pid = v["pid"].as_i64()?;
        #[cfg(unix)]
        if unsafe { libc::kill(pid as i32, 0) } != 0 { return None; }
        let _ = pid;
        Some(v["sessionId"].as_str()?.to_owned())
    }).collect()
}

/// Files can be very big: only their ends are read.
fn name_of(path: &Path) -> Option<String> {
    const PIECE: u64 = 96 * 1024;
    let mut f = fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let mut head = Vec::new();
    Read::by_ref(&mut f).take(PIECE).read_to_end(&mut head).ok()?;
    let mut tail = Vec::new();
    if size > PIECE {
        f.seek(SeekFrom::Start(size.saturating_sub(PIECE).max(PIECE))).ok()?;
        f.read_to_end(&mut tail).ok()?;
    }
    let (head, tail) = (String::from_utf8_lossy(&head), String::from_utf8_lossy(&tail));
    let last = |kind: &str, key: &str| {
        let mark = format!("\"{kind}\"");
        tail.lines().rev().chain(head.lines().rev()).filter(|l| l.contains(&mark)).find_map(|l| { let v: Value = serde_json::from_str(l).ok()?; (s(&v, "type") == kind).then(|| s(&v, key).to_owned()) }).filter(|t| !t.is_empty())
    };
    let first = || {
        head.lines().filter(|l| l.contains("\"user\"")).find_map(|l| {
            let v: Value = serde_json::from_str(l).ok()?;
            if s(&v, "type") != "user" || v["isMeta"] == true || v["isSidechain"] == true { return None; }
            written(&text_of(&v["message"]["content"])).filter(|w| w.0 == "user").map(|w| title(&w.1))
        }).filter(|t| !t.is_empty())
    };
    last("custom-title", "customTitle").or_else(|| last("ai-title", "aiTitle")).or_else(first)
}

/// Fills a conversation with what was said in it.
pub fn recall(chat: &mut Chat, session: &str) -> Result<()> {
    recall_in(&home(), chat, session)
}
fn recall_in(home: &Path, chat: &mut Chat, session: &str) -> Result<()> {
    let file = find(home, &chat.root, session)?;
    let text = fs::read(&file)?;
    let lines: Vec<Value> = text.split(|b| *b == b'\n').filter_map(|l| serde_json::from_slice(l).ok()).collect();
    // What was left behind when going back is in the file too: from the end, each one says what was before.
    let by: HashMap<&str, usize> = lines.iter().enumerate().filter_map(|(i, l)| Some((l["uuid"].as_str()?, i))).collect();
    let mut chain = Vec::new();
    let mut at = lines.iter().rposition(|l| ["user", "assistant"].contains(&s(l, "type")) && l["isSidechain"] != true);
    while let Some(i) = at {
        chain.push(i);
        let up = lines[i]["parentUuid"].as_str().or(lines[i]["logicalParentUuid"].as_str());
        at = up.and_then(|u| by.get(u)).copied().filter(|n| *n < i);
    }
    chain.reverse();
    // Several tools at once hang from different parts of the same message.
    let on: HashSet<usize> = chain.iter().copied().collect();
    let messages: HashSet<&str> = chain.iter().map(|i| s(&lines[*i]["message"], "id")).filter(|m| !m.is_empty()).collect();
    let uses: HashSet<&str> = lines.iter().filter(|l| messages.contains(s(&l["message"], "id"))).flat_map(|l| l["message"]["content"].as_array().into_iter().flatten()).filter_map(|b| b["id"].as_str()).collect();
    let mut r = Reader::default();
    chat.past = true;
    for (i, l) in lines.iter().enumerate() {
        let joined = messages.contains(s(&l["message"], "id")) || l["message"]["content"].as_array().into_iter().flatten().any(|b| b["tool_use_id"].as_str().is_some_and(|t| uses.contains(t)));
        if l["isSidechain"] != true && (on.contains(&i) || joined) {
            read(chat, &mut r, l);
        }
    }
    chat.past = false;
    chat.rest();
    chat.meta.plan.clear();
    chat.meta.title = name_of(&file).unwrap_or_default();
    Ok(())
}

fn find(home: &Path, root: &Path, session: &str) -> Result<PathBuf> {
    if !is_id(session) {
        return invalid("Conversación no válida");
    }
    let file = folder(home, root).join(format!("{session}.jsonl"));
    if file.is_file() { Ok(file) } else { Err(Error::NotFound(session.into())) }
}

pub fn delete(root: &Path, session: &str) -> Result<()> {
    delete_in(&home(), root, session)
}
fn delete_in(home: &Path, root: &Path, session: &str) -> Result<()> {
    let file = find(home, root, session)?;
    if open_ones(home).contains(session) {
        return Err(Error::Conflict("Esa conversación está abierta en otro Claude Code. Ciérrala antes".into()));
    }
    fs::remove_file(&file)?;
    // What its agents said, and the copies of files it made to go back.
    for dir in [file.with_extension(""), home.join("file-history").join(session), home.join("session-env").join(session)] {
        if dir.is_dir() { fs::remove_dir_all(dir)?; }
    }
    Ok(())
}

pub fn rename(root: &Path, session: &str, name: &str) -> Result<()> {
    let file = find(&home(), root, session)?;
    let mut line = json!({ "type": "custom-title", "customTitle": name, "sessionId": session }).to_string();
    line.push('\n');
    let before = fs::metadata(&file)?.modified()?;
    let mut f = fs::OpenOptions::new().append(true).open(&file)?;
    f.write_all(line.as_bytes())?;
    Ok(f.set_modified(before)?)
}

/// What the user sends, as Claude Code wants it.
pub fn message(id: &str, text: &str, images: &[(String, String)]) -> Value {
    let mut content: Vec<Value> = images.iter().map(|(kind, data)| json!({ "type": "image", "source": { "type": "base64", "media_type": kind, "data": data } })).collect();
    content.push(json!({ "type": "text", "text": text }));
    json!({ "type": "user", "uuid": id, "message": { "role": "user", "content": content }, "parent_tool_use_id": null })
}

/// What the user has just written, to show it.
pub fn mine(id: &str, text: &str, images: usize) -> Item {
    Item { id: id.into(), kind: "user".into(), text: text.into(), images, time: now(), ..Default::default() }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn while_it_writes_and_when_it_ends_are_the_same() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("a.txt"), "uno\ndos\n").unwrap();
        let file = t.path().join("a.txt").to_string_lossy().into_owned();
        let (mut c, mut r) = (Chat::new(t.path().into(), "claude"), Reader::default());
        let input = json!({ "file_path": file, "old_string": "dos", "new_string": "tres" });
        for m in [
            json!({"type": "system", "subtype": "init", "session_id": "s1", "permissionMode": "default"}),
            json!({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "m", "usage": {"input_tokens": 2, "cache_read_input_tokens": 100, "output_tokens": 1}}}}),
            json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "pien"}}}),
            json!({"type": "assistant", "message": {"id": "m", "content": [{"type": "thinking", "thinking": "pienso"}]}}),
            json!({"type": "stream_event", "event": {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "ho"}}}),
            json!({"type": "assistant", "message": {"id": "m", "content": [{"type": "text", "text": "hola"}]}}),
            json!({"type": "stream_event", "event": {"type": "content_block_start", "index": 2, "content_block": {"type": "tool_use", "id": "t1", "name": "Edit", "input": {}}}}),
            json!({"type": "assistant", "message": {"id": "m", "content": [{"type": "tool_use", "id": "t1", "name": "Edit", "input": input}]}}),
        ] { read(&mut c, &mut r, &m); }
        assert_eq!(c.items.iter().map(|i| (i.kind.as_str(), i.text.as_str())).collect::<Vec<_>>(), [("thought", "pienso"), ("text", "hola"), ("tool", "")]);
        assert_eq!(c.meta.usage.used, 103);
        let q = json!({"tool_name": "Edit", "input": input, "tool_use_id": "t1", "permission_suggestions": [{"type": "setMode", "mode": "acceptEdits", "destination": "session"}]});
        ask(&mut c, "q1", &q);
        assert_eq!(c.meta.asks[0].options.iter().map(|o| o.id.as_str()).collect::<Vec<_>>(), ["yes", "always:0", "no"]);
        assert_eq!(c.get("t1").unwrap().tool.as_ref().unwrap().diffs[0].hunks[0].lines, [" uno", "-dos", "+tres"]);
        assert_eq!(answer(&q, "always:0", "", &Value::Null)["updatedPermissions"][0]["mode"], "acceptEdits");
        assert_eq!(answer(&q, "no", "otra cosa", &Value::Null)["interrupt"], false);
        fs::write(t.path().join("a.txt"), "uno\ntres\n").unwrap();
        read(&mut c, &mut r, &json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}, "tool_use_result": {"filePath": file, "originalFile": "uno\ndos\n", "structuredPatch": [{"oldStart": 1, "newStart": 1, "lines": [" uno", "-dos", "+tres"]}]}}));
        let tool = c.get("t1").unwrap().tool.clone().unwrap();
        assert_eq!((tool.status.as_str(), tool.target.as_str(), tool.diffs[0].added), ("done", "a.txt", 1));
        assert_eq!(c.meta.changes.len(), 1);
        read(&mut c, &mut r, &json!({"type": "result", "subtype": "error_during_execution", "errors": ["x"], "total_cost_usd": 0.5}));
        assert!(c.items.last().unwrap().kind == "error" && c.meta.usage.cost == 0.5 && c.meta.asks.is_empty());
    }

    #[test]
    fn keeps_what_was_not_left_behind() {
        let t = tempfile::tempdir().unwrap();
        let root = Path::new("/home/ana/mi_proyecto");
        let dir = t.path().join("projects/-home-ana-mi-proyecto");
        fs::create_dir_all(dir.join("s1")).unwrap();
        let line = |u: &str, p: Option<&str>, kind: &str, content: Value| json!({"type": kind, "uuid": u, "parentUuid": p, "message": {"id": if kind == "assistant" { u } else { "" }, "content": content}, "timestamp": "2027-01-01T11:53:14.946Z"}).to_string();
        let all = [
            line("a", None, "user", json!("hola")),
            line("b", Some("a"), "assistant", json!([{"type": "text", "text": "vieja"}])),
            line("c", Some("a"), "assistant", json!([{"type": "text", "text": "nueva"}])),
            line("d", Some("c"), "user", json!("<command-name>/model</command-name><command-args>x</command-args>")),
            json!({"type": "ai-title", "aiTitle": "Un saludo"}).to_string(),
        ].join("\n") + "\n";
        fs::write(dir.join("s1.jsonl"), all).unwrap();
        fs::write(dir.join("vacia.jsonl"), "{\"type\":\"mode\"}\n").unwrap();
        let list = sessions_in(t.path(), root);
        assert_eq!(list.iter().map(|k| (k.session.as_str(), k.title.as_str())).collect::<Vec<_>>(), [("s1", "Un saludo")]);
        let mut c = Chat::new(root.into(), "claude");
        recall_in(t.path(), &mut c, "s1").unwrap();
        assert_eq!(c.items.iter().map(|i| i.text.as_str()).collect::<Vec<_>>(), ["hola", "nueva", "/model x"]);
        assert_eq!(c.items[0].time, 1_798_804_394_946);
        assert!(delete_in(t.path(), root, "../x").is_err());
        fs::create_dir(t.path().join("sessions")).unwrap();
        fs::write(t.path().join("sessions/1.json"), json!({"pid": std::process::id(), "sessionId": "s1"}).to_string()).unwrap();
        assert!(delete_in(t.path(), root, "s1").is_err());
        fs::remove_dir_all(t.path().join("sessions")).unwrap();
        delete_in(t.path(), root, "s1").unwrap();
        assert!(sessions_in(t.path(), root).is_empty() && !dir.join("s1").exists());
    }
}
