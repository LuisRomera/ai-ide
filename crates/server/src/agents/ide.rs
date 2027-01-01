//! Lets the agents use the IDE. Its own one calls here; the others do it through the Model Context
//! Protocol, with a small program in between ([`bridge`]) because that is what all of them know.
//!
//! Who decides what may be done is the IDE, and not each agent: what only looks goes ahead, and the
//! rest is asked in the conversation, unless its mode is that of not asking.

use super::{Hub, Live};
use crate::{browser, sockets, Shared};
use aide_core::{
    agents::{self as core, acp::FREE, api, chat::{Ask, AskOption}, ide::{self, Risk}},
    cloud, docker, k8s, term,
};
use axum::{
    extract::{Path, Query, State, WebSocketUpgrade},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path as FilePath, PathBuf},
    sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};

type Out<T> = std::result::Result<T, String>;

/// What something gives: text, and maybe a picture (its type and its data in base64).
pub struct Gave { pub text: String, pub image: Option<(String, String)> }
impl From<String> for Gave { fn from(text: String) -> Self { Self { text, image: None } } }

/// More than this does not help the model.
const ENOUGH: usize = 40_000;

/// Ends what it was doing when nobody waits for it any more.
struct Halt(Arc<AtomicBool>);
impl Drop for Halt { fn drop(&mut self) { self.0.store(true, Ordering::Relaxed); } }

async fn apart<T: Send + 'static>(f: impl FnOnce() -> Out<T> + Send + 'static) -> Out<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}
fn said(e: impl std::fmt::Display) -> String {
    // The first word is for the interface, such as `unreachable|…`.
    let e = e.to_string();
    match e.split_once('|') { Some((code, rest)) if code.chars().all(|c| c.is_ascii_lowercase() || c == '-') => rest.into(), _ => e }
}
fn shown(v: &Value) -> String {
    core::chat::shorten(&match v { Value::String(s) => s.clone(), Value::Null => "Done".into(), v => v.to_string() }, ENOUGH)
}

// ---------- Permission ----------

impl Live {
    /// Gives an answer to something that the IDE has asked. `false` if it was not the IDE.
    pub fn answered(&self, ask: &str, option: &str, say: &str) -> bool {
        let Some(w) = self.waits.lock().unwrap_or_else(|e| e.into_inner()).remove(ask) else { return false };
        let _ = w.send((option.into(), say.into()));
        true
    }
    /// Nobody is going to answer.
    pub fn unanswered(&self) {
        self.waits.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// Takes the question away however it ends.
struct Asked<'a>(&'a Live, String);
impl Drop for Asked<'_> {
    fn drop(&mut self) {
        self.0.waits.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.1);
        self.0.with(|c| c.meta.asks.retain(|a| a.id != self.1));
    }
}

/// Why not, in words for the model; empty when the user has just said no.
async fn allowed(live: &Live, item: &str, name: &str, input: &Value, risk: Risk, read_only: bool) -> Out<String> {
    if read_only && [Risk::Change, Risk::Delete].contains(&risk) {
        return Err("The user has this one as read only in the IDE, so nothing can be changed there. They can change that in its panel.".into());
    }
    if risk == Risk::Look { return Ok(String::new()); }
    let mode = live.with(|c| c.meta.choices.iter().find(|c| c.kind == "mode").map(|c| c.value.clone())).unwrap_or_default();
    if mode == "plan" { return Err("Not in plan mode: write the plan and wait.".into()); }
    let target = ide::target(name, input);
    let known = format!("{name}:{target}");
    // What takes something away, or shows a password, is asked each time.
    if mode == FREE || (risk == Risk::Change && live.allowed.lock().unwrap_or_else(|e| e.into_inner()).contains(&known)) { return Ok(String::new()); }
    let id = format!("ide-{}", core::new_id());
    let (tx, rx) = oneshot::channel();
    live.waits.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), tx);
    let asked = Asked(live, id.clone());
    let option = |id: &str, name: &str, kind: &str| AskOption { id: id.into(), name: name.into(), kind: kind.into() };
    let options = [Some(option("yes", "", "allow_once")), (risk == Risk::Change).then(|| option("always", &target, "allow_always")), Some(option("no", "", "reject_once"))].into_iter().flatten().collect();
    let reason = match risk { Risk::Delete => "Borra o puede perder algo", Risk::Secret => "Puede enseñar contraseñas o claves al modelo", _ => "" };
    live.with(|c| c.meta.asks.push(Ask { id, item: item.into(), title: format!("{target}\n{}", ide::summary(name, input)), reason: reason.into(), options, ..Default::default() }));
    let (answer, say) = rx.await.unwrap_or_default();
    drop(asked);
    match answer.as_str() {
        "yes" => Ok(say),
        "always" => { live.allowed.lock().unwrap_or_else(|e| e.into_inner()).insert(known); Ok(say) }
        _ if say.trim().is_empty() => Err(String::new()),
        _ => Err(format!("The user does not want this. They say: {say}")),
    }
}

