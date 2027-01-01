use crate::{desktop::Doing, Shared};
use aide_core::{debug, dependencies, lsp, relative, resolve, term::Session, tools};
use axum::{
    extract::{ws::{Message, Utf8Bytes, WebSocket}, Path, Query, State, WebSocketUpgrade},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use notify::{RecursiveMode, Watcher};
use serde::Deserialize;
use serde_json::json;
use std::{collections::{BTreeMap, BTreeSet, HashSet}, path::PathBuf, process::Stdio, sync::{Arc, Mutex}, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    sync::mpsc,
};

pub const MAX_MESSAGE: usize = 64 * 1024 * 1024;
/// Terminal output sent but not yet drawn by the browser. Past this, wait for it.
const WINDOW: u64 = 512 * 1024;
const CHUNK: usize = 64 * 1024;

fn text(v: serde_json::Value) -> Message {
    Message::Text(v.to_string().into())
}

pub async fn terminal(State(app): State<Shared>, Path(id): Path<u64>, ws: WebSocketUpgrade) -> Response {
    match app.terminals.get(id) {
        Some(session) => ws.on_upgrade(move |socket| terminal_loop(socket, session)),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
enum TermInput {
    Data { d: String },
    Resize { cols: u16, rows: u16 },
    /// Bytes drawn so far on this connection.
    Ack { n: u64 },
}

/// Binary messages carry output; a final text message carries the exit code.
async fn terminal_loop(mut socket: WebSocket, session: Arc<Session>) {
    let mut changed = session.subscribe();
    let (mut offset, mut sent, mut acked) = (0u64, 0u64, 0u64);
    let mut done = false;
    loop {
        if !done && sent - acked < WINDOW {
            changed.borrow_and_update();
            let (data, next, exit) = session.read(offset, CHUNK);
            offset = next;
            if !data.is_empty() {
                sent += data.len() as u64;
                if socket.send(Message::Binary(data.into())).await.is_err() {
                    return;
                }
            }
            if let Some(code) = exit {
                done = true;
                if socket.send(text(json!({ "exit": code }))).await.is_err() {
                    return;
                }
            }
        }
        let can_send = !done && sent - acked < WINDOW;
        tokio::select! {
            r = changed.changed(), if can_send => if r.is_err() { return },
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { return };
                let Message::Text(t) = msg else { continue };
                match serde_json::from_str(&t) {
                    Ok(TermInput::Data { d }) => {
                        // Can block when the program is not reading its input.
                        let s = session.clone();
                        let _ = tokio::task::spawn_blocking(move || s.write(d.as_bytes())).await;
                    }
                    Ok(TermInput::Resize { cols, rows }) => session.resize(cols, rows),
                    Ok(TermInput::Ack { n }) => acked = n.min(sent),
                    Err(_) => {}
                }
            }
        }
    }
}

#[derive(Deserialize)]
pub struct LspQuery {
    root: PathBuf,
    language: String,
}

/// Bridges a language server's stdio. It lives as long as the connection.
pub async fn language_server(Query(q): Query<LspQuery>, ws: WebSocketUpgrade) -> Response {
    let Some(mut command) = lsp::find(&q.language, &q.root).command else { return StatusCode::NOT_FOUND.into_response() };
    if !q.root.is_absolute() || !q.root.is_dir() {
        return StatusCode::NOT_FOUND.into_response();
    }
    large(ws).on_upgrade(move |socket| async move {
        let workspace = if command.iter().any(|a| a == "{workspace}") { Some(Workspace::claim(&q.root).await) } else { None };
        if let Some(w) = &workspace {
            for a in command.iter_mut().filter(|a| *a == "{workspace}") {
                *a = w.0.to_string_lossy().into_owned();
            }
        }
        let result = async {
            let mut child = spawn(PathBuf::from(&command[0]), &command[1..], &q.root, &lsp::env(&q.language))?;
            let (stdin, stdout) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
            bridge(socket, stdout, stdin).await;
            child.kill().await?;
            anyhow::Ok(())
        };
        if let Err(e) = result.await {
            eprintln!("{}: {e}", command[0]);
        }
    })
}

/// A language server's index folder, in use by one server at a time.
struct Workspace(PathBuf);

static CLAIMED: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

impl Workspace {
    async fn claim(root: &std::path::Path) -> Self {
        // After a page reload the previous server is still closing. Waiting for its index
        // is much faster than building another one.
        for _ in 0..30 {
            let first = lsp::workspace(root, 0);
            if CLAIMED.lock().unwrap().insert(first.clone()) {
                return Self(first);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let free = (1..).map(|n| lsp::workspace(root, n)).find(|p| CLAIMED.lock().unwrap().insert(p.clone()));
        Self(free.unwrap())
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        CLAIMED.lock().unwrap().remove(&self.0);
    }
}

pub fn large(ws: WebSocketUpgrade) -> WebSocketUpgrade {
    ws.max_message_size(MAX_MESSAGE).max_frame_size(MAX_MESSAGE)
}

fn spawn(program: PathBuf, args: &[String], cwd: &std::path::Path, env: &BTreeMap<String, String>) -> std::io::Result<Child> {
    let mut command = aide_core::command(program);
    command.args(args).current_dir(cwd).envs(tools::env()).envs(env);
    Command::from(command).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn()
}

/// Passes messages both ways until either side closes. Servers and debuggers share the
/// same framing: a `Content-Length` header before each JSON message.
async fn bridge<R, W>(mut socket: WebSocket, from: R, mut to: W)
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    // Reading a message is not cancel-safe, so it gets its own task.
    let (tx, mut from_server) = mpsc::channel(64);
    let reader = tokio::spawn(async move {
        let mut from = BufReader::new(from);
        while let Ok(Some(body)) = read_message(&mut from).await {
            if tx.send(body).await.is_err() {
                break;
            }
        }
    });
    // Writing also gets one: a server busy writing may not read until we do.
    let (to_server, mut rx) = mpsc::unbounded_channel::<Utf8Bytes>();
    let writer = tokio::spawn(async move {
        while let Some(body) = rx.recv().await {
            let head = format!("Content-Length: {}\r\n\r\n", body.len());
            if to.write_all(head.as_bytes()).await.is_err() || to.write_all(body.as_bytes()).await.is_err() || to.flush().await.is_err() {
                break;
            }
        }
    });
    loop {
        tokio::select! {
            body = from_server.recv() => {
                let Some(body) = body else { break };
                if socket.send(Message::Text(body.into())).await.is_err() { break }
            }
            msg = socket.recv() => match msg {
                Some(Ok(Message::Text(t))) => if to_server.send(t).is_err() { break },
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => {}
            }
        }
    }
    reader.abort();
    writer.abort();
}

#[derive(Deserialize)]
pub struct DapQuery {
    #[serde(default)]
    root: PathBuf,
    /// Starts this adapter, which ends with the connection…
    adapter: Option<String>,
    /// …or joins one already listening, on this machine unless there is a host.
    port: Option<u16>,
    host: Option<String>,
}

/// Bridges a debug adapter. When it listens on a port, a first message says which, so
/// that the client can open more connections to it.
pub async fn debugger(State(app): State<Shared>, Query(q): Query<DapQuery>, ws: WebSocketUpgrade) -> Response {
    large(ws).on_upgrade(move |mut socket| async move {
        let _doing = Doing::one(&app.desktop.debuggers);
        let start = async {
            let Some(kind) = &q.adapter else {
                let port = q.port.ok_or_else(|| anyhow::anyhow!("Falta el depurador"))?;
                return anyhow::Ok((None, Some(connect(q.host.as_deref(), port, None).await?), port));
            };
            let mut a = debug::adapter(kind, &q.root)?;
            let port = if a.tcp { free_port().await? } else { 0 };
            for arg in &mut a.args {
                *arg = arg.replace("{port}", &port.to_string());
            }
            let mut child = spawn(a.program, &a.args, &q.root, &a.env)?;
            let tcp = if a.tcp { Some(connect(None, port, Some(&mut child)).await?) } else { None };
            anyhow::Ok((Some(child), tcp, port))
        };
        match start.await {
            Err(e) => {
                let _ = socket.send(text(json!({ "failed": e.to_string() }))).await;
            }
            Ok((mut child, tcp, port)) => {
                let _ = socket.send(text(json!({ "port": port }))).await;
                match (tcp, &mut child) {
                    (Some(tcp), child) => {
                        if let Some(out) = child.as_mut().and_then(|c| c.stdout.take()) {
                            // Nobody reads it, and a full pipe would block the adapter.
                            tokio::spawn(async move { tokio::io::copy(&mut { out }, &mut tokio::io::sink()).await });
                        }
                        let (r, w) = tcp.into_split();
                        bridge(socket, r, w).await;
                    }
                    (None, Some(c)) => {
                        let (stdin, stdout) = (c.stdin.take().unwrap(), c.stdout.take().unwrap());
                        bridge(socket, stdout, stdin).await;
                    }
                    (None, None) => {}
                }
                if let Some(c) = &mut child {
                    // Time to stop the program it was debugging.
                    if tokio::time::timeout(Duration::from_secs(1), c.wait()).await.is_err() {
                        let _ = c.kill().await;
                    }
                }
            }
        }
    })
}

async fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0").await?.local_addr()?.port())
}

async fn connect(host: Option<&str>, port: u16, mut child: Option<&mut Child>) -> anyhow::Result<TcpStream> {
    // Adapters also listen on IPv6 only, depending on the system.
    let hosts = host.map_or(vec!["127.0.0.1", "::1"], |h| vec![h]);
    // A program chosen by the user is already listening; an adapter may be starting.
    for _ in 0..if host.is_some() { 5 } else { 200 } {
        for &host in &hosts {
            if let Ok(s) = TcpStream::connect((host, port)).await {
                s.set_nodelay(true)?;
                return Ok(s);
            }
        }
        if let Some(status) = child.as_mut().and_then(|c| c.try_wait().ok().flatten()) {
            anyhow::bail!("El depurador terminó al arrancar ({status})");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    anyhow::bail!("El depurador no responde")
}

async fn read_message<R: AsyncRead + Unpin>(r: &mut BufReader<R>) -> anyhow::Result<Option<String>> {
    let mut length = None;
    let mut line = String::new();
    loop {
        line.clear();
        if r.read_line(&mut line).await? == 0 {
            return Ok(None);
        }
        let l = line.trim();
        if l.is_empty() {
            if length.is_some() {
                break;
            }
        } else if let Some((k, v)) = l.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                length = Some(v.trim().parse::<usize>()?);
            }
        }
    }
    let length = length.unwrap_or(0);
    anyhow::ensure!(length <= MAX_MESSAGE, "message too large");
    let mut body = vec![0; length];
    r.read_exact(&mut body).await?;
    Ok(Some(String::from_utf8(body)?))
}

#[derive(Deserialize)]
pub struct WatchQuery {
    root: PathBuf,
}

/// The client sends the folders it shows; it gets back those whose contents changed.
/// Watching only those, not the whole tree, keeps huge projects cheap.
pub async fn watch(Query(q): Query<WatchQuery>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| async move {
        if let Err(e) = watch_loop(socket, q.root).await {
            eprintln!("watch: {e}");
        }
    })
}

async fn watch_loop(mut socket: WebSocket, root: PathBuf) -> anyhow::Result<()> {
    let (tx, mut rx) = mpsc::unbounded_channel::<PathBuf>();
    let mut watcher = notify::recommended_watcher(move |e: notify::Result<notify::Event>| {
        if let Ok(e) = e {
            if !e.kind.is_access() {
                for p in e.paths {
                    let _ = tx.send(p);
                }
            }
        }
    })?;
    let mut watched: HashSet<String> = HashSet::new();
    // What the project depends on is watched too, wherever it is.
    let look = |root: &PathBuf| { let root = root.clone(); tokio::task::spawn_blocking(move || dependencies::snapshot(&root)) };
    let mut known = look(&root).await?;
    for d in &known.dirs {
        let _ = watcher.watch(d, RecursiveMode::NonRecursive);
    }
    let mut again: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {
            // Once it is quiet: installing takes a while, and touches a lot.
            () = tokio::time::sleep_until(again.unwrap_or_else(tokio::time::Instant::now)), if again.is_some() => {
                again = None;
                let now = look(&root).await?;
                // Again also the old ones: some may have been made anew.
                for d in &now.dirs {
                    let _ = watcher.watch(d, RecursiveMode::NonRecursive);
                }
                let (old, new, at) = (std::mem::replace(&mut known, now.clone()), now, root.clone());
                let change = tokio::task::spawn_blocking(move || dependencies::compare(&at, &old, &new)).await?;
                if let Some(c) = change {
                    if socket.send(text(json!({ "changed": [], "dependencies": c }))).await.is_err() {
                        return Ok(());
                    }
                }
            }
            path = rx.recv() => {
                let Some(path) = path else { return Ok(()) };
                let mut paths = vec![path];
                // Group bursts, such as a branch switch or a build.
                tokio::time::sleep(Duration::from_millis(120)).await;
                while let Ok(p) = rx.try_recv() {
                    paths.push(p);
                }
                if paths.iter().any(|p| known.concerns(p)) {
                    again = Some(tokio::time::Instant::now() + Duration::from_millis(1200));
                }
                // Files that appear or go, for the language servers.
                let files: BTreeMap<String, bool> = paths.iter().filter(|p| p.starts_with(&root) && p.extension().is_some() && !p.is_dir()).take(300).map(|p| (p.to_string_lossy().into_owned(), p.exists())).collect();
                let dirs: BTreeSet<String> = paths
                    .iter()
                    .filter(|p| !p.file_name().is_some_and(|n| {
                        let n = n.to_string_lossy();
                        n.starts_with(".ai-ide-tmp-") || n.ends_with(".lock")
                    }))
                    .filter_map(|p| p.parent())
                    .map(|p| relative(&root, p))
                    .collect();
                if !dirs.is_empty() && socket.send(text(json!({ "changed": dirs, "files": files }))).await.is_err() {
                    return Ok(());
                }
            }
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { return Ok(()) };
                let Message::Text(t) = msg else { continue };
                let Ok(wanted) = serde_json::from_str::<HashSet<String>>(&t) else { continue };
                for d in watched.difference(&wanted) {
                    if let Some(p) = resolve(&root, d).ok().filter(|p| !known.dirs.contains(p)) {
                        let _ = watcher.unwatch(&p);
                    }
                }
                let mut now = HashSet::new();
                for d in wanted {
                    let ok = watched.contains(&d)
                        || resolve(&root, &d).is_ok_and(|p| watcher.watch(&p, RecursiveMode::NonRecursive).is_ok());
                    if ok {
                        now.insert(d);
                    }
                }
                watched = now;
            }
        }
    }
}
