//! Terminal sessions. They belong to the engine, not to a window: closing the browser
//! or losing the network does not stop what is running, and any client can re-attach.

use crate::{invalid, Error, Result};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

const SCROLLBACK: usize = 1024 * 1024;

#[derive(Clone, Debug, Deserialize)]
pub struct Spawn {
    pub root: PathBuf,
    /// Absent for an interactive shell.
    pub command: Option<String>,
    /// A program and its arguments, run directly instead of through a shell.
    pub argv: Option<Vec<String>>,
    #[serde(default)]
    pub env: BTreeMap<String, Option<String>>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub title: String,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
}
fn default_cols() -> u16 { 100 }
fn default_rows() -> u16 { 30 }

#[derive(Debug, Serialize)]
pub struct Info {
    pub id: u64,
    pub title: String,
    pub command: Option<String>,
    pub cwd: String,
    pub exit: Option<u32>,
}

#[derive(Default)]
struct Output {
    buf: VecDeque<u8>,
    /// Total bytes ever written; `buf` holds the last ones.
    end: u64,
    exit: Option<u32>,
}

pub struct Session {
    id: u64,
    spawn: Spawn,
    output: Mutex<Output>,
    changed: watch::Sender<()>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: Option<u32>,
}

#[derive(Default)]
pub struct Terminals {
    next: AtomicU64,
    sessions: Mutex<BTreeMap<u64, Arc<Session>>>,
}

/// "Where is the cursor?"
const CURSOR: &[u8] = b"\x1b[6n";