// ---------- What can be done ----------

/// Does something with the IDE. `Err` with nothing: the user has said no.
pub async fn call(hub: &Hub, live: &Arc<Live>, item: &str, name: &str, input: &Value) -> Out<Gave> {
    api::check(name, input)?;
    let app = hub.app.get().and_then(std::sync::Weak::upgrade).ok_or("The IDE is closing")?;
    let t = |k: &str| input[k].as_str().unwrap_or_default().to_owned();
    let args: Vec<String> = input["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(Into::into)).collect();
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    if let Some(f) = ide::strays(name, &refs) { return Err(format!("`{f}` is not allowed here: `context` says where")); }

    // Where it goes, which also says how much care it needs.
    enum Place { Other, Base(Box<aide_core::db::Connection>, &'static str), Cluster(k8s::Cluster), Docker(String), Cloud(cloud::Target) }
    let (a, n, i) = (app.clone(), name.to_owned(), input.clone());
    let (place, kind, read_only) = apart(move || {
        let t = |k: &str| i[k].as_str().unwrap_or_default().to_owned();
        Ok(match n.as_str() {
            "ide_database" => { let (c, kind) = a.databases.find(&t("connection")).map_err(said)?; (Place::Base(Box::new(c), kind), kind, false) }
            "ide_kubernetes" => {
                let all = k8s::contexts(&a.config).map_err(said)?;
                let found = all["contexts"].as_array().into_iter().flatten().find(|c| c["context"] == t("context").as_str()).ok_or("There is no such context: look at ide_overview")?;
                let c: k8s::Cluster = serde_json::from_value(found.clone()).map_err(said)?;
                let only = k8s::is_read_only(&a.config, &c);
                (Place::Cluster(c), "", only)
            }
            "ide_docker" => { let c = if t("context").is_empty() { "default".into() } else { t("context") }; let only = docker::is_read_only(&a.config, &c); (Place::Docker(c), "", only) }
            "ide_cloud" => { let to: cloud::Target = serde_json::from_value(json!({ "cloud": t("cloud"), "account": t("account"), "region": t("region") })).map_err(said)?; let only = cloud::is_read_only(&a.config, &to); (Place::Cloud(to), "", only) }
            _ => (Place::Other, "", false),
        })
    }).await?;
    let risk = ide::risk(name, input, kind);
    let more = allowed(live, item, name, input, risk, read_only).await?;

    let stop = Arc::new(AtomicBool::new(false));
    let _halt = Halt(stop.clone());
    let root = live.root.clone();
    let gave: Gave = match (name, place) {
        ("ide_overview", _) => overview(&app, root).await?.into(),
        (_, Place::Base(c, kind)) => {
            let mut q = input["args"].as_object().cloned().unwrap_or_default();
            let op = t("op");
            if kind == "jdbc" && op == "query" {
                if !q.get("max").is_some_and(Value::is_u64) { q.insert("max".into(), json!(200)); }
                if !q.contains_key("sql") { return Err("Missing `sql` in args".into()); }
            }
            q.insert("op".into(), json!(op));
            let (a, id) = (app.clone(), c.id.clone());
            let v = apart(move || a.databases.ask_apart(&c, Value::Object(q), risk == Risk::Look).map_err(|e| match e.to_string().as_str() {
                "password" => "Its password is not saved. Ask the user to open that connection in the Databases panel first".into(),
                "driver" => "Its driver is not installed. Ask the user to open that connection in the Databases panel first".into(),
                _ => said(e),
            })).await;
            forget_later(&app, id);
            shown(&v?).into()
        }
        (_, Place::Cluster(c)) => {
            let input = t("input");
            apart(move || {
                let mut all = args;
                // Before what is for the program inside.
                let at = all.iter().position(|a| a == "--").unwrap_or(all.len());
                all.insert(at, "--request-timeout=60s".into());
                let run = c.command(&all).map_err(said)?;
                if input.is_empty() { api::finish(run, 120, &stop, &|_| {}) } else { aide_core::cli::output(run, Some(&input), Duration::from_secs(120), |e| aide_core::Error::Invalid(e.trim().into())).map_err(said) }
            }).await?.into()
        }
        (_, Place::Docker(c)) => apart(move || {
            let mut run = docker::command(&c, &args.iter().map(String::as_str).collect::<Vec<_>>()).map_err(said)?;
            run.current_dir(&root);
            api::finish(run, 600, &stop, &|_| {})
        }).await?.into(),
        (_, Place::Cloud(to)) => {
            let (a, text) = (app.clone(), t("command"));
            shown(&apart(move || cloud::free(&a.config, &to, &text).map_err(said)).await?).into()
        }
        ("ide_terminal", _) => terminal(&app, root, input).await?.into(),
        ("ide_browser", _) => browse(&app, &root, input).await?,
        ("ide_window", _) => shown(&app.agents.windows.ask(&root, input.clone()).await?).into(),
        _ => return Err(format!("There is no tool named {name}")),
    };
    let text = core::chat::shorten(&gave.text, ENOUGH);
    Ok(Gave { text: if more.trim().is_empty() { text } else { format!("{text}\n\nThe user says: {more}") }, ..gave })
}

/// A connection that the agents do not use for a while is closed.
fn forget_later(app: &Shared, id: String) {
    static USED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);
    let now = Instant::now();
    USED.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), now);
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(300)).await;
        let last = { let mut u = USED.lock().unwrap_or_else(|e| e.into_inner()); let last = u.get(&id) == Some(&now); if last { u.remove(&id); } last };
        if let (true, Some(app)) = (last, app.upgrade()) { let _ = tokio::task::spawn_blocking(move || app.databases.close_apart(&id)).await; }
    });
}

