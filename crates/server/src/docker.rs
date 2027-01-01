//! Docker for the browser. `docker` cannot follow a list, so it is read again when something happens.

use crate::{api::{blocking, Reply}, k8s::{follow_logs, text}, Shared};
use aide_core::{cli, docker::{self, Ask, Logs, Watch}};
use axum::{
    extract::{ws::WebSocket, Query, State, WebSocketUpgrade},
    response::Response,
    Json,
};
use serde_json::{json, Value};
use std::{collections::HashMap, io::{BufRead, Read}, time::Duration};
use tokio::{sync::mpsc, time::Instant};

pub async fn ask(State(app): State<Shared>, Json(q): Json<Ask>) -> Reply {
    blocking(move || docker::ask(&app.config, q)).await
}

pub async fn logs(Query(q): Query<Logs>, ws: WebSocketUpgrade) -> Response {
    // What a program writes as an error comes apart, and it is part of its log.
    follow_logs(ws, move || q.command(), None)
}

pub async fn watch(Query(q): Query<Watch>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| async move { let _ = watch_loop(socket, q).await; })
}

/// Says when it is worth looking again; closed when `docker` ends.
fn events(w: &Watch) -> aide_core::Result<(cli::Running, mpsc::Receiver<()>)> {
    let mut run = cli::start(w.events()?)?;
    let (tx, rx) = mpsc::channel(1);
    let (out, mut err) = (run.0.stdout.take().unwrap(), run.0.stderr.take().unwrap());
    let w = w.clone();
    std::thread::spawn(move || { let _ = std::io::copy(&mut err.by_ref(), &mut std::io::sink()); });
    std::thread::spawn(move || {
        for l in std::io::BufReader::new(out).lines().map_while(Result::ok) {
            // With one already waiting, another says nothing new.
            if w.matters(&l) && matches!(tx.try_send(()), Err(mpsc::error::TrySendError::Closed(()))) {
                break;
            }
        }
    });
    Ok((run, rx))
}

/// `Err` when the browser is gone.
async fn watch_loop(mut socket: WebSocket, q: Watch) -> Result<(), axum::Error> {
    socket.send(text(json!({ "columns": docker::columns(&q.kind) }))).await?;
    let mut known: HashMap<String, Value> = HashMap::new();
    let (mut ever, mut lost) = (false, false);
    // Listening starts before the first look, so that nothing is missed in between.
    let mut listening: Option<(cli::Running, mpsc::Receiver<()>)> = None;
    loop {
        if listening.is_none() {
            let own = q.clone();
            listening = tokio::task::spawn_blocking(move || events(&own).ok()).await.unwrap_or_default();
        }
        let own = q.clone();
        let mut pause = Duration::from_secs(30); // how long something has been running changes by itself
        match tokio::task::spawn_blocking(move || docker::list(&own)).await {
            Ok(Ok(rows)) => {
                let now: HashMap<String, Value> = rows.into_iter().map(|r| (r.key.clone(), json!(r))).collect();
                let new: Vec<&Value> = now.iter().filter(|(k, v)| known.get(*k) != Some(v)).map(|(_, v)| v).collect();
                let gone: Vec<&String> = known.keys().filter(|k| !now.contains_key(*k)).collect();
                if !ever || lost || !new.is_empty() || !gone.is_empty() {
                    socket.send(text(json!({ "rows": new, "gone": gone }))).await?;
                }
                known = now;
                ever = true;
                lost = false;
            }
            Ok(Err(e)) if !ever => return socket.send(text(json!({ "failed": e.to_string() }))).await,
            Ok(Err(e)) => {
                socket.send(text(json!({ "lost": e.to_string() }))).await?;
                pause = Duration::from_secs(4);
                // To say that it is back, also if nothing has changed.
                lost = true;
            }
            Err(_) => return Ok(()),
        }
        let again = Instant::now() + pause;
        let mut soon: Option<Instant> = None;
        loop {
            let mut closed = false;
            tokio::select! {
                () = tokio::time::sleep_until(soon.unwrap_or(again).min(again)) => break,
                e = async { listening.as_mut().unwrap().1.recv().await }, if listening.is_some() => match e {
                    // They come in groups.
                    Some(()) => { soon.get_or_insert_with(|| Instant::now() + Duration::from_millis(150)); }
                    None => closed = true,
                },
                m = socket.recv() => if !matches!(m, Some(Ok(_))) {
                    let old = listening.take();
                    let _ = tokio::task::spawn_blocking(move || drop(old)).await;
                    return Ok(());
                },
            }
            if closed {
                let old = listening.take();
                let _ = tokio::task::spawn_blocking(move || drop(old)).await;
                soon = Some(Instant::now() + Duration::from_secs(3));
            }
        }
    }
}
