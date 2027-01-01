//! Conversations with agents. They live here, so that they go on when the page is closed or loaded
//! again, and each one is told to whoever is looking at it.

mod acp;
mod api;
mod claude;
pub mod ide;
mod once;

use crate::{api::{blocking, Reply}, App, Shared};
use aide_core::{agents::{self as core, chat::Chat, claude::Kept}, config::Config, Error, Result};
use axum::{extract::{ws::{Message, WebSocket}, Query, State, WebSocketUpgrade}, response::Response, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashMap, HashSet}, io::{BufRead, BufReader, Write}, path::PathBuf, process::Command, sync::{Arc, Mutex, MutexGuard, OnceLock, Weak}, time::{Duration, Instant}};
use tokio::sync::{broadcast, mpsc, oneshot, watch};

/// How long something that nobody uses is kept working.
const IDLE: Duration = Duration::from_secs(600);

pub type Images = Vec<(String, String)>;

/// What the user wants from a conversation.
#[derive(Debug, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub enum Order {
    Prompt { text: String, #[serde(default)] images: Images },
    Answer { ask: String, option: String, #[serde(default)] say: String, #[serde(default)] answers: Value },
    Set { choice: String, value: String },
    Stop,
    Unqueue { at: usize },
    /// Ask again how much is spent.
    Refresh,
    #[serde(skip)]
    Rename(String),
    #[serde(skip)]
    Close(oneshot::Sender<()>),
}

/// How it has to begin.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Start {
    /// One from before, to go on with it.
    pub session: Option<String>,
    /// Go on with a copy, and leave that one as it is.
    pub fork: bool,
    /// The name it has in the list: not all the agents tell it again.
    pub title: String,
    /// What was chosen the last time: `model`, `effort`, `mode`.
    pub choices: BTreeMap<String, String>,
}
impl Start {
    fn choice(&self, kind: &str) -> &str {
        self.choices.get(kind).map_or("", String::as_str)
    }
}

pub struct Live {
    pub id: String,
    pub agent: String,
    pub root: PathBuf,
    chat: Mutex<Chat>,
    news: broadcast::Sender<Arc<str>>,
    orders: mpsc::UnboundedSender<Order>,
    tick: Arc<watch::Sender<u64>>,
    touched: Mutex<Instant>,
    /// What lets its agent use the IDE, and nobody else; empty for who does not need it.
    key: String,
    way: Option<ide::Way>,
    /// Where that is written for Claude Code.
    note: Option<PathBuf>,
    /// What the IDE has asked and the user has not answered.
    waits: Mutex<HashMap<String, oneshot::Sender<(String, String)>>>,
    /// What does not need to be asked again in this conversation.
    allowed: Mutex<HashSet<String>>,
}
impl Drop for Live {
    fn drop(&mut self) { if let Some(f) = &self.note { let _ = std::fs::remove_file(f); } }
}

impl Live {
    fn lock(&self) -> MutexGuard<'_, Chat> {
        self.chat.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Changes the conversation and tells it.
    pub fn with<T>(&self, f: impl FnOnce(&mut Chat) -> T) -> T {
        let mut chat = self.lock();
        let key = |c: &Chat| (c.meta.state.clone(), c.meta.title.clone(), c.meta.session.clone());
        let before = key(&chat);
        let out = f(&mut chat);
        if ["working", "waiting"].contains(&chat.meta.state.as_str()) {
            chat.meta.state = if chat.meta.asks.is_empty() { "working" } else { "waiting" }.into();
        }
        let news = chat.news();
        self.tell(news);
        if before != key(&chat) {
            *self.touched.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
            self.tick.send_modify(|n| *n += 1);
        }
        out
    }
    /// The same while it writes, when only that changes.
    pub fn say<T>(&self, f: impl FnOnce(&mut Chat) -> T) -> T {
        let mut chat = self.lock();
        let out = f(&mut chat);
        let news = chat.said();
        self.tell(news);
        out
    }
    fn tell(&self, news: Vec<Value>) {
        if !news.is_empty() && self.news.receiver_count() > 0 {
            let _ = self.news.send(json!({ "news": news }).to_string().into());
        }
    }
    fn is_busy(&self) -> bool {
        ["working", "waiting", "starting"].contains(&self.lock().meta.state.as_str())
    }
    pub fn state(&self, state: &str) {
        self.with(|c| c.meta.state = state.into());
    }
    /// Something went wrong, and the user has to know.
    pub fn wrong(&self, why: &str) {
        let sign_in = needs_sign_in(why);
        self.with(|c| {
            c.meta.sign_in |= sign_in;
            c.say("error", why);
        });
    }

