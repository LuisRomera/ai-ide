//! Kubernetes for the browser: questions, lists that stay up to date and logs as they are written.

use crate::{api::{blocking, Reply}, Shared};
use aide_core::cli;
use aide_core::k8s::{self, Ask, Logs, Row, Watch};
use axum::{
    extract::{ws::{Message, WebSocket}, Query, State, WebSocketUpgrade},
    response::Response,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, io::{BufRead, Read}, time::Duration};
use tokio::{sync::mpsc, time::Instant};

pub async fn ask(State(app): State<Shared>, Json(q): Json<Ask>) -> Reply {
    blocking(move || k8s::ask(&app.config, q)).await
}

pub(crate) fn text(v: Value) -> Message {
    Message::Text(v.to_string().into())
}

enum News {
    Row(Box<Row>),
    Gone(String),
    /// Something to do for signing in.
    Note(String),
    Ended(String),
}

/// Follows a list in its own threads, until nobody listens.
fn follow(w: &Watch) -> aide_core::Result<(cli::Running, mpsc::Receiver<News>)> {
    let mut run = cli::start(w.command()?)?;
    let (tx, rx) = mpsc::channel(256);
    let (out, err) = (run.0.stdout.take().unwrap(), run.0.stderr.take().unwrap());
    let (notes, kind) = (tx.clone(), w.kind.clone());
    let errors = std::thread::spawn(move || {
        let mut all = String::new();
        for l in std::io::BufReader::new(err).lines().map_while(Result::ok) {
            if l.contains("http") && l.contains("code") {
                let _ = notes.blocking_send(News::Note(l.clone()));
            }
            if all.len() < 20_000 {
                all += &l;
                all.push('\n');
            }
        }
        all
    });
    std::thread::spawn(move || {
        k8s::read_watch(&kind, out, |r| tx.blocking_send(match r { Ok(r) => News::Row(Box::new(r)), Err(k) => News::Gone(k) }).is_ok());
        let why = errors.join().unwrap_or_default();
        let _ = tx.blocking_send(News::Ended(why));
    });
    Ok((run, rx))
}

pub async fn watch(Query(q): Query<Watch>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| async move { let _ = watch_loop(socket, q).await; })
}

/// `Err` when the browser is gone.
async fn watch_loop(mut socket: WebSocket, q: Watch) -> Result<(), axum::Error> {
    socket.send(text(json!({ "columns": k8s::columns(&q.kind) }))).await?;
    let mut known: HashSet<String> = HashSet::new();
    let mut ever = false;
    loop {
        let own = q.clone();
        let started = tokio::task::spawn_blocking(move || follow(&own)).await;
        let (run, mut news) = match started {
            Ok(Ok(x)) => x,
            Ok(Err(e)) => return socket.send(text(json!({ "failed": e.to_string() }))).await,
            Err(_) => return Ok(()),
        };
        let own = q.clone();
        let mut empty = tokio::task::spawn_blocking(move || own.is_empty());
        let mut asked = false;
        // After starting again, what does not come is no longer there.
        let mut seen: Option<HashSet<String>> = Some(HashSet::new());
        let (mut rows, mut gone): (HashMap<String, Row>, HashSet<String>) = Default::default();
        let mut send_at: Option<Instant> = None;
        let mut settled: Option<Instant> = None;
        let why = loop {
            tokio::select! {
                n = news.recv() => match n {
                    Some(News::Row(r)) => {
                        if let Some(s) = &mut seen {
                            s.insert(r.key.clone());
                            settled = Some(Instant::now() + Duration::from_millis(1500));
                        }
                        gone.remove(&r.key);
                        rows.insert(r.key.clone(), *r);
                        send_at.get_or_insert_with(|| Instant::now() + Duration::from_millis(60));
                    }
                    Some(News::Gone(k)) => {
                        rows.remove(&k);
                        gone.insert(k);
                        send_at.get_or_insert_with(|| Instant::now() + Duration::from_millis(60));
                    }
                    Some(News::Note(t)) => socket.send(text(json!({ "note": t }))).await?,
                    Some(News::Ended(why)) => break why,
                    None => break String::new(),
                },
                () = tokio::time::sleep_until(send_at.unwrap_or_else(Instant::now)), if send_at.is_some() => {
                    send_at = None;
                    ever = true;
                    known.extend(rows.keys().cloned());
                    gone.iter().for_each(|k| { known.remove(k); });
                    let all: Vec<Row> = std::mem::take(&mut rows).into_values().collect();
                    socket.send(text(json!({ "rows": all, "gone": std::mem::take(&mut gone) }))).await?;
                }
                () = tokio::time::sleep_until(settled.unwrap_or_else(Instant::now)), if settled.is_some() => {
                    settled = None;
                    let seen = seen.take().unwrap_or_default();
                    let lost: Vec<String> = known.iter().filter(|k| !seen.contains(*k)).cloned().collect();
                    if !lost.is_empty() {
                        known.retain(|k| seen.contains(k));
                        socket.send(text(json!({ "rows": [], "gone": lost }))).await?;
                    }
                }
                nothing = &mut empty, if !asked => {
                    asked = true;
                    if nothing.unwrap_or_default() {
                        ever = true;
                        // Only what was there before; something new may have come meanwhile.
                        let lost: Vec<String> = known.drain().collect();
                        socket.send(text(json!({ "rows": [], "gone": lost }))).await?;
                    }
                }
                m = socket.recv() => if !matches!(m, Some(Ok(_))) { return Ok(()) },
            }
        };
        drop(tokio::task::spawn_blocking(move || drop(run)));
        if !ever {
            return socket.send(text(json!({ "failed": k8s::why(&why) }))).await;
        }
        // The server ends them from time to time; that is not news.
        if !why.trim().is_empty() {
            socket.send(text(json!({ "lost": k8s::why(&why) }))).await?;
        }
        let pause = tokio::time::sleep(Duration::from_secs(if why.trim().is_empty() { 1 } else { 4 }));
        tokio::pin!(pause);
        loop {
            tokio::select! {
                () = &mut pause => break,
                m = socket.recv() => if !matches!(m, Some(Ok(_))) { return Ok(()) },
            }
        }
    }
}