impl Terminals {
    pub fn spawn(&self, spawn: Spawn) -> Result<Arc<Session>> {
        // Debuggers give an absolute folder.
        let cwd = if Path::new(&spawn.cwd).is_absolute() { PathBuf::from(&spawn.cwd) } else { crate::resolve(&spawn.root, &spawn.cwd)? };
        if !cwd.is_dir() {
            return Err(Error::NotFound(cwd.display().to_string()));
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut cmd = match &spawn.argv {
            Some(argv) if !argv.is_empty() => CommandBuilder::from_argv(argv.iter().map(Into::into).collect()),
            _ => match (&spawn.command, crate::python::for_terminal(&spawn.root, &cwd)) {
                (None, Some(env)) if !crate::project::settings(&spawn.root).plain_terminal => {
                    let scripts = dirs::cache_dir().unwrap_or_else(std::env::temp_dir).join("ai-ide").join("shell");
                    crate::shell::inside(&login_shell(), cfg!(target_os = "macos"), &env, &scripts)?
                }
                (Some(_), Some(env)) => {
                    let mut b = shell_command(spawn.command.as_deref(), id)?;
                    for (k, v) in crate::shell::variables(&env) {
                        b.env(k, v);
                    }
                    b
                }
                (command, _) => shell_command(command.as_deref(), id)?,
            },
        };
        for (k, v) in crate::tools::env() {
            cmd.env(k, v);
        }
        cmd.cwd(&cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "ai-ide");
        if spawn.command.as_deref().is_some_and(crate::python::is_command) {
            cmd.env("PYTHONPATH", crate::python::search_path(&spawn.root, &cwd));
        }
        for (k, v) in &spawn.env {
            match v {
                Some(v) => cmd.env(k, v),
                None => cmd.env_remove(k),
            }
        }

        let pair = native_pty_system().openpty(size(spawn.cols, spawn.rows)).map_err(pty_error)?;
        let mut child = pair.slave.spawn_command(cmd).map_err(pty_error)?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(pty_error)?;
        let writer = pair.master.take_writer().map_err(pty_error)?;
        let session = Arc::new(Session {
            id,
            spawn,
            output: Mutex::default(),
            changed: watch::Sender::new(()),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(child.clone_killer()),
            pid: child.process_id(),
        });

        let s = session.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            // Windows asks where the cursor is, and starts nothing until somebody answers. There
            // may be no window to do it.
            let mut asks = if cfg!(windows) { 1024usize } else { 0 };
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut new = &buf[..n];
                if asks > 0 {
                    asks = asks.saturating_sub(n);
                    if let Some(at) = new.windows(CURSOR.len()).position(|w| w == CURSOR) {
                        s.push(&new[..at]);
                        let _ = s.write(b"\x1b[1;1R");
                        new = &new[at + CURSOR.len()..];
                        asks = 0;
                    }
                }
                s.push(new);
            }
        });
        let s = session.clone();
        std::thread::spawn(move || {
            let code = child.wait().map(|st| st.exit_code()).unwrap_or(1);
            // Let the reader drain. It cannot be joined: a background process may keep the
            // terminal open, and on Windows it stays open until the session is dropped.
            std::thread::sleep(Duration::from_millis(80));
            s.output.lock().unwrap().exit = Some(code);
            s.changed.send_replace(());
        });

        self.sessions.lock().unwrap().insert(id, session.clone());
        Ok(session)
    }

    pub fn get(&self, id: u64) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(&id).cloned()
    }

    pub fn list(&self, root: &Path) -> Vec<Info> {
        self.sessions.lock().unwrap().values().filter(|s| s.spawn.root == root).map(|s| s.info()).collect()
    }

    /// What would be lost by ending now: programs, and terminals in which something runs.
    pub fn running(&self) -> Vec<String> {
        self.sessions.lock().unwrap().values().filter(|s| s.busy()).map(|s| s.spawn.title.clone()).collect()
    }

    /// Stops everything, and waits for it: whoever calls is about to end.
    pub fn close_all(&self) {
        let all: Vec<_> = std::mem::take(&mut *self.sessions.lock().unwrap()).into_values().collect();
        all.iter().for_each(|s| s.kill());
        // `kill` forces them after two seconds.
        for _ in 0..50 {
            if all.iter().all(|s| s.exited()) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Stops the session if needed and forgets it.
    pub fn close(&self, id: u64) {
        let session = self.sessions.lock().unwrap().remove(&id);
        if let Some(s) = session {
            s.kill();
        }
    }
}

impl Session {
    pub fn info(&self) -> Info {
        Info {
            id: self.id,
            title: self.spawn.title.clone(),
            command: self.spawn.command.clone().or_else(|| self.spawn.argv.as_ref().map(|a| a.join(" "))),
            cwd: self.spawn.cwd.clone(),
            exit: self.output.lock().unwrap().exit,
        }
    }

    fn push(&self, data: &[u8]) {
        let mut o = self.output.lock().unwrap();
        o.buf.extend(data);
        o.end += data.len() as u64;
        let excess = o.buf.len().saturating_sub(SCROLLBACK);
        o.buf.drain(..excess);
        drop(o);
        self.changed.send_replace(());
    }

    pub fn subscribe(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    /// Up to `max` bytes from `offset`, the offset after them, and the exit code once
    /// everything has been read. A reader that fell too far behind skips ahead.
    pub fn read(&self, offset: u64, max: usize) -> (Vec<u8>, u64, Option<u32>) {
        let o = self.output.lock().unwrap();
        let start = o.end - o.buf.len() as u64;
        let from = offset.clamp(start, o.end);
        let data: Vec<u8> = o.buf.range((from - start) as usize..).take(max).copied().collect();
        let next = from + data.len() as u64;
        (data, next, o.exit.filter(|_| next == o.end))
    }

    /// The last `max` bytes, and the exit code once it has ended.
    pub fn tail(&self, max: usize) -> (Vec<u8>, Option<u32>) {
        let o = self.output.lock().unwrap();
        (o.buf.range(o.buf.len().saturating_sub(max)..).copied().collect(), o.exit)
    }

    pub fn write(&self, data: &[u8]) -> Result<()> {
        let mut w = self.writer.lock().unwrap();
        w.write_all(data)?;
        Ok(w.flush()?)
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let _ = self.master.lock().unwrap().resize(size(cols, rows));
    }

    pub fn exited(&self) -> bool {
        self.output.lock().unwrap().exit.is_some()
    }

    fn busy(&self) -> bool {
        if self.exited() {
            return false;
        }
        // A shell that waits for orders is itself in front; otherwise, it is what it runs.
        #[cfg(unix)]
        if self.spawn.command.is_none() && self.spawn.argv.as_ref().is_none_or(|a| a.is_empty()) {
            let front = self.master.lock().unwrap().process_group_leader();
            return front.is_some_and(|f| Some(f) != self.pid.and_then(|p| i32::try_from(p).ok()));
        }
        true
    }

    /// Asks the whole process group to stop, and forces it two seconds later.
    pub fn kill(self: &Arc<Self>) {
        if self.exited() {
            return;
        }
        #[cfg(unix)]
        if let Some(pid) = self.pid.and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 1) {
            // The child called setsid, so its pid is also its group id.
            unsafe {
                libc::killpg(pid, libc::SIGHUP);
                libc::killpg(pid, libc::SIGTERM);
            }
            let s = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                if !s.exited() {
                    unsafe { libc::killpg(pid, libc::SIGKILL) };
                }
            });
            return;
        }
        let _ = self.killer.lock().unwrap().kill();
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { cols: cols.clamp(2, 1000), rows: rows.clamp(1, 500), pixel_width: 0, pixel_height: 0 }
}