    fn summary(&self) -> Value {
        let c = self.lock();
        json!({ "id": self.id, "agent": self.agent, "root": self.root, "session": c.meta.session, "title": c.meta.title, "state": c.meta.state, "empty": c.items.is_empty() })
    }
}

fn needs_sign_in(why: &str) -> bool {
    let w = why.to_lowercase();
    ["/login", "auth_required", "authentication required", "not logged in", "not authenticated", "unauthorized", "invalid api key", "invalid x-api-key", "please log in", "please sign in"].iter().any(|t| w.contains(t))
}

pub struct Hub {
    config: Arc<Config>,
    lives: Mutex<HashMap<String, Arc<Live>>>,
    links: tokio::sync::Mutex<HashMap<String, Arc<acp::Link>>>,
    models: Arc<api::Models>,
    tick: Arc<watch::Sender<u64>>,
    /// All the rest of the IDE, which has this one inside.
    app: OnceLock<Weak<App>>,
    windows: ide::Windows,
}

impl Hub {
    pub fn belongs_to(&self, app: &Shared) {
        let _ = self.app.set(Arc::downgrade(app));
        // Left by one that did not have time to take them away. Only one can be in this port.
        let old = ide::note(app, "");
        for f in std::fs::read_dir(self.config.dir()).into_iter().flatten().flatten() {
            if f.file_name().to_str().is_some_and(|n| n.starts_with(old.trim_end_matches(".json"))) { let _ = std::fs::remove_file(f.path()); }
        }
    }

    pub fn new(config: Config) -> Arc<Self> {
        let hub = Arc::new(Self { config: Arc::new(config), lives: Default::default(), links: Default::default(), models: Default::default(), tick: Arc::new(watch::channel(0).0), app: OnceLock::new(), windows: Default::default() });
        let weak = Arc::downgrade(&hub);
        tokio::spawn(async move {
            while let Some(hub) = { tokio::time::sleep(Duration::from_secs(30)).await; weak.upgrade() } { hub.tidy().await; }
        });
        hub
    }

    /// Ends what nobody is using: it can be opened again where it was.
    async fn tidy(&self) {
        let old: Vec<Arc<Live>> = self.all().into_iter().filter(|l| l.news.receiver_count() == 0 && l.touched.lock().is_ok_and(|t| t.elapsed() > IDLE) && !l.is_busy()).collect();
        for l in old { self.close(&l).await; }
        self.links.lock().await.retain(|_, l| !l.is_idle(IDLE));
    }

    /// The conversations in which something is being done, or that wait for an answer to go on.
    pub fn running(&self) -> Vec<String> {
        self.all().iter().filter(|l| l.is_busy()).map(|l| l.lock().meta.title.clone()).collect()
    }

    fn all(&self) -> Vec<Arc<Live>> {
        self.lives.lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect()
    }
    fn get(&self, id: &str) -> Result<Arc<Live>> {
        self.lives.lock().unwrap_or_else(|e| e.into_inner()).get(id).cloned().ok_or_else(|| Error::NotFound(id.into()))
    }