/// Sent but not yet drawn. Past this, `kubectl` waits.
const WINDOW: u64 = 1024 * 1024;

#[derive(Deserialize)]
struct Ack {
    n: u64,
}

pub async fn logs(Query(q): Query<Logs>, ws: WebSocketUpgrade) -> Response {
    follow_logs(ws, move || q.command(), Some(k8s::why))
}

/// What a program writes, as it writes it, until nobody listens. Without `explain`, its errors are part of it.
pub(crate) fn follow_logs(ws: WebSocketUpgrade, command: impl FnOnce() -> aide_core::Result<std::process::Command> + Send + 'static, explain: Option<fn(&str) -> String>) -> Response {
    ws.on_upgrade(move |mut socket| async move {
        type Pipe = Box<dyn Read + Send>;
        let started = tokio::task::spawn_blocking(move || -> aide_core::Result<(cli::Running, Pipe, Pipe)> {
            if explain.is_none() {
                let (run, out) = cli::start_joined(command()?)?;
                return Ok((run, Box::new(out), Box::new(std::io::empty())));
            }
            let mut run = cli::start(command()?)?;
            let (out, err) = (run.0.stdout.take().unwrap(), run.0.stderr.take().unwrap());
            Ok((run, Box::new(out), Box::new(err)))
        }).await;
        let (run, mut out, mut err) = match started {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => { let _ = socket.send(text(json!({ "ended": e.to_string() }))).await; return },
            Err(_) => return,
        };
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(4);
        let errors = std::thread::spawn(move || { let mut b = Vec::new(); let _ = err.by_ref().take(20_000).read_to_end(&mut b); let _ = std::io::copy(&mut err, &mut std::io::sink()); String::from_utf8_lossy(&b).into_owned() });
        std::thread::spawn(move || {
            let mut b = vec![0u8; 64 * 1024];
            while let Ok(n @ 1..) = out.read(&mut b) {
                if tx.blocking_send(b[..n].to_vec()).is_err() { break }
            }
        });
        let (mut sent, mut drawn) = (0u64, 0u64);
        loop {
            tokio::select! {
                b = rx.recv(), if sent - drawn < WINDOW => match b {
                    Some(b) => {
                        sent += b.len() as u64;
                        if socket.send(Message::Binary(b.into())).await.is_err() { break }
                    }
                    None => {
                        let why = tokio::task::spawn_blocking(move || errors.join().unwrap_or_default()).await.unwrap_or_default();
                        let why = match explain { Some(f) if !why.trim().is_empty() => f(&why), _ => String::new() };
                        let _ = socket.send(text(json!({ "ended": why }))).await;
                        break;
                    }
                },
                m = socket.recv() => match m {
                    Some(Ok(Message::Text(t))) => if let Ok(a) = serde_json::from_str::<Ack>(&t) { drawn = a.n.min(sent) },
                    Some(Ok(_)) => {}
                    _ => break,
                },
            }
        }
        let _ = tokio::task::spawn_blocking(move || drop(run)).await;
    })
}
