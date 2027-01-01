//! What the desktop app needs: it has this server inside, so ending it ends what is running.

use crate::{App, Shared};
use aide_core::config::{secret, Config};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, TcpStream},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, OnceLock,
    },
    time::Duration,
};

/// Where the copy that stays in the background says how to call it.
const FILE: &str = "background";

/// Receives the window, and what it says.
type Listener = Box<dyn Fn(&str, &str) + Send + Sync>;

#[derive(Default)]
pub struct Desktop {
    listener: OnceLock<Listener>,
    /// Lets another copy of the app call this one, only while it is in the background.
    key: Mutex<Option<String>>,
    pub debuggers: AtomicUsize,
    pub queries: AtomicUsize,
}

/// Something in progress, until it is dropped.
pub struct Doing<'a>(&'a AtomicUsize);
impl<'a> Doing<'a> {
    pub fn one(of: &'a AtomicUsize) -> Self {
        of.fetch_add(1, Ordering::Relaxed);
        Self(of)
    }
}
impl Drop for Doing<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Serialize)]
pub struct Running {
    programs: Vec<String>,
    agents: Vec<String>,
    debugging: bool,
    queries: bool,
}

impl Running {
    pub fn is_empty(&self) -> bool {
        self.programs.is_empty() && self.agents.is_empty() && !self.debugging && !self.queries
    }
}

impl App {
    pub fn running(&self) -> Running {
        Running {
            programs: self.terminals.running(),
            agents: self.agents.running(),
            debugging: self.desktop.debuggers.load(Ordering::Relaxed) > 0,
            queries: self.desktop.queries.load(Ordering::Relaxed) > 0,
        }
    }

    /// Who listens to the windows.
    pub fn on_window(&self, listener: impl Fn(&str, &str) + Send + Sync + 'static) {
        let _ = self.desktop.listener.set(Box::new(listener));
    }

    /// From now on, opening the app again calls this copy.
    pub fn to_background(&self) -> aide_core::Result<()> {
        let key = secret()?;
        self.config.write_private(FILE, &format!("{} {key}", self.addr.port()))?;
        *self.desktop.key.lock().unwrap() = Some(key);
        Ok(())
    }

    pub fn to_foreground(&self) {
        if self.desktop.key.lock().unwrap().take().is_some() {
            let _ = std::fs::remove_file(self.config.dir().join(FILE));
        }
    }
}

/// Asks the copy in the background, if there is one, to show itself.
pub fn wake(config: &Config) -> bool {
    let file = config.dir().join(FILE);
    let Ok(text) = std::fs::read_to_string(&file) else { return false };
    let call = || -> Option<bool> {
        let (port, key) = text.trim().split_once(' ')?;
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port.parse().ok()?)).ok()?;
        s.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
        write!(s, "POST /show/{key} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").ok()?;
        let mut start = [0u8; 12];
        s.read_exact(&mut start).ok()?;
        Some(&start == b"HTTP/1.1 204")
    };
    let awake = call() == Some(true);
    if !awake {
        // It ended without saying so.
        let _ = std::fs::remove_file(file);
    }
    awake
}

/// Needs no token: the key is only for this, and is given to whoever can read the file.
pub async fn show(State(app): State<Shared>, Path(key): Path<String>) -> StatusCode {
    let known = app.desktop.key.lock().unwrap().as_deref() == Some(key.as_str());
    if !known {
        return StatusCode::NOT_FOUND;
    }
    say(&app, "", "show")
}

#[derive(Deserialize)]
pub struct Said {
    window: String,
    says: String,
}

/// A window answers the app.
pub async fn hear(State(app): State<Shared>, Json(s): Json<Said>) -> StatusCode {
    say(&app, &s.window, &s.says)
}

fn say(app: &App, window: &str, says: &str) -> StatusCode {
    let Some(listener) = app.desktop.listener.get() else { return StatusCode::NOT_FOUND };
    listener(window, says);
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{bind, Options};
    use std::sync::Arc;

    #[tokio::test(flavor = "multi_thread")]
    async fn another_copy_wakes_the_one_in_the_background() {
        let dir = std::env::temp_dir().join(format!("ai-ide-wake-{}", std::process::id()));
        let config = || Config::at(dir.clone()).unwrap();
        let options = Options { host: Ipv4Addr::LOCALHOST.into(), port: 0, any_port: false };
        let (app, serve) = bind(config(), options).await.unwrap();
        tokio::spawn(serve);
        let heard = Arc::new(Mutex::new(Vec::new()));
        let h = heard.clone();
        app.on_window(move |window, says| h.lock().unwrap().push(format!("{window}:{says}")));
        let wake = || async { let c = config(); tokio::task::spawn_blocking(move || super::wake(&c)).await.unwrap() };

        assert!(!wake().await, "it is not in the background");
        app.to_background().unwrap();
        assert!(wake().await);
        assert_eq!(*heard.lock().unwrap(), [":show"]);
        app.to_foreground();
        assert!(!wake().await);

        // Left by one that ended suddenly, with the port now of somebody else.
        config().write_private(FILE, &format!("{} wrong", app.addr.port())).unwrap();
        assert!(!wake().await);
        assert!(!dir.join(FILE).exists());
        assert_eq!(heard.lock().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