    /// One that nobody sees and nobody gives orders to.
    fn alone(&self, agent: &str, root: PathBuf) -> Arc<Live> {
        let chat = Chat::new(root.clone(), agent);
        Arc::new(Live { id: String::new(), agent: agent.into(), root, chat: Mutex::new(chat), news: broadcast::channel(1).0, orders: mpsc::unbounded_channel().0, tick: self.tick.clone(), touched: Mutex::new(Instant::now()), key: String::new(), way: None, note: None, waits: Mutex::default(), allowed: Mutex::default() })
    }

    fn open(self: &Arc<Self>, agent: String, root: PathBuf, start: Start) -> Arc<Live> {
        let mut lives = self.lives.lock().unwrap_or_else(|e| e.into_inner());
        if let (Some(s), false) = (&start.session, start.fork) {
            if let Some(l) = lives.values().find(|l| l.agent == agent && l.root == root && l.lock().meta.session == *s) { return l.clone(); }
        }
        let (orders, rx) = mpsc::unbounded_channel();
        let mut chat = Chat::new(root.clone(), &agent);
        if !["claude", "api"].contains(&agent.as_str()) { chat.meta.title = start.title.clone(); }
        if !start.fork { chat.meta.session = start.session.clone().unwrap_or_default(); }
        let id = core::new_id();
        let key = aide_core::config::secret().unwrap_or_default();
        let way = if key.is_empty() { None } else { ide::Way::new(self, &key) };
        // In a file that only the user can read: what is in the command line can be seen by everybody.
        let note = way.as_ref().filter(|_| agent == "claude").and_then(|w| {
            let name = ide::note(&self.app.get()?.upgrade()?, &id);
            let text = json!({ "mcpServers": { "ai-ide": { "type": "stdio", "command": w.program, "args": w.args, "env": { ide::WHERE: w.url } } } }).to_string();
            self.config.write_private(&name, &text).ok().map(|()| self.config.dir().join(name))
        });
        let live = Arc::new(Live { id, agent: agent.clone(), root, chat: Mutex::new(chat), news: broadcast::channel(4096).0, orders, tick: self.tick.clone(), touched: Mutex::new(Instant::now()), key, way, note, waits: Mutex::default(), allowed: Mutex::default() });
        lives.insert(live.id.clone(), live.clone());
        self.tick.send_modify(|n| *n += 1);
        let (hub, l) = (self.clone(), live.clone());
        tokio::spawn(async move {
            match agent.as_str() {
                "claude" => claude::run(l, start, rx).await,
                "api" => api::run(l, hub.clone(), start, rx).await,
                _ => acp::run(l, &hub, start, rx).await,
            }
        });
        live
    }

