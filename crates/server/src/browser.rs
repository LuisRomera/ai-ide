//! Access to the browser inside the IDE. Chrome only listens on this machine, without a password,
//! so everything goes through here: its protocol, and its developer tools.

use crate::{api::{blocking, own_program, Reply}, sockets::{large, MAX_MESSAGE}, App, Shared};
use aide_core::{browser::{self, Browser}, Error};
use axum::{
    body::Body,
    extract::{ws::{Message, WebSocket}, Path, Request, State, WebSocketUpgrade},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::PathBuf, sync::{atomic::{AtomicUsize, Ordering}, Arc}, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpStream, sync::Mutex};
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message as Remote};

/// How long an unused Chrome stays, so that reloading the IDE finds it running.
const IDLE: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct Slot {
    running: Mutex<Option<Arc<Browser>>>,
    /// Windows of the IDE that are using it.
    users: AtomicUsize,
}

impl Slot {
    async fn get(&self) -> Option<Arc<Browser>> {
        self.running.lock().await.clone()
    }
}

/// What the interface needs before opening a page.
pub async fn state(State(app): State<Shared>) -> Reply {
    let port = app.addr.port();
    blocking(move || Ok(json!({ "installed": browser::find().is_some(), "servers": browser::servers(port) }))).await
}

#[derive(Deserialize)]
pub struct Screen {
    fine: bool,
}

/// Starts it unless it is already running.
pub async fn start(State(app): State<Shared>, Json(screen): Json<Screen>) -> Reply {
    let mut slot = app.browser.running.lock().await;
    // One that nobody uses can be replaced by another right for this screen.
    let free = app.browser.users.load(Ordering::Relaxed) == 0;
    let current = slot.as_ref().filter(|b| b.alive() && (b.fine == screen.fine || !free)).cloned();
    let answer = match &current {
        Some(b) => version(b).await.ok(), // it may have just died
        None => None,
    };
    let (browser, version) = match (current, answer) {
        (Some(b), Some(v)) => (b, v),
        _ => {
            if let Some(old) = slot.take() {
                let _ = tokio::task::spawn_blocking(move || old.stop()).await;
            }
            let ide = own_program()?;
            let started = tokio::task::spawn_blocking(move || Browser::start(&ide, screen.fine)).await;
            let started = Arc::new(started.map_err(|e| Error::Invalid(format!("Error interno: {e}")))??);
            *slot = Some(started.clone());
            watch(app.clone(), started.clone());
            let v = version(&started).await.map_err(|_| Error::Invalid("El navegador no responde".into()))?;
            (started, v)
        }
    };
    Ok(Json(json!({
        "port": browser.port,
        "socket": browser.path.trim_start_matches("/devtools/"),
        "exposed": browser.exposed,
        // Part of the address of the developer tools, so that they can be cached for good.
        "version": version,
    })))
}

/// Such as `159.0.8154.112`.
async fn version(browser: &Browser) -> anyhow::Result<String> {
    let v: Value = serde_json::from_slice(&fetch(browser.port, "/json/version").await?.2)?;
    Ok(v["Browser"].as_str().and_then(|n| n.rsplit('/').next()).unwrap_or("0").to_owned())
}

/// Ends Chrome when nobody has used it for a while.
fn watch(app: Arc<App>, browser: Arc<Browser>) {
    tokio::spawn(async move {
        let mut idle = Duration::ZERO;
        let step = Duration::from_secs(5);
        while idle < IDLE {
            tokio::time::sleep(step).await;
            idle = if app.browser.users.load(Ordering::Relaxed) > 0 { Duration::ZERO } else { idle + step };
            if !browser.alive() {
                break;
            }
        }
        let mut slot = app.browser.running.lock().await;
        if slot.as_ref().is_some_and(|b| Arc::ptr_eq(b, &browser)) {
            *slot = None;
        }
        drop(slot);
        // Ending waits for it to save its data.
        let _ = tokio::task::spawn_blocking(move || drop(browser)).await;
    });
}

