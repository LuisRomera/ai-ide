//! Claude Code, through the way in that it has for other programs.

use super::{talk, Live, Order, Said, Start, Talking};
use aide_core::{agents::{self as core, chat::title, claude::{self, Reader}}};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::{Duration, Instant}};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

enum For { Hello, Context, Limits, Set(String, String) }

struct Settings { model: String, effort: String, mode: String }

struct Program { run: Talking, said: UnboundedReceiver<Said>, waits: HashMap<String, For>, asks: HashMap<String, Value>, n: u64 }

impl Program {
    fn start(live: &Live, s: &Settings, how: &[String]) -> aide_core::Result<Self> {
        let mut args: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--forward-subagent-text", "--permission-prompt-tool", "stdio", "--permission-mode", &s.mode].map(String::from).into();
        // To be able to change to that mode later; it does not want it for the administrator.
        if !is_root() { args.push("--allow-dangerously-skip-permissions".into()); }
        for (k, v) in [("--model", &s.model), ("--effort", &s.effort)] {
            if !v.is_empty() && v != "default" { args.extend([k.into(), v.clone()]); }
        }
        if let Some(t) = core::unseen(&live.root, "claude") { args.extend(["--append-system-prompt".into(), t]); }
        if let Some(f) = &live.note {
            // The IDE already asks for what it does.
            args.extend(["--mcp-config".into(), f.to_string_lossy().into_owned(), "--allowedTools".into(), "mcp__ai-ide".into()]);
        }
        args.extend_from_slice(how);
        let (tx, said) = unbounded_channel();
        let mut c = core::command("claude", &args, &live.root)?;
        // The user may take a while to give permission.
        c.env("MCP_TOOL_TIMEOUT", "86400000");
        let run = talk(c, move |s| { let _ = tx.send(s); })?;
        let mut p = Self { run, said, waits: HashMap::new(), asks: HashMap::new(), n: 0 };
        p.control(json!({ "subtype": "initialize" }), Some(For::Hello));
        p.control(json!({ "subtype": "set_max_thinking_tokens", "max_thinking_tokens": null, "thinking_display": "summarized" }), None);
        Ok(p)
    }
    fn control(&mut self, request: Value, why: Option<For>) {
        self.n += 1;
        let id = format!("ide-{}", self.n);
        self.run.mouth.say(&json!({ "type": "control_request", "request_id": id, "request": request }));
        if let Some(w) = why { self.waits.insert(id, w); }
    }
    fn reply(&self, id: &str, response: Value) {
        self.run.mouth.say(&json!({ "type": "control_response", "response": { "subtype": "success", "request_id": id, "response": response } }));
    }
}

#[cfg(unix)]
fn is_root() -> bool {
    // Without more libraries: the folder of the process belongs to who runs it.
    std::fs::metadata("/proc/self").is_ok_and(|m| std::os::unix::fs::MetadataExt::uid(&m) == 0) || std::env::var("USER").is_ok_and(|u| u == "root")
}
#[cfg(not(unix))]
fn is_root() -> bool { false }