    async fn close(&self, live: &Arc<Live>) {
        live.unanswered();
        let (tx, rx) = oneshot::channel();
        if live.orders.send(Order::Close(tx)).is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(8), rx).await;
        }
        // Somebody may still be looking at it, and its key is of no use any more.
        if let Some(f) = &live.note { let _ = std::fs::remove_file(f); }
        self.lives.lock().unwrap_or_else(|e| e.into_inner()).remove(&live.id);
        self.tick.send_modify(|n| *n += 1);
    }

    /// Ends the conversation if it is open, to do something with what is kept of it.
    async fn leave(&self, agent: &str, root: &PathBuf, session: &str) {
        for l in self.all().into_iter().filter(|l| l.agent == agent && l.root == *root && l.lock().meta.session == session) { self.close(&l).await; }
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Ask {
    /// The agents, the providers and the files of instructions.
    List { root: PathBuf },
    Sessions { agent: String, root: PathBuf },
    Open { agent: String, root: PathBuf, #[serde(default)] start: Start },
    Do { id: String, order: Order },
    Close { id: String },
    Delete { agent: String, root: PathBuf, session: String },
    Rename { agent: String, root: PathBuf, session: String, title: String },
    /// How a file was and how it is.
    Compare { id: String, path: String },
    /// Keep the changes of the agent, or undo them; without paths, all.
    Settle { id: String, #[serde(default)] paths: Vec<String>, keep: bool },
    SaveProvider { provider: core::api::Provider },
    SaveCustom { custom: core::Custom },
    Forget { id: String },
    Models { provider: core::api::Provider },
    /// The message for a commit of these files, or how the one that has been begun goes on.
    Message { agent: String, root: PathBuf, #[serde(default)] model: String, paths: Vec<String>, #[serde(default)] amend: bool, #[serde(default)] begun: String, #[serde(default)] hint: String, #[serde(default)] language: String },
    /// How the project is started, or the rest of one configuration.
    Setup { agent: String, root: PathBuf, #[serde(default)] model: String, #[serde(default)] begun: Option<Box<aide_core::run::RunConfig>>, #[serde(default)] hint: String, #[serde(default)] language: String },
}

pub async fn ask(State(app): State<Shared>, Json(q): Json<Ask>) -> Reply {
    let hub = app.agents.clone();
    let config = hub.config.clone();
    match q {
        Ask::List { root } => blocking(move || {
            let saved = core::saved(&config);
            let providers: Vec<Value> = saved.providers.iter().map(hidden).collect();
            Ok(json!({ "agents": core::list(&config), "providers": providers, "custom": saved.custom, "instructions": core::instructions(&root) }))
        }).await,
        Ask::Sessions { agent, root } => {
            let all: Vec<Kept> = match agent.as_str() {
                "claude" | "api" => return blocking(move || Ok(if agent == "api" { core::api::sessions(&root) } else { core::claude::sessions(&root) })).await,
                _ => acp::sessions(&hub, &agent, &root).await.map_err(Error::Invalid)?,
            };
            Ok(Json(json!(all)))
        }
        Ask::Open { agent, root, start } => Ok(Json(json!(hub.open(agent, root, start).id))),
        Ask::Do { id, order } => {
            let live = hub.get(&id)?;
            match &order {
                Order::Answer { ask, option, say, .. } if live.answered(ask, option, say) => {
                    if !say.trim().is_empty() { live.with(|c| c.say("user", say.clone())); }
                    return Ok(Json(Value::Null));
                }
                Order::Stop => live.unanswered(),
                _ => {}
            }
            if live.orders.send(order).is_err() { return Err(Error::Conflict("Esta conversación ha terminado".into()).into()); }
            Ok(Json(Value::Null))
        }
        Ask::Close { id } => {
            let live = hub.get(&id)?;
            hub.close(&live).await;
            Ok(Json(Value::Null))
        }
        Ask::Delete { agent, root, session } => {
            hub.leave(&agent, &root, &session).await;
            match agent.as_str() {
                "claude" => blocking(move || core::claude::delete(&root, &session)).await,
                "api" => blocking(move || core::api::delete(&root, &session)).await,
                _ => {
                    let (a, s) = (agent.clone(), session.clone());
                    let done = tokio::task::spawn_blocking(move || core::clean(&a, &s)).await.map_err(|e| Error::Invalid(e.to_string()))??;
                    if !done { acp::delete(&hub, &agent, &session).await.map_err(Error::Invalid)?; }
                    Ok(Json(Value::Null))
                }
            }
        }
        Ask::Rename { agent, root, session, title } => {
            let open = hub.all().into_iter().find(|l| l.agent == agent && l.root == root && l.lock().meta.session == session);
            if let Some(l) = open.filter(|l| l.orders.send(Order::Rename(title.clone())).is_ok()) {
                l.with(|c| c.meta.title = title);
                return Ok(Json(Value::Null));
            }
            blocking(move || if agent == "api" { core::api::rename(&root, &session, &title) } else { core::claude::rename(&root, &session, &title) }).await
        }
        Ask::Compare { id, path } => {
            let live = hub.get(&id)?;
            blocking(move || live.lock().both(&path)).await
        }
        Ask::Settle { id, paths, keep } => {
            let live = hub.get(&id)?;
            blocking(move || live.with(|c| c.settle(&paths, keep))).await
        }
        Ask::SaveProvider { provider } => blocking(move || {
            let _one = SAVING.lock();
            let mut s = core::saved(&config);
            match s.providers.iter_mut().find(|p| p.id == provider.id) {
                // The key is never told, so it does not come back.
                Some(p) => *p = core::api::Provider { key: if provider.key == SAME { p.key.clone() } else { provider.key.clone() }, ..provider },
                None => s.providers.push(core::api::Provider { id: core::new_id(), ..provider }),
            }
            hub.models.forget();
            core::save(&config, &s)
        }).await,
        Ask::SaveCustom { custom } => blocking(move || {
            let _one = SAVING.lock();
            let mut s = core::saved(&config);
            match s.custom.iter_mut().find(|c| c.id == custom.id) { Some(c) => *c = custom, None => s.custom.push(core::Custom { id: core::new_id(), ..custom }) }
            core::save(&config, &s)
        }).await,
        Ask::Forget { id } => blocking(move || {
            let _one = SAVING.lock();
            let mut s = core::saved(&config);
            s.providers.retain(|p| p.id != id);
            s.custom.retain(|c| c.id != id);
            hub.models.forget();
            core::save(&config, &s)
        }).await,
        Ask::Message { agent, root, model, paths, amend, begun, hint, language } => {
            let r = root.clone();
            let (diff, log) = tokio::task::spawn_blocking(move || aide_core::git::describe(&r, &paths, amend)).await.map_err(|e| Error::Invalid(e.to_string()))??;
            let text = once::message(&diff, &log, &begun, &hint, &language);
            let said = once::ask(&hub, &agent, root, &model, once::COMMIT, text).await.map_err(Error::Invalid)?;
            Ok(Json(json!(once::clean(&said, &begun))))
        }
        Ask::Setup { agent, root, model, begun, hint, language } => {
            let r = root.clone();
            let project = tokio::task::spawn_blocking(move || aide_core::setup::describe(&r)).await.map_err(|e| Error::Invalid(e.to_string()))?;
            // The values of its variables may be passwords.
            let begun = begun.map(|c| json!({ "name": c.name, "type": c.type_, "cwd": c.cwd, "values": c.values, "env": c.env.keys().collect::<Vec<_>>(), "before": c.before }).to_string());
            let text = once::setup(&project, &aide_core::setup::types(), begun.as_deref(), &hint, &language);
            let said = once::ask(&hub, &agent, root.clone(), &model, once::SETUP, text).await.map_err(Error::Invalid)?;
            blocking(move || aide_core::setup::read(&root, &said)).await
        }
        Ask::Models { mut provider } => {
            if provider.key == SAME { provider.key = core::saved(&config).providers.into_iter().find(|p| p.id == provider.id).map(|p| p.key).unwrap_or_default(); }
            Ok(Json(json!(api::models(&provider).await.map_err(Error::Invalid)?)))
        }
    }
}

/// What is saved is read, changed and written: one at a time.
static SAVING: Mutex<()> = Mutex::new(());

const SAME: &str = "\u{2022}\u{2022}\u{2022}\u{2022}";
fn hidden(p: &core::api::Provider) -> Value {
    json!(core::api::Provider { key: if p.key.is_empty() || p.key.starts_with('$') { p.key.clone() } else { SAME.into() }, ..p.clone() })
}

// ---------- What is told ----------

#[derive(Deserialize)]
pub struct Which { id: String }

fn text(v: impl Serialize) -> Message {
    Message::Text(json!(v).to_string().into())
}

/// One conversation: whole, and then what changes.
pub async fn follow(State(app): State<Shared>, Query(q): Query<Which>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |mut socket| async move {
        let Ok(live) = app.agents.get(&q.id) else { let _ = socket.send(text(json!({ "gone": true }))).await; return };
        let _ = follow_loop(&mut socket, &live).await;
        *live.touched.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    })
}
async fn follow_loop(socket: &mut WebSocket, live: &Live) -> std::result::Result<(), axum::Error> {
    loop {
        // At the same moment: nothing is told twice, nor lost.
        let (all, mut news) = { let mut c = live.lock(); (c.whole(), live.news.subscribe()) };
        socket.send(text(json!({ "all": all }))).await?;
        loop {
            tokio::select! {
                n = news.recv() => match n {
                    Ok(t) => socket.send(Message::Text(t.to_string().into())).await?,
                    // Too slow: it starts again.
                    Err(broadcast::error::RecvError::Lagged(_)) => break,
                    Err(_) => return Ok(()),
                },
                m = socket.recv() => if !matches!(m, Some(Ok(_))) { return Ok(()) },
            }
        }
    }
}

/// All those that are open, to know which one waits for the user.
pub async fn lives(State(app): State<Shared>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |mut socket| async move {
        let hub = app.agents.clone();
        let mut tick = hub.tick.subscribe();
        loop {
            tick.borrow_and_update();
            let all: Vec<Value> = hub.all().iter().map(|l| l.summary()).collect();
            if socket.send(text(all)).await.is_err() { return; }
            tokio::select! {
                c = tick.changed() => { if c.is_err() { return; } tokio::time::sleep(Duration::from_millis(50)).await; }
                m = socket.recv() => if !matches!(m, Some(Ok(_))) { return },
            }
        }
    })
}

// ---------- Programs that are spoken to line by line ----------

/// What a program says.
pub enum Said { Line(Value), Ended(String) }

/// Writes in its own thread: the program may take its time to read.
#[derive(Clone)]
pub struct Mouth(std::sync::mpsc::Sender<Option<String>>);
impl Mouth {
    pub fn say(&self, v: &Value) { let _ = self.0.send(Some(format!("{v}\n"))); }
    fn close(&self) { let _ = self.0.send(None); }
}

/// A program that is told to end by having nothing more to read, and has a moment to keep what it was doing.
pub struct Talking { run: Option<aide_core::cli::Running>, pub mouth: Mouth }
impl Talking {
    fn end(run: Option<aide_core::cli::Running>) {
        let Some(mut run) = run else { return };
        for _ in 0..60 {
            if !matches!(run.0.try_wait(), Ok(None)) { break; }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    pub async fn finish(mut self) {
        self.mouth.close();
        let run = self.run.take();
        let _ = tokio::task::spawn_blocking(move || Self::end(run)).await;
    }
}
impl Drop for Talking {
    fn drop(&mut self) {
        self.mouth.close();
        let run = self.run.take();
        if run.is_some() { std::thread::spawn(move || Self::end(run)); }
    }
}

/// Starts it, and calls for each line that it writes, always from the same thread.
pub fn talk(c: Command, mut heard: impl FnMut(Said) + Send + 'static) -> Result<Talking> {
    let mut run = aide_core::cli::start_talking(c)?;
    let (mut to, from, err) = (run.0.stdin.take().expect("piped"), run.0.stdout.take().expect("piped"), run.0.stderr.take().expect("piped"));
    let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
    std::thread::spawn(move || for l in rx.into_iter().map_while(|l| l) { if to.write_all(l.as_bytes()).and_then(|()| to.flush()).is_err() { break; } });
    let errors = std::thread::spawn(move || {
        let mut all = Vec::new();
        for l in BufReader::new(err).lines().map_while(std::result::Result::ok) { all.push(l); if all.len() > 60 { all.remove(0); } }
        all.join("\n")
    });
    std::thread::spawn(move || {
        let mut plain = String::new();
        for l in BufReader::new(from).split(b'\n').map_while(std::result::Result::ok) {
            match serde_json::from_slice::<Value>(&l) {
                Ok(v) if v.is_object() => heard(Said::Line(v)),
                // Something for a person: it may be why it ends.
                _ => if plain.len() < 4000 { plain += &String::from_utf8_lossy(&l); plain.push('\n'); },
            }
        }
        let why = errors.join().unwrap_or_default();
        heard(Said::Ended(if why.trim().is_empty() { plain } else { why }.trim().into()));
    });
    Ok(Talking { run: Some(run), mouth: Mouth(tx) })
}
