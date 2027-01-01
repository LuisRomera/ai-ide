//! Azure, AWS and Google Cloud for the browser. They do not say when something changes, so lists are read again.

use crate::{api::{blocking, Reply}, k8s::{follow_logs, text}, Shared};
use aide_core::cloud::{self, Ask, Follow, Watch};
use axum::{
    extract::{ws::WebSocket, Query, State, WebSocketUpgrade},
    response::Response,
    Json,
};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::LazyLock, time::Duration};
use tokio::{sync::broadcast, time::Instant};

/// The accounts where something has just been changed from here.
static CHANGED: LazyLock<broadcast::Sender<String>> = LazyLock::new(|| broadcast::channel(16).0);
/// Changes take a while to be seen, and some go through several states.
const LOOKS: [u64; 4] = [1, 6, 15, 40];
const USUAL: Duration = Duration::from_secs(60);

pub async fn ask(State(app): State<Shared>, Json(q): Json<Ask>) -> Reply {
    let changes = q.changes();
    let out = blocking(move || cloud::ask(&app.config, q)).await;
    if let Some(key) = changes {
        let _ = CHANGED.send(key);
    }
    out
}

pub async fn logs(State(app): State<Shared>, Query(q): Query<Follow>, ws: WebSocketUpgrade) -> Response {
    follow_logs(ws, move || q.command(&app.config), Some(cloud::why))
}

pub async fn watch(State(app): State<Shared>, Query(q): Query<Watch>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| async move { let _ = watch_loop(socket, app, q).await; })
}

/// `Err` when the browser is gone.
async fn watch_loop(mut socket: WebSocket, app: Shared, q: Watch) -> Result<(), axum::Error> {
    socket.send(text(json!({ "columns": cloud::columns(&q) }))).await?;
    let mut changed = CHANGED.subscribe();
    let key = q.target().key();
    let mut known: HashMap<String, Value> = HashMap::new();
    let (mut ever, mut lost) = (false, false);
    let mut looks: Vec<Instant> = Vec::new();
    loop {
        let (own, a) = (q.clone(), app.clone());
        let mut reading = tokio::task::spawn_blocking(move || cloud::list(&a.config, &own));
        // It takes seconds, and meanwhile the browser may go.
        let found = loop {
            tokio::select! {
                r = &mut reading => break r,
                m = socket.recv() => if !matches!(m, Some(Ok(_))) { return Ok(()); },
            }
        };
        match found {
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
                lost = true;
            }
            Err(_) => return Ok(()),
        }
        let usual = Instant::now() + USUAL;
        loop {
            looks.retain(|t| *t > Instant::now());
            // Where asking costs money, only when something has been changed.
            let next = looks.iter().min().copied().into_iter().chain((!q.dear()).then_some(usual)).min();
            tokio::select! {
                () = tokio::time::sleep_until(next.unwrap_or(usual)), if next.is_some() => break,
                k = changed.recv() => if k.is_ok_and(|k| k == key) && !q.dear() { looks = LOOKS.iter().map(|s| Instant::now() + Duration::from_secs(*s)).collect(); },
                m = socket.recv() => if !matches!(m, Some(Ok(_))) { return Ok(()); },
            }
        }
    }
}