async fn overview(app: &Shared, root: PathBuf) -> Out<String> {
    let (app, window) = (app.clone(), app.agents.windows.is_open(&root));
    apart(move || {
        let mut ops = serde_json::Map::new();
        let bases: Vec<Value> = app.databases.list().map_err(said)?.into_iter().map(|c| {
            let kind = c["id"].as_str().and_then(|id| app.databases.find(id).ok()).map_or("", |f| f.1);
            ops.insert(kind.into(), json!(ide::operations(kind)));
            json!({ "name": c["name"], "id": c["id"], "kind": kind, "driver": c["driver"], "url": c["url"] })
        }).collect();
        // Each one in its turn may fail, and the others are still useful.
        let list = |v: aide_core::Result<Value>| match v { Ok(v) => v["contexts"].as_array().into_iter().flatten().map(|c| json!({ "context": c["context"], "read_only": c["read_only"], "current": c["current"] })).collect::<Vec<_>>().into(), Err(e) => json!(said(e)) };
        let clouds: Vec<&str> = [("azure", "az"), ("aws", "aws"), ("google", "gcloud")].into_iter().filter(|(_, p)| aide_core::tools::which(p).is_some()).map(|c| c.0).collect();
        Ok(json!({
            "databases": bases, "database_operations": ops,
            "kubernetes": list(k8s::contexts(&app.config)),
            "docker": list(docker::ask(&app.config, docker::Ask::Contexts)),
            "clouds": clouds,
            "terminals": app.terminals.list(&root),
            "window_open": window,
        }).to_string())
    }).await
}