pub async fn run(live: Arc<Live>, start: Start, mut orders: UnboundedReceiver<Order>) {
    let mode = match start.choice("mode") { "" => "default", m => m }.to_owned();
    let mut s = Settings { model: start.choice("model").into(), effort: start.choice("effort").into(), mode };
    let mut reader = Reader::default();
    let mut fork = start.fork;
    let mut session = start.session.clone().unwrap_or_default();
    // Whether there is already something to go on with.
    let mut kept = !session.is_empty();
    if kept {
        let (l, from) = (live.clone(), session.clone());
        let read = tokio::task::spawn_blocking(move || l.with(|c| claude::recall(c, &from).map(|()| c.meta.session = if fork { String::new() } else { from.clone() }))).await;
        if let Ok(Err(e)) = read { live.wrong(&e.to_string()); }
    }
    let mut first: Option<Order> = None;
    let mut spent: Option<Instant> = None;
    'program: loop {
        if session.is_empty() { session = core::new_id(); }
        let mut how = vec![if kept { "--resume".into() } else { "--session-id".into() }, session.clone()];
        if fork { how.push("--fork-session".into()); }
        let mut p = match Program::start(&live, &s, &how) {
            Ok(p) => p,
            Err(e) => {
                live.wrong(&e.to_string());
                live.state("ended");
                if !wait(&live, &mut orders, &mut first).await { return; }
                continue;
            }
        };
        live.with(|c| {
            if !fork { c.meta.session = session.clone(); }
            c.meta.state = if first.is_some() { "working" } else { "starting" }.into();
        });
        let mut restart = false;
        loop {
            let order = if let Some(o) = first.take() { Some(o) } else {
                tokio::select! {
                    biased;
                    said = p.said.recv() => {
                        match said {
                            Some(Said::Line(m)) => {
                                let done = m["type"] == "result";
                                line(&live, &mut reader, &mut p, &mut s, m);
                                if done {
                                    fork = false;
                                    kept = true;
                                    session = live.with(|c| c.meta.session.clone());
                                    p.control(json!({ "subtype": "get_context_usage", "detail": "summary" }), Some(For::Context));
                                    if spent.is_none_or(|t| t.elapsed() > Duration::from_secs(60)) { spent = Some(Instant::now()); p.control(json!({ "subtype": "get_usage" }), Some(For::Limits)); }
                                    if restart { continue 'program; }
                                }
                            }
                            Some(Said::Ended(why)) => {
                                live.with(|c| { c.rest(); c.meta.state = "ended".into(); });
                                if !why.is_empty() { live.wrong(&why); }
                                if !wait(&live, &mut orders, &mut first).await { return; }
                                continue 'program;
                            }
                            None => return,
                        }
                        continue;
                    }
                    o = orders.recv() => o,
                }
            };
            match order {
                None => return,
                Some(Order::Close(done)) => {
                    // It writes what it has left before it ends.
                    p.run.finish().await;
                    live.state("ended");
                    let _ = done.send(());
                    return;
                }
                Some(Order::Prompt { text, images }) => {
                    let id = core::new_id();
                    live.with(|c| {
                        if c.meta.title.is_empty() && !text.starts_with('/') { c.meta.title = title(&text); }
                        c.put(claude::mine(&id, &text, images.len()));
                        c.meta.state = "working".into();
                        c.meta.sign_in = false;
                    });
                    kept = kept || fork;
                    p.run.mouth.say(&claude::message(&id, &text, &images));
                }
                Some(Order::Answer { ask, option, say, answers }) => if let Some(q) = p.asks.remove(&ask) {
                    p.reply(&ask, claude::answer(&q, &option, &say, &answers));
                    let mode = option.strip_prefix("mode:").map(Into::into).or_else(|| {
                        let sug = q["permission_suggestions"].get(option.strip_prefix("always:")?.parse::<usize>().ok()?)?;
                        (sug["type"] == "setMode").then(|| sug["mode"].as_str().unwrap_or_default().to_owned())
                    });
                    live.with(|c| {
                        c.meta.asks.retain(|a| a.id != ask);
                        if let Some(m) = mode { claude::pick(c, "mode", &m); s.mode = m; }
                        if !say.trim().is_empty() { c.say("user", say); }
                    });
                },
                Some(Order::Set { choice, value }) => match choice.as_str() {
                    "mode" => p.control(json!({ "subtype": "set_permission_mode", "mode": value }), Some(For::Set(choice, value))),
                    "model" => p.control(json!({ "subtype": "set_model", "model": if value == "default" { Value::Null } else { json!(value) } }), Some(For::Set(choice, value))),
                    "effort" => {
                        // This one is only read when it starts.
                        s.effort = value.clone();
                        let busy = live.with(|c| { claude::pick(c, "effort", &value); if value.is_empty() { set_empty(c); } c.meta.state != "idle" });
                        if busy { restart = true; } else { continue 'program; }
                    }
                    _ => {}
                },
                Some(Order::Stop) => {
                    for id in p.asks.drain().map(|(id, _)| id).collect::<Vec<_>>() { p.reply(&id, json!({ "behavior": "deny", "message": "Interrupted by the user", "interrupt": true })); }
                    live.with(|c| c.meta.asks.clear());
                    p.control(json!({ "subtype": "interrupt" }), None);
                }
                Some(Order::Refresh) => {
                    p.control(json!({ "subtype": "get_context_usage", "detail": "full" }), Some(For::Context));
                    p.control(json!({ "subtype": "get_usage" }), Some(For::Limits));
                }
                Some(Order::Rename(t)) => p.control(json!({ "subtype": "rename_session", "title": t }), None),
                Some(Order::Unqueue { .. }) => {}
            }
        }
    }
}

fn set_empty(c: &mut aide_core::agents::chat::Chat) {
    if let Some(e) = c.meta.choices.iter_mut().find(|c| c.kind == "effort") { e.value.clear(); }
}

/// It has ended: it starts again when the user writes. `false` if it is not needed any more.
async fn wait(live: &Live, orders: &mut UnboundedReceiver<Order>, first: &mut Option<Order>) -> bool {
    loop {
        match orders.recv().await {
            Some(o @ Order::Prompt { .. }) => { *first = Some(o); return true; }
            Some(Order::Close(done)) => { let _ = done.send(()); return false; }
            Some(Order::Set { choice, value }) => live.with(|c| claude::pick(c, &choice, &value)),
            Some(_) => {}
            None => return false,
        }
    }
}

fn line(live: &Live, r: &mut Reader, p: &mut Program, s: &mut Settings, m: Value) {
    match m["type"].as_str().unwrap_or_default() {
        "stream_event" if m["event"]["type"] == "content_block_delta" => live.say(|c| claude::read(c, r, &m)),
        "control_request" => {
            let (id, q) = (m["request_id"].as_str().unwrap_or_default().to_owned(), &m["request"]);
            if q["subtype"] == "can_use_tool" {
                live.with(|c| claude::ask(c, &id, q));
                p.asks.insert(id, q.clone());
            } else {
                p.run.mouth.say(&json!({ "type": "control_response", "response": { "subtype": "error", "request_id": id, "error": "Not supported" } }));
            }
        }
        "control_cancel_request" => {
            let id = m["request_id"].as_str().unwrap_or_default();
            p.asks.remove(id);
            live.with(|c| c.meta.asks.retain(|a| a.id != id));
        }
        "control_response" => {
            let (a, v) = (&m["response"], &m["response"]["response"]);
            let Some(why) = p.waits.remove(a["request_id"].as_str().unwrap_or_default()) else { return };
            if a["subtype"] == "error" {
                if let For::Set(..) = why { live.wrong(a["error"].as_str().unwrap_or_default()); }
                return;
            }
            match why {
                For::Hello => {
                    live.with(|c| {
                        claude::greet(c, v, &s.model, &s.effort, &s.mode);
                        if c.meta.state == "starting" { c.meta.state = "idle".into(); }
                    });
                    p.control(json!({ "subtype": "get_usage" }), Some(For::Limits));
                    // What the instructions and the tools take is known before the first word.
                    p.control(json!({ "subtype": "get_context_usage", "detail": "summary" }), Some(For::Context));
                }
                For::Context => live.with(|c| claude::context(c, v)),
                For::Limits => live.with(|c| claude::limits(c, v)),
                For::Set(kind, value) => {
                    live.with(|c| claude::pick(c, &kind, &value));
                    if kind == "mode" { s.mode = value; } else { s.model = value; }
                }
            }
        }
        kind => live.with(|c| {
            claude::read(c, r, &m);
            match kind {
                "result" => c.meta.state = "idle".into(),
                // It can start by itself, when something it left working ends.
                "stream_event" | "assistant" if c.meta.state == "idle" => c.meta.state = "working".into(),
                _ => {}
            }
            if let Some(mode) = c.meta.choices.iter().find(|c| c.kind == "mode") { s.mode = mode.value.clone(); }
        }),
    }
}
