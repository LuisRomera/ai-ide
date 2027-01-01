//! Agents that speak the Agent Client Protocol. One process for each of them has all its conversations.

use super::{needs_sign_in, talk, Hub, Images, Live, Mouth, Order, Said, Start, Talking};
use aide_core::{agents::{self as core, acp::{self, Reader, FREE}, chat::title, claude::{mine, millis, Kept}}};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex, MutexGuard}, time::{Duration, Instant}};
use tokio::sync::{mpsc::UnboundedReceiver, oneshot};

type Answer = std::result::Result<Value, String>;

/// A conversation, as the process sees it.
struct Room { live: Arc<Live>, reader: Reader }

#[derive(Default)]
struct Inside {
    waits: HashMap<u64, oneshot::Sender<Answer>>,
    rooms: HashMap<String, Room>,
    /// What came before knowing whose it was.
    early: HashMap<String, Vec<Value>>,
    /// Questions without an answer: how the agent calls them, and what is yes.
    asks: HashMap<String, (Value, String)>,
    dead: Option<String>,
    used: Option<Instant>,
}

pub struct Link { run: Talking, inside: Arc<Mutex<Inside>>, next: AtomicU64, about: Value }

fn lock(i: &Mutex<Inside>) -> MutexGuard<'_, Inside> {
    i.lock().unwrap_or_else(|e| e.into_inner())
}

fn heard(inside: &Mutex<Inside>, mouth: &Mouth, said: Said) {
    let m = match said {
        Said::Line(m) => m,
        Said::Ended(why) => {
            let mut i = lock(inside);
            let why = if why.is_empty() { "El agente ha terminado".to_owned() } else { why };
            for (_, w) in i.waits.drain() { let _ = w.send(Err(why.clone())); }
            i.dead = Some(why);
            return;
        }
    };
    let (method, p) = (m["method"].as_str().unwrap_or_default(), &m["params"]);
    let mut i = lock(inside);
    if method.is_empty() {
        if let Some(w) = m["id"].as_u64().and_then(|n| i.waits.remove(&n)) {
            let _ = w.send(if m["error"].is_object() { Err(if m["error"]["code"] == -32000 { format!("auth_required: {}", acp::error(&m["error"])) } else { acp::error(&m["error"]) }) } else { Ok(m["result"].clone()) });
        }
        return;
    }
    let session = p["sessionId"].as_str().unwrap_or_default().to_owned();
    match method {
        "session/update" => match i.rooms.get_mut(&session) {
            Some(r) => update(r, &p["update"]),
            // Agents that other agents start are not ours to show.
            None => if i.early.len() < 50 { i.early.entry(session).or_default().push(p["update"].clone()); },
        },
        "session/request_permission" => {
            let Some(r) = i.rooms.get_mut(&session) else { return mouth.say(&json!({ "jsonrpc": "2.0", "id": m["id"], "result": { "outcome": { "outcome": "cancelled" } } })) };
            if let Some(o) = acp::yes(p).filter(|_| r.live.say(|c| acp::is_settled(c, p))) {
                r.live.with(|c| acp::update(c, &mut r.reader, &with(&p["toolCall"], "tool_call_update")));
                return mouth.say(&json!({ "jsonrpc": "2.0", "id": m["id"], "result": { "outcome": { "outcome": "selected", "optionId": o } } }));
            }
            let id = core::new_id();
            r.live.with(|c| acp::ask(c, &mut r.reader, &id, p));
            i.asks.insert(id, (m["id"].clone(), acp::yes(p).unwrap_or_default()));
        }
        // What is not understood needs no answer, unless it has a number.
        _ if m["id"].is_null() => {}
        _ => mouth.say(&json!({ "jsonrpc": "2.0", "id": m["id"], "error": { "code": -32601, "message": "Method not found" } })),
    }
}
fn with(v: &Value, kind: &str) -> Value {
    let mut v = v.clone();
    v["sessionUpdate"] = json!(kind);
    v
}

fn update(r: &mut Room, u: &Value) {
    let (live, reader) = (&r.live, &mut r.reader);
    if u["sessionUpdate"].as_str().is_some_and(|k| k.ends_with("_chunk")) { live.say(|c| acp::update(c, reader, u)) } else { live.with(|c| acp::update(c, reader, u)) }
}