/// Without colours nor movements of the cursor.
fn plain(b: &[u8]) -> String {
    static MARKS: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_=>()][0-9A-B]?|[\x00-\x08\x0b\x0c\x0e-\x1f]").unwrap());
    MARKS.replace_all(&String::from_utf8_lossy(b).replace("\r\n", "\n"), "").into_owned()
}

async fn terminal(app: &Shared, root: PathBuf, input: &Value) -> Out<String> {
    let t = |k: &str| input[k].as_str().unwrap_or_default().to_owned();
    if t("do") == "list" { return Ok(json!(app.terminals.list(&root)).to_string()); }
    let find = || {
        let id = input["id"].as_u64().ok_or("Missing `id`")?;
        // Only those of this project.
        if !app.terminals.list(&root).iter().any(|i| i.id == id) { return Err("There is no terminal with that id: use `list`".to_owned()); }
        app.terminals.get(id).map(|s| (id, s)).ok_or_else(|| "It has just been closed".to_owned())
    };
    // Until it is quiet for a moment, or ends.
    let settle = |s: Arc<term::Session>| async move {
        let mut news = s.subscribe();
        let end = tokio::time::Instant::now() + Duration::from_secs(8);
        while !s.exited() {
            let quiet = (tokio::time::Instant::now() + Duration::from_millis(900)).min(end);
            if !matches!(tokio::time::timeout_at(quiet, news.changed()).await, Ok(Ok(()))) { break; }
        }
        let (b, exit) = s.tail(30_000);
        let text = plain(&b);
        format!("{}{}", text.trim_end(), match exit { Some(c) => format!("\n[it has ended with code {c}]"), None => "\n[still running]".into() })
    };
    match t("do").as_str() {
        "open" => {
            let command = t("command");
            let title = [t("title"), command.chars().take(40).collect(), "Terminal".into()].into_iter().find(|x| !x.trim().is_empty()).unwrap_or_default();
            let mut q = json!({ "root": root, "title": title });
            if !command.trim().is_empty() { q["command"] = json!(command); }
            let spawn: term::Spawn = serde_json::from_value(q).map_err(said)?;
            let a = app.clone();
            let info = apart(move || Ok(a.terminals.spawn(spawn).map_err(said)?.info())).await?;
            app.agents.windows.tell(&root, &json!({ "do": "terminal", "info": info }));
            let s = app.terminals.get(info.id).ok_or("It has just been closed")?;
            Ok(format!("Terminal {}\n{}", info.id, settle(s).await))
        }
        "read" => { let (_, s) = find()?; let (b, exit) = s.tail(30_000); Ok(format!("{}{}", plain(&b).trim_end(), match exit { Some(c) => format!("\n[it has ended with code {c}]"), None => "\n[still running]".into() })) }
        "write" => { let (_, s) = find()?; s.write(t("text").as_bytes()).map_err(said)?; Ok(settle(s).await) }
        "stop" => { let (_, s) = find()?; s.kill(); Ok(settle(s).await) }
        "close" => { let (id, _) = find()?; app.terminals.close(id); app.agents.windows.tell(&root, &json!({ "do": "closed", "id": id })); Ok("Closed".into()) }
        other => Err(format!("There is no `{other}`")),
    }
}

// ---------- The browser ----------