#[derive(Deserialize)]
pub struct Site {
    root: PathBuf,
    paths: Vec<String>,
}

pub async fn web_root(Json(s): Json<Site>) -> Reply {
    blocking(move || {
        if !s.root.is_absolute() {
            return Err(Error::Invalid("La raíz del proyecto debe ser una ruta absoluta".into()));
        }
        Ok(browser::web_root(&s.root, &s.paths))
    })
    .await
}

/// One page, for who gives it orders from here.
pub struct Page { socket: tokio_tungstenite::WebSocketStream<TcpStream>, n: u64, _user: User }
impl Page {
    pub async fn open(app: &Shared, id: &str) -> anyhow::Result<Self> {
        anyhow::ensure!(id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'), "Página desconocida");
        let browser = app.browser.get().await.ok_or_else(|| anyhow::anyhow!("El navegador no está abierto"))?;
        app.browser.users.fetch_add(1, Ordering::Relaxed);
        let user = User(app.clone());
        let tcp = TcpStream::connect(("127.0.0.1", browser.port)).await?;
        tcp.set_nodelay(true)?;
        let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
        let (socket, _) = tokio_tungstenite::client_async_with_config(format!("ws://127.0.0.1:{}/devtools/page/{id}", browser.port), tcp, Some(config)).await?;
        Ok(Self { socket, n: 0, _user: user })
    }
    async fn send(&mut self, method: &str, params: Value) -> anyhow::Result<u64> {
        self.n += 1;
        self.socket.send(Remote::Text(json!({ "id": self.n, "method": method, "params": params }).to_string().into())).await?;
        Ok(self.n)
    }
    async fn next(&mut self) -> anyhow::Result<Value> {
        loop {
            match self.socket.next().await {
                Some(Ok(Remote::Text(t))) => return Ok(serde_json::from_str(t.as_str())?),
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(e.into()),
                None => anyhow::bail!("La página se ha cerrado"),
            }
        }
    }
    pub async fn ask(&mut self, method: &str, params: Value) -> anyhow::Result<Value> {
        let id = self.send(method, params).await?;
        let answer = async {
            loop {
                let mut v = self.next().await?;
                if v["id"] == id {
                    anyhow::ensure!(v["error"].is_null(), "{}", v["error"]["message"].as_str().unwrap_or("error"));
                    return Ok(v["result"].take());
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(30), answer).await.map_err(|_| anyhow::anyhow!("La página no responde. Puede que tenga un aviso abierto"))?
    }
    /// What it tells for a while after these orders.
    pub async fn events(&mut self, orders: &[&str], during: Duration) -> anyhow::Result<Vec<Value>> {
        for o in orders { self.send(o, json!({})).await?; }
        let (end, mut all) = (tokio::time::Instant::now() + during, Vec::new());
        while let Ok(v) = tokio::time::timeout_at(end, self.next()).await { let v = v?; if v["id"].is_null() { all.push(v); } }
        Ok(all)
    }
}

struct User(Arc<App>);

impl Drop for User {
    fn drop(&mut self) {
        self.0.browser.users.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Chrome's protocol, either for the whole browser or for one page, which is what its tools use.
pub async fn socket(State(app): State<Shared>, Path((kind, id)): Path<(String, String)>, ws: WebSocketUpgrade) -> Response {
    let known = matches!(kind.as_str(), "browser" | "page") && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let Some(browser) = app.browser.get().await.filter(|_| known) else { return StatusCode::NOT_FOUND.into_response() };
    app.browser.users.fetch_add(1, Ordering::Relaxed);
    let user = User(app);
    large(ws).on_upgrade(move |socket| async move {
        let _user = user;
        let mut pages = Vec::new();
        let _ = relay(socket, browser.port, &format!("ws://127.0.0.1:{}/devtools/{kind}/{id}", browser.port), &mut pages).await;
        // Nobody can see them any more, and a debugger would find them.
        for page in pages {
            let _ = fetch(browser.port, &format!("/json/close/{page}")).await;
        }
    })
}

/// `pages` gets those that a window of the IDE opens.
async fn relay(mut ours: WebSocket, port: u16, url: &str, pages: &mut Vec<String>) -> anyhow::Result<()> {
    let tcp = TcpStream::connect(("127.0.0.1", port)).await?;
    tcp.set_nodelay(true)?;
    let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
    let (mut chrome, _) = tokio_tungstenite::client_async_with_config(url, tcp, Some(config)).await?;
    loop {
        tokio::select! {
            m = chrome.next() => match m {
                Some(Ok(Remote::Text(t))) => {
                    if t.starts_with(r#"{"method":"Target.attachedToTarget""#) {
                        let event: Value = serde_json::from_str(&t)?;
                        let target = &event["params"]["targetInfo"];
                        if let (Some("page"), Some(id)) = (target["type"].as_str(), target["targetId"].as_str()) {
                            pages.push(id.to_owned());
                        }
                    }
                    ours.send(Message::Text(t.as_str().into())).await?;
                }
                Some(Ok(Remote::Binary(b))) => ours.send(Message::Binary(b)).await?,
                Some(Ok(Remote::Close(_)) | Err(_)) | None => return Ok(()),
                Some(Ok(_)) => {}
            },
            m = ours.recv() => match m {
                Some(Ok(Message::Text(t))) => chrome.send(Remote::Text(t.as_str().into())).await?,
                Some(Ok(Message::Close(_)) | Err(_)) | None => return Ok(()),
                Some(Ok(_)) => {}
            },
        }
    }
}

/// The developer tools that come inside Chrome: `/devtools/<version>/inspector.html`.
pub async fn devtools(State(app): State<Shared>, Path((_, _)): Path<(String, String)>, req: Request) -> Response {
    let Some(browser) = app.browser.get().await else { return StatusCode::NOT_FOUND.into_response() };
    // As it came, still encoded: it goes into another request.
    let path = req.uri().path().splitn(4, '/').nth(3).unwrap_or_default();
    if path == "ai-ide.js" {
        return ([(header::CONTENT_TYPE, "text/javascript"), (header::CACHE_CONTROL, "no-cache")], include_str!("devtools.js")).into_response();
    }
    let Ok((status, kind, mut body)) = fetch(browser.port, &format!("/devtools/{path}")).await else { return StatusCode::BAD_GATEWAY.into_response() };
    if status != 200 {
        return StatusCode::NOT_FOUND.into_response();
    }
    if path.ends_with(".html") {
        // Their policy only expects a Chrome on this machine. Not every browser takes 'self' as valid for sockets.
        body = String::from_utf8_lossy(&body).replace("connect-src ", "connect-src ws: wss: ").replacen("<script ", "<script src=\"./ai-ide.js\"></script>\n<script ", 1).into_bytes();
    }
    let head = [
        (header::CONTENT_TYPE, kind.as_str()),
        (header::CACHE_CONTROL, "private, max-age=31536000, immutable"),
        // The IDE shows them in a frame.
        (header::X_FRAME_OPTIONS, "SAMEORIGIN"),
    ];
    (head, Body::from(body)).into_response()
}

/// A minimal HTTP request to Chrome: status, type and body.
async fn fetch(port: u16, path: &str) -> anyhow::Result<(u16, String, Vec<u8>)> {
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).await?;
    tcp.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes()).await?;
    let mut got = Vec::new();
    let read = async {
        loop {
            if let Some(at) = got.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&got[..at]).into_owned();
                let field = |name: &str| head.lines().filter_map(|l| l.split_once(':')).find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.trim().to_owned());
                let length: usize = field("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
                anyhow::ensure!(length <= MAX_MESSAGE, "too large");
                let status = head.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
                let mut body = got.split_off(at + 4);
                let have = body.len().min(length);
                body.resize(length, 0);
                tcp.read_exact(&mut body[have..]).await?;
                return Ok((status, field("content-type").unwrap_or_default(), body));
            }
            anyhow::ensure!(tcp.read_buf(&mut got).await? > 0, "closed");
        }
    };
    tokio::time::timeout(Duration::from_secs(10), read).await?
}