impl Link {
    async fn start(hub: &Hub, agent: &str) -> std::result::Result<Self, String> {
        let (config, id) = (hub.config.clone(), agent.to_owned());
        // Some say that conversations without a folder are of the one where they start.
        let home = std::env::home_dir().unwrap_or_else(std::env::temp_dir);
        let inside = Arc::new(Mutex::new(Inside { used: Some(Instant::now()), ..Default::default() }));
        let i = inside.clone();
        let run = tokio::task::spawn_blocking(move || {
            let c = core::acp_command(&config, &id, &home)?;
            let own: Arc<std::sync::OnceLock<Mouth>> = Default::default();
            let back = own.clone();
            let out = talk(c, move |s| heard(&i, back.wait(), s))?;
            let _ = own.set(out.mouth.clone());
            Ok::<_, aide_core::Error>(out)
        }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
        let mut link = Self { run, inside, next: AtomicU64::new(1), about: Value::Null };
        let hello = json!({ "protocolVersion": 1, "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false }, "clientInfo": { "name": "ai-ide", "title": "AI IDE", "version": env!("CARGO_PKG_VERSION") } });
        link.about = tokio::time::timeout(Duration::from_secs(60), link.call("initialize", hello)).await.map_err(|_| "No ha respondido a tiempo".to_owned())??;
        Ok(link)
    }

    fn send(&self, method: &str, params: Value) -> oneshot::Receiver<Answer> {
        let (tx, rx) = oneshot::channel();
        let n = self.next.fetch_add(1, Ordering::Relaxed);
        let mut i = lock(&self.inside);
        i.used = Some(Instant::now());
        match &i.dead { Some(why) => { let _ = tx.send(Err(why.clone())); return rx; } None => i.waits.insert(n, tx) };
        drop(i);
        self.run.mouth.say(&json!({ "jsonrpc": "2.0", "id": n, "method": method, "params": params }));
        rx
    }
    async fn call(&self, method: &str, params: Value) -> Answer {
        self.send(method, params).await.unwrap_or_else(|_| Err("El agente ha terminado".into()))
    }
    fn can(&self, what: &str) -> bool {
        !self.about["agentCapabilities"]["sessionCapabilities"][what].is_null()
    }
    fn enter(&self, session: &str, live: &Arc<Live>) {
        let mut i = lock(&self.inside);
        let mut room = Room { live: live.clone(), reader: Reader::default() };
        for u in i.early.remove(session).unwrap_or_default() { update(&mut room, &u); }
        i.rooms.insert(session.into(), room);
    }
    fn is_dead(&self) -> bool { lock(&self.inside).dead.is_some() }
    pub fn is_idle(&self, limit: Duration) -> bool {
        let i = lock(&self.inside);
        i.dead.is_some() || i.rooms.is_empty() && i.waits.is_empty() && i.used.is_none_or(|t| t.elapsed() > limit)
    }
}

async fn link(hub: &Hub, agent: &str) -> std::result::Result<Arc<Link>, String> {
    // One waits for the other: there is only one for each agent.
    let mut all = hub.links.lock().await;
    if let Some(l) = all.get(agent).filter(|l| !l.is_dead()) { return Ok(l.clone()); }
    let l = Arc::new(Link::start(hub, agent).await?);
    all.insert(agent.into(), l.clone());
    Ok(l)
}

pub async fn sessions(hub: &Hub, agent: &str, root: &Path) -> std::result::Result<Vec<Kept>, String> {
    let l = link(hub, agent).await?;
    if !l.can("list") { return Ok(Vec::new()); }
    let (mut all, mut cursor) = (Vec::new(), Value::Null);
    for _ in 0..20 {
        let mut q = json!({ "cwd": root });
        if !cursor.is_null() { q["cursor"] = cursor; }
        let v = l.call("session/list", q).await?;
        let page = v["sessions"].as_array().cloned().unwrap_or_default();
        all.extend(page.iter().filter(|s| s["cwd"].as_str().is_none_or(|c| Path::new(c) == root)).map(|s| Kept { session: s["sessionId"].as_str().unwrap_or_default().into(), title: s["title"].as_str().unwrap_or_default().into(), updated: s["updatedAt"].as_str().and_then(millis).unwrap_or(0), busy: false }));
        cursor = v["nextCursor"].clone();
        if cursor.is_null() || page.is_empty() { break; }
    }
    all.sort_by_key(|k| std::cmp::Reverse(k.updated));
    Ok(all)
}

pub async fn delete(hub: &Hub, agent: &str, session: &str) -> std::result::Result<(), String> {
    let l = link(hub, agent).await?;
    if !l.can("delete") { return Err("Este agente no permite borrar conversaciones".into()); }
    l.call("session/delete", json!({ "sessionId": session })).await.map(|_| ())
}

/// Opens or makes the conversation, and gives its name.
async fn enter(live: &Arc<Live>, l: &Link, start: &Start) -> std::result::Result<String, String> {
    let tools: Vec<Value> = live.way.iter().map(|w| json!({ "name": "ai-ide", "command": w.program, "args": w.args, "env": [{ "name": super::ide::WHERE, "value": w.url }] })).collect();
    let here = json!({ "cwd": live.root, "mcpServers": tools });
    let (session, about) = match &start.session {
        Some(s) => {
            let mut s = s.clone();
            let mut q = here.clone();
            if start.fork {
                q["sessionId"] = json!(s);
                s = l.call("session/fork", q.clone()).await?["sessionId"].as_str().unwrap_or_default().into();
            }
            q["sessionId"] = json!(s);
            live.with(|c| { if !c.items.is_empty() { c.clear(); } c.past = true; c.meta.session = s.clone(); });
            l.enter(&s, live);
            let loads = l.about["agentCapabilities"]["loadSession"] == true;
            let out = l.call(if loads { "session/load" } else { "session/resume" }, q).await;
            live.with(|c| { c.past = false; c.rest(); });
            (s, out?)
        }
        None => {
            let mut q = here;
            if let Some(t) = core::unseen(&live.root, &live.agent) { q["_meta"] = json!({ "antigravity": { "systemPrompt": { "append": t } } }); }
            let v = l.call("session/new", q).await?;
            let s = v["sessionId"].as_str().unwrap_or_default().to_owned();
            l.enter(&s, live);
            (s, v)
        }
    };
    live.with(|c| { acp::choices(c, &about); c.meta.session = session.clone(); });
    Ok(session)
}

/// Changes something that can be chosen.
async fn set(live: &Live, l: &Link, session: &str, choice: &str, value: &str) {
    let Some(c) = live.with(|c| c.meta.choices.iter().find(|c| c.id == choice || c.kind == choice).cloned()) else { return };
    if !c.values.iter().any(|v| v.value == value) { return; }
    let free = value == FREE;
    if c.kind == "mode" && (free || c.id == "@none") {
        // The agent goes on asking, and the IDE answers; but a plan would not let it work.
        if let Some(plain) = c.values.iter().map(|v| v.value.as_str()).find(|v| ["default", "build", "code"].contains(v)).filter(|_| free && c.id != "@none") { change(l, session, &c.id, plain).await.ok(); }
    } else if c.value != value {
        match change(l, session, &c.id, value).await {
            Ok(v) => live.with(|chat| acp::choices(chat, &v)),
            Err(e) => return live.wrong(&e),
        }
    }
    live.with(|chat| if let Some(x) = chat.meta.choices.iter_mut().find(|x| x.id == c.id) { x.value = value.into(); });
}
async fn change(l: &Link, session: &str, id: &str, value: &str) -> Answer {
    match id {
        "@mode" => l.call("session/set_mode", json!({ "sessionId": session, "modeId": value })).await,
        "@model" => l.call("session/set_model", json!({ "sessionId": session, "modelId": value })).await,
        _ => l.call("session/set_config_option", json!({ "sessionId": session, "configId": id, "value": match value { "true" => json!(true), "false" => json!(false), v => json!(v) } })).await,
    }
}

/// `false` when it is not needed any more.
async fn wait(live: &Live, orders: &mut UnboundedReceiver<Order>, queue: &mut Vec<(String, Images)>) -> bool {
    live.with(|c| { c.rest(); c.meta.state = "ended".into(); });
    loop {
        match orders.recv().await {
            Some(Order::Prompt { text, images }) => { queue.push((text, images)); return true; }
            Some(Order::Close(done)) => { let _ = done.send(()); return false; }
            Some(_) => {}
            None => return false,
        }
    }
}

pub async fn run(live: Arc<Live>, hub: &Hub, mut start: Start, mut orders: UnboundedReceiver<Order>) {
    let mut queue: Vec<(String, Images)> = Vec::new();
    'link: loop {
        let opened = match link(hub, &live.agent).await { Ok(l) => enter(&live, &l, &start).await.map(|s| (l, s)), Err(e) => Err(e) };
        let (l, session) = match opened {
            Ok(x) => x,
            Err(e) => {
                live.wrong(&e);
                // It may have signed in meanwhile, and the process would not know.
                if needs_sign_in(&e) { hub.links.lock().await.remove(&live.agent); }
                if !wait(&live, &mut orders, &mut queue).await { return; }
                continue;
            }
        };
        // The model first: the others may depend on it.
        for k in ["model", "effort", "mode"] {
            let v = start.choice(k).to_owned();
            if !v.is_empty() { set(&live, &l, &session, k, &v).await; }
        }
        start.session = Some(session.clone());
        start.fork = false;
        live.state("idle");
        let mut turn: Option<oneshot::Receiver<Answer>> = None;
        loop {
            if turn.is_none() && !queue.is_empty() {
                let (text, images) = queue.remove(0);
                live.with(|c| {
                    if c.meta.title.is_empty() && !text.starts_with('/') { c.meta.title = title(&text); }
                    c.meta.queued = queue.iter().map(|q| q.0.clone()).collect();
                    c.put(mine(&core::new_id(), &text, images.len()));
                    c.meta.state = "working".into();
                    c.meta.sign_in = false;
                });
                turn = Some(l.send("session/prompt", json!({ "sessionId": session, "prompt": acp::prompt(&text, &images) })));
            }
            let order = tokio::select! {
                biased;
                o = orders.recv() => o,
                end = async { match turn.as_mut() { Some(t) => t.await, None => std::future::pending().await } } => {
                    turn = None;
                    let end = end.unwrap_or_else(|_| Err("El agente ha terminado".into()));
                    live.with(|c| {
                        c.meta.state = "idle".into();
                        c.meta.note.clear();
                        match &end { Ok(v) => acp::ended(c, v), Err(_) => { c.rest(); c.recount(); } }
                    });
                    if let Err(e) = end {
                        live.wrong(&e);
                        if l.is_dead() || needs_sign_in(&e) {
                            hub.links.lock().await.remove(&live.agent);
                            keep_choices(&live, &mut start);
                            if !wait(&live, &mut orders, &mut queue).await { return; }
                            live.with(|c| c.clear());
                            continue 'link;
                        }
                    }
                    continue;
                }
            };
            match order {
                None => return,
                Some(Order::Close(done)) => {
                    l.run.mouth.say(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session } }));
                    if l.can("close") { let _ = tokio::time::timeout(Duration::from_secs(5), l.call("session/close", json!({ "sessionId": session }))).await; }
                    lock(&l.inside).rooms.remove(&session);
                    live.state("ended");
                    let _ = done.send(());
                    return;
                }
                Some(Order::Prompt { text, images }) => {
                    if l.is_dead() {
                        queue.push((text, images));
                        keep_choices(&live, &mut start);
                        live.with(|c| c.clear());
                        continue 'link;
                    }
                    queue.push((text, images));
                    if turn.is_some() { live.with(|c| c.meta.queued = queue.iter().map(|q| q.0.clone()).collect()); }
                }
                Some(Order::Unqueue { at }) => if at < queue.len() {
                    queue.remove(at);
                    live.with(|c| c.meta.queued = queue.iter().map(|q| q.0.clone()).collect());
                },
                Some(Order::Answer { ask, option, say, .. }) => {
                    let Some((id, yes)) = lock(&l.inside).asks.remove(&ask) else { continue };
                    let mode = option.strip_prefix("mode:").map(String::from);
                    let option = if mode.is_some() { yes } else { option };
                    l.run.mouth.say(&json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "selected", "optionId": option } } }));
                    // The protocol has no place for why: it goes after.
                    if !say.trim().is_empty() { queue.insert(0, (say, Vec::new())); }
                    live.with(|c| { c.meta.asks.retain(|a| a.id != ask); c.meta.queued = queue.iter().map(|q| q.0.clone()).collect(); });
                    if let Some(m) = mode { set(&live, &l, &session, "mode", &m).await; }
                }
                Some(Order::Set { choice, value }) => set(&live, &l, &session, &choice, &value).await,
                Some(Order::Stop) => {
                    l.run.mouth.say(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session } }));
                    let asks: Vec<String> = live.with(|c| std::mem::take(&mut c.meta.asks)).into_iter().map(|a| a.id).collect();
                    for a in asks {
                        let id = lock(&l.inside).asks.remove(&a);
                        if let Some((id, _)) = id { l.run.mouth.say(&json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "cancelled" } } })); }
                    }
                }
                Some(Order::Refresh | Order::Rename(_)) => {}
            }
        }
    }
}

fn keep_choices(live: &Live, start: &mut Start) {
    start.choices = live.with(|c| c.meta.choices.iter().map(|c| (c.kind.clone(), c.value.clone())).collect());
}