/// The text of the page, and what can be used in it with a number.
const READ: &str = r#"(() => {
  const seen = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden'; };
  const all = [...document.querySelectorAll('a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[contenteditable=true],[onclick]')].filter(seen).slice(0, 250);
  window.__aideElements = all;
  const name = (e) => (e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.innerText || e.placeholder || e.title || e.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const list = all.map((e, i) => `[${i + 1}] ${e.tagName.toLowerCase()}${e.type && e.tagName === 'INPUT' ? ':' + e.type : ''} ${name(e)}${e.type !== 'password' && 'value' in e && e.value && e.tagName !== 'BUTTON' ? ` = ${String(e.value).slice(0, 80)}` : ''}`);
  return `${document.title}\n${location.href}\n\n${document.body?.innerText.slice(0, 20000) ?? ''}\n\nElements:\n${list.join('\n')}`;
})()"#;

async fn browse(app: &Shared, root: &FilePath, input: &Value) -> Out<Gave> {
    let t = |k: &str| input[k].as_str().unwrap_or_default();
    let does = t("do");
    if does == "open" && !t("url").starts_with("http://") && !t("url").starts_with("https://") { return Err("`url` has to begin with http:// or https://".into()); }
    // The one that the user sees: what the agent does is in front of them.
    let v = app.agents.windows.ask(root, json!({ "do": "browser", "url": if does == "open" { t("url") } else { "" } })).await?;
    let page = v["page"].as_str().filter(|p| !p.is_empty()).ok_or("No page is open in the browser of the IDE: use `open`")?;
    let mut c = browser::Page::open(app, page).await.map_err(said)?;
    let value = |r: Value| match r["exceptionDetails"] { Value::Null => Ok(r["result"]["value"].clone()), ref e => Err(e["exception"]["description"].as_str().or(e["text"].as_str()).unwrap_or("It failed").to_owned()) };
    let run = |code: String| json!({ "expression": code, "returnByValue": true, "awaitPromise": true, "userGesture": true });
    let text = match does {
        "open" | "read" => {
            if does == "open" {
                for _ in 0..40 {
                    if value(c.ask("Runtime.evaluate", run("document.readyState".into())).await.map_err(said)?).is_ok_and(|v| v == "complete") { break; }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                // Many draw themselves after loading.
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            shown(&value(c.ask("Runtime.evaluate", run(READ.into())).await.map_err(said)?)?)
        }
        "click" | "type" => {
            let which = match input["element"].as_u64() { Some(n) => format!("window.__aideElements?.[{n} - 1]"), None if !t("selector").is_empty() => format!("document.querySelector({})", json!(t("selector"))), None => return Err("Missing `element` or `selector`".into()) };
            let at = value(c.ask("Runtime.evaluate", run(format!("(() => {{ const e = {which}; if (!e?.isConnected) return null; e.scrollIntoView({{ block: 'center', inline: 'center', behavior: 'instant' }}); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }})()"))).await.map_err(said)?)?;
            let (Some(x), Some(y)) = (at[0].as_f64(), at[1].as_f64()) else { return Err("It is not in the page: `read` it again".into()) };
            for kind in ["mouseMoved", "mousePressed", "mouseReleased"] {
                c.ask("Input.dispatchMouseEvent", json!({ "type": kind, "x": x, "y": y, "button": if kind == "mouseMoved" { "none" } else { "left" }, "clickCount": 1 })).await.map_err(said)?;
            }
            if does == "type" {
                value(c.ask("Runtime.evaluate", run(format!("(() => {{ const e = {which}; e?.focus(); if (e?.select) e.select(); else if (e) getSelection().selectAllChildren(e); }})()"))).await.map_err(said)?)?;
                c.ask("Input.insertText", json!({ "text": t("text") })).await.map_err(said)?;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
            "Done. `read` shows how the page is now".into()
        }
        "press" => {
            let key = t("key");
            let (code, text) = match key { "Enter" => (13, "\r"), "Tab" => (9, ""), "Escape" => (27, ""), "Backspace" => (8, ""), "Delete" => (46, ""), "ArrowLeft" => (37, ""), "ArrowUp" => (38, ""), "ArrowRight" => (39, ""), "ArrowDown" => (40, ""), "PageUp" => (33, ""), "PageDown" => (34, ""), "Home" => (36, ""), "End" => (35, ""), " " | "Space" => (32, " "), k if k.chars().count() == 1 => (k.to_ascii_uppercase().bytes().next().unwrap_or(0) as i32, k), _ => return Err(format!("There is no key `{key}`")) };
            let key = if key == "Space" { " " } else { key };
            c.ask("Input.dispatchKeyEvent", json!({ "type": if text.is_empty() { "rawKeyDown" } else { "keyDown" }, "key": key, "code": key, "windowsVirtualKeyCode": code, "text": text })).await.map_err(said)?;
            c.ask("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": key, "code": key, "windowsVirtualKeyCode": code })).await.map_err(said)?;
            tokio::time::sleep(Duration::from_millis(400)).await;
            "Done. `read` shows how the page is now".into()
        }
        "evaluate" => shown(&value(c.ask("Runtime.evaluate", run(t("script").into())).await.map_err(said)?)?),
        "screenshot" => {
            let v = c.ask("Page.captureScreenshot", json!({ "format": "jpeg", "quality": 70 })).await.map_err(said)?;
            return Ok(Gave { text: "How the page is now".into(), image: Some(("image/jpeg".into(), v["data"].as_str().unwrap_or_default().into())) });
        }
        "console" => {
            // On turning them on, it tells what there was from before.
            let mut all = c.events(&["Runtime.enable", "Log.enable"], Duration::from_millis(700)).await.map_err(said)?;
            let from = all.len().saturating_sub(200);
            let lines: Vec<String> = all.drain(from..).filter_map(|e| {
                let p = &e["params"];
                Some(match e["method"].as_str()? {
                    "Runtime.consoleAPICalled" => format!("{}: {}", p["type"].as_str()?, p["args"].as_array()?.iter().map(|a| a["value"].as_str().map(Into::into).or_else(|| a.get("value").map(Value::to_string)).or_else(|| a["description"].as_str().map(Into::into)).unwrap_or_default()).collect::<Vec<String>>().join(" ")),
                    "Runtime.exceptionThrown" => { let d = &p["exceptionDetails"]; format!("exception: {}", d["exception"]["description"].as_str().or(d["text"].as_str())?) }
                    "Log.entryAdded" => format!("{}: {} {}", p["entry"]["level"].as_str()?, p["entry"]["text"].as_str()?, p["entry"]["url"].as_str().unwrap_or_default()),
                    _ => return None,
                })
            }).collect();
            if lines.is_empty() { "Nothing in the console".into() } else { lines.join("\n") }
        }
        other => return Err(format!("There is no `{other}`")),
    };
    Ok(text.into())
}

// ---------- The windows of the IDE ----------

struct Window { n: u64, root: PathBuf, to: mpsc::UnboundedSender<Value>, used: Instant }
#[derive(Default)]
pub struct Windows { all: Mutex<Vec<Window>>, waits: Mutex<HashMap<u64, oneshot::Sender<Out<Value>>>>, next: AtomicU64 }

impl Windows {
    fn is_open(&self, root: &FilePath) -> bool {
        self.all.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|w| w.root == root)
    }
    /// To all those with this project.
    fn tell(&self, root: &FilePath, what: &Value) {
        for w in self.all.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|w| w.root == root) { let _ = w.to.send(json!({ "what": what })); }
    }
    /// To the one that the user used last.
    async fn ask(&self, root: &FilePath, what: Value) -> Out<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        {
            let all = self.all.lock().unwrap_or_else(|e| e.into_inner());
            let w = all.iter().filter(|w| w.root == root).max_by_key(|w| w.used).ok_or("The user has no window of the IDE open with this project, and this needs one")?;
            self.waits.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
            let _ = w.to.send(json!({ "id": id, "what": what }));
        }
        let r = tokio::time::timeout(Duration::from_secs(40), rx).await;
        self.waits.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        match r { Ok(Ok(v)) => v, _ => Err("The window of the IDE has not answered".into()) }
    }
}