fn pty_error(e: impl std::fmt::Display) -> Error {
    Error::Invalid(format!("No se pudo abrir el terminal: {e}"))
}

/// The user's shell.
#[cfg(unix)]
fn login_shell() -> String {
    std::env::var("SHELL").ok().filter(|s| Path::new(s).is_file()).unwrap_or_else(|| "/bin/sh".into())
}
#[cfg(windows)]
fn login_shell() -> String {
    if which::which("pwsh").is_ok() { "pwsh.exe" } else { "powershell.exe" }.into()
}

#[cfg(unix)]
fn shell_command(command: Option<&str>, _id: u64) -> Result<CommandBuilder> {
    Ok(match command {
        Some(c) if c.trim().is_empty() => return invalid("El comando está vacío"),
        Some(c) => {
            // Always a POSIX shell: `&&` and quoting must not depend on the login shell.
            let mut b = CommandBuilder::new("/bin/sh");
            b.args(["-c", c]);
            b
        }
        None => {
            let mut b = CommandBuilder::new(login_shell());
            if cfg!(target_os = "macos") {
                b.arg("-l"); // what macOS terminals do
            }
            b
        }
    })
}

#[cfg(windows)]
fn shell_command(command: Option<&str>, id: u64) -> Result<CommandBuilder> {
    Ok(match command {
        Some(c) if c.trim().is_empty() => return invalid("El comando está vacío"),
        Some(c) => {
            // cmd.exe re-parses its arguments with its own rules; a batch file avoids that.
            let file = std::env::temp_dir().join(format!("ai-ide-{}-{id}.cmd", std::process::id()));
            std::fs::write(&file, format!("@echo off\r\nchcp 65001 >nul\r\n{c}\r\n"))?;
            let mut b = CommandBuilder::new("cmd.exe");
            b.args(["/D", "/C"]);
            b.arg(file);
            b
        }
        None => CommandBuilder::new(login_shell()),
    })
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    #[test]
    fn starts_without_a_window() {
        let t = Terminals::default();
        let s = t.spawn(Spawn { root: std::env::temp_dir(), command: Some("echo hola".into()), argv: None, env: BTreeMap::new(), cwd: String::new(), title: String::new(), cols: 80, rows: 24 }).unwrap();
        for _ in 0..200 {
            if s.exited() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let out = String::from_utf8_lossy(&s.read(0, usize::MAX).0).into_owned();
        assert!(s.exited() && out.contains("hola"), "{out:?}");
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn spawn(t: &Terminals, command: &str) -> Arc<Session> {
        let root = std::env::temp_dir();
        t.spawn(Spawn { root, command: Some(command.into()), argv: None, env: BTreeMap::new(), cwd: String::new(), title: String::new(), cols: 80, rows: 24 }).unwrap()
    }

    async fn finish(s: &Session) -> (String, u32) {
        let (mut rx, mut all, mut at) = (s.subscribe(), Vec::new(), 0);
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let (d, next, exit) = s.read(at, 1000);
                let idle = d.is_empty();
                all.extend(d);
                at = next;
                if let Some(code) = exit {
                    return (String::from_utf8_lossy(&all).into_owned(), code);
                }
                if idle {
                    rx.changed().await.unwrap();
                }
            }
        })
        .await
        .expect("session did not finish")
    }

    #[tokio::test]
    async fn reports_output_and_exit_code() {
        let t = Terminals::default();
        let (out, code) = finish(&spawn(&t, "echo hola && test -t 1 && exit 7")).await;
        assert_eq!((out.trim(), code), ("hola", 7));
    }

    #[tokio::test]
    async fn accepts_input() {
        let t = Terminals::default();
        let s = spawn(&t, "read x; echo \"<$x>\"");
        s.write(b"abc\r").unwrap();
        assert!(finish(&s).await.0.contains("<abc>"));
    }

    #[tokio::test]
    async fn knows_what_is_running_and_stops_it_all() {
        let t = Terminals::default();
        let done = spawn(&t, "true");
        finish(&done).await;
        assert!(t.running().is_empty());

        let program = t.spawn(Spawn { title: "program".into(), ..shell(Some("trap '' HUP TERM; sleep 300 & wait; sleep 300")) }).unwrap();
        let idle = t.spawn(Spawn { title: "shell".into(), ..shell(None) }).unwrap();
        let settle = async |want: &[&str]| {
            for _ in 0..100 {
                if t.running() == want {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("running: {:?}, and not {want:?}", t.running());
        };
        settle(&["program"]).await;
        idle.write(b"sleep 300\n").unwrap();
        settle(&["program", "shell"]).await;
        idle.write(&[3]).unwrap(); // Ctrl+C
        settle(&["program"]).await;

        t.close_all();
        assert!(program.exited() && idle.exited());
        assert!(t.running().is_empty());
    }

    fn shell(command: Option<&str>) -> Spawn {
        Spawn { root: std::env::temp_dir(), command: command.map(Into::into), argv: None, env: BTreeMap::new(), cwd: String::new(), title: String::new(), cols: 80, rows: 24 }
    }

    #[tokio::test]
    async fn kill_stops_children_too() {
        let t = Terminals::default();
        let s = spawn(&t, "sleep 300 & echo pid=$!; sleep 300");
        let mut rx = s.subscribe();
        while !String::from_utf8_lossy(&s.read(0, 1000).0).contains('\n') {
            rx.changed().await.unwrap();
        }
        s.kill();
        let (out, _) = finish(&s).await;
        let pid: i32 = out.split("pid=").nth(1).unwrap().split_whitespace().next().unwrap().parse().unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let state = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        assert!(state.is_empty() || state.contains(") Z "), "still running: {state}");
    }

    #[tokio::test]
    async fn slow_readers_skip_ahead() {
        let t = Terminals::default();
        let s = spawn(&t, "head -c 3000000 /dev/zero | tr '\\0' x; echo FIN");
        let (_, code) = finish(&s).await;
        assert_eq!(code, 0);
        let (data, next, _) = s.read(0, usize::MAX);
        assert_eq!(data.len(), SCROLLBACK);
        assert!(next >= 3_000_000 && data.ends_with(b"FIN\r\n"));
    }
}