#[derive(Deserialize)]
pub struct Where { root: PathBuf }
#[derive(Deserialize)]
struct Told { #[serde(default)] id: u64, #[serde(default)] gave: Value, error: Option<String>, #[serde(default)] used: bool }

pub async fn window(State(app): State<Shared>, Query(q): Query<Where>, ws: WebSocketUpgrade) -> Response {
    sockets::large(ws).on_upgrade(move |mut socket| async move {
        let windows = &app.agents.windows;
        let n = windows.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (to, mut from) = mpsc::unbounded_channel();
        windows.all.lock().unwrap_or_else(|e| e.into_inner()).push(Window { n, root: q.root, to, used: Instant::now() });
        loop {
            tokio::select! {
                v = from.recv() => if let Some(v) = v { if socket.send(super::text(v)).await.is_err() { break; } },
                m = socket.recv() => match m {
                    Some(Ok(axum::extract::ws::Message::Text(t))) => if let Ok(t) = serde_json::from_str::<Told>(&t) {
                        if t.used { if let Some(w) = windows.all.lock().unwrap_or_else(|e| e.into_inner()).iter_mut().find(|w| w.n == n) { w.used = Instant::now(); } }
                        if let Some(w) = windows.waits.lock().unwrap_or_else(|e| e.into_inner()).remove(&t.id) { let _ = w.send(match t.error { Some(e) => Err(e), None => Ok(t.gave) }); }
                    },
                    Some(Ok(_)) => {}
                    _ => break,
                },
            }
        }
        windows.all.lock().unwrap_or_else(|e| e.into_inner()).retain(|w| w.n != n);
    })
}

// ---------- The Model Context Protocol ----------

const ABOUT: &str = "These tools use what the user has set up in AI IDE, where you are running: databases, Kafka, Kubernetes, Docker, clouds, terminals, the browser and the window. Start with ide_overview. Prefer them to looking for passwords or writing your own connections. The IDE asks the user when something needs permission.";

/// How another program is told where this is.
pub const WHERE: &str = "AI_IDE_TOOLS";

/// What an agent has to run to reach the IDE: a program with its arguments, and the way in, which
/// goes in the variable [`WHERE`].
#[derive(Clone)]
pub struct Way { pub program: String, pub args: [&'static str; 1], pub url: String }
impl Way {
    pub fn new(hub: &Hub, key: &str) -> Option<Self> {
        let app = hub.app.get()?.upgrade()?;
        Some(Self { program: crate::api::own_program().ok()?.to_string_lossy().into_owned(), args: ["agent-tools"], url: format!("{}/mcp/{key}", app.base()) })
    }
}

/// The file where Claude Code reads it.
pub fn note(app: &Shared, id: &str) -> String {
    format!("agent-tools-{}-{id}.json", app.addr.port())
}

/// One message of an agent. The key says which conversation it is, and nobody else has it.
pub async fn serve(State(app): State<Shared>, Path(key): Path<String>, Json(m): Json<Value>) -> Response {
    let Some(live) = app.agents.all().into_iter().find(|l| !l.key.is_empty() && l.key == key) else { return StatusCode::NOT_FOUND.into_response() };
    let p = &m["params"];
    let result = match m["method"].as_str().unwrap_or_default() {
        "initialize" => json!({ "protocolVersion": p["protocolVersion"].as_str().unwrap_or("2025-06-18"), "capabilities": { "tools": {} }, "serverInfo": { "name": "ai-ide", "title": "AI IDE", "version": env!("CARGO_PKG_VERSION") }, "instructions": ABOUT }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": ide::abilities().into_iter().map(|a| json!({ "name": a.name, "description": a.about, "inputSchema": a.input })).collect::<Vec<_>>() }),
        "tools/call" => {
            let input = if p["arguments"].is_null() { json!({}) } else { p["arguments"].clone() };
            match call(&app.agents, &live, "", p["name"].as_str().unwrap_or_default(), &input).await {
                Ok(g) => {
                    let mut content = vec![json!({ "type": "text", "text": g.text })];
                    if let Some((kind, data)) = g.image { content.push(json!({ "type": "image", "mimeType": kind, "data": data })); }
                    json!({ "content": content })
                }
                Err(e) => json!({ "content": [{ "type": "text", "text": if e.is_empty() { "The user does not want this. Do not look for another way to do it: ask what they prefer.".into() } else { e } }], "isError": true }),
            }
        }
        _ if m["id"].is_null() => return StatusCode::ACCEPTED.into_response(),
        other => return Json(json!({ "jsonrpc": "2.0", "id": m["id"], "error": { "code": -32601, "message": format!("Method not found: {other}") } })).into_response(),
    };
    Json(json!({ "jsonrpc": "2.0", "id": m["id"], "result": result })).into_response()
}

/// The program in between: what comes by its input goes to the IDE, and the answers to its output.
pub async fn bridge() -> anyhow::Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let url = std::env::var(WHERE).map_err(|_| anyhow::anyhow!("It is started by the IDE"))?;
    let http = reqwest::Client::builder().no_proxy().build()?;
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        let mut out = tokio::io::stdout();
        while let Some(v) = rx.recv().await {
            if out.write_all(format!("{v}\n").as_bytes()).await.is_err() || out.flush().await.is_err() { break; }
        }
    });
    let doing: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>> = Default::default();
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    // Some agents leave it running after their conversation has ended.
    let (h, u) = (http.clone(), url.clone());
    let gone = async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            match h.post(&u).json(&json!({ "jsonrpc": "2.0", "id": 0, "method": "ping" })).send().await {
                Ok(r) if r.status() == StatusCode::NOT_FOUND => return,
                Err(e) if e.is_connect() => return,
                _ => {}
            }
        }
    };
    tokio::pin!(gone);
    while let Some(l) = tokio::select! { l = lines.next_line() => l?, () = &mut gone => None } {
        let Ok(m) = serde_json::from_str::<Value>(&l) else { continue };
        if m["method"] == "notifications/cancelled" {
            // On closing the request, the IDE stops too.
            if let Some(a) = doing.lock().unwrap_or_else(|e| e.into_inner()).remove(&m["params"]["requestId"].to_string()) { a.abort(); }
            continue;
        }
        if m["id"].is_null() || m["method"].is_null() { continue; }
        let (http, url, tx, doing2, id) = (http.clone(), url.clone(), tx.clone(), doing.clone(), m["id"].to_string());
        // Registered before it can end.
        let mut now = doing.lock().unwrap_or_else(|e| e.into_inner());
        let task = tokio::spawn(async move {
            let token = m["params"]["_meta"]["progressToken"].clone();
            let sent = http.post(&url).json(&m).send();
            tokio::pin!(sent);
            let mut n = 0;
            let r = loop {
                tokio::select! {
                    r = &mut sent => break r,
                    // The user may take long to answer, and some agents get tired of waiting.
                    () = tokio::time::sleep(Duration::from_secs(10)), if !token.is_null() => { n += 1; let _ = tx.send(json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progressToken": token, "progress": n } })); }
                }
            };
            let answer = match r { Ok(r) if r.status().is_success() => r.json::<Value>().await.map_err(|e| e.to_string()), Ok(_) => Err("This conversation of the IDE has ended".into()), Err(e) => Err(format!("The IDE does not answer: {}", e.without_url())) };
            let _ = tx.send(answer.unwrap_or_else(|e| json!({ "jsonrpc": "2.0", "id": m["id"], "error": { "code": -32000, "message": e } })));
            doing2.lock().unwrap_or_else(|e| e.into_inner()).remove(&m["id"].to_string());
        });
        now.insert(id, task.abort_handle());
    }
    drop(tx);
    // Nobody reads any more: what was being done ends with this. Returning would wait for the input.
    writer.abort();
    std::process::exit(0)
}
