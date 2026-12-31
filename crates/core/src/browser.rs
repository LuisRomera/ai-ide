//! The browser inside the IDE: a real Chrome without a window, on the machine where the IDE runs.
//! The interface draws its pages and controls it with Chrome's own protocol (CDP).

use crate::{invalid, tools, Result};
use serde::Serialize;
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Stdio},
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};

/// Stable release of https://googlechromelabs.github.io/chrome-for-testing/
const CHROME: &str = "159.0.8154.112";

pub(crate) fn download() -> Result<(String, String)> {
    let platform = match (std::env::consts::OS, cfg!(target_arch = "aarch64")) {
        ("linux", false) => "linux64",
        ("linux", true) => "linux-arm64",
        ("macos", false) => "mac-x64",
        ("macos", true) => "mac-arm64",
        // On ARM, Windows runs it emulated.
        ("windows", _) => "win64",
        _ => return invalid("No hay un Chrome para descargar en este sistema"),
    };
    let folder = format!("chrome-headless-shell-{platform}");
    Ok((format!("https://storage.googleapis.com/chrome-for-testing-public/{CHROME}/{platform}/{folder}.zip"), format!("{folder}/")))
}

/// The one the IDE installed, made to run without a window and quicker to start, or the user's.
pub fn find() -> Option<PathBuf> {
    let own = tools::dir().join("chrome").join(if cfg!(windows) { "chrome-headless-shell.exe" } else { "chrome-headless-shell" });
    if own.is_file() { Some(own) } else { on_system() }
}

pub fn on_system() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let apps = ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"];
        let folders = [Some(PathBuf::from("/Applications")), dirs::home_dir().map(|h| h.join("Applications"))];
        return apps.iter().flat_map(|a| folders.iter().flatten().map(move |f| f.join(format!("{a}.app/Contents/MacOS/{a}")))).find(|p| p.is_file());
    }
    if cfg!(windows) {
        let programs = [r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe", r"BraveSoftware\Brave-Browser\Application\brave.exe"];
        let folders: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"].iter().filter_map(std::env::var_os).map(PathBuf::from).collect();
        return programs.iter().flat_map(|p| folders.iter().map(move |f| f.join(p))).find(|p| p.is_file());
    }
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"].iter().find_map(|name| {
        let p = tools::which(name)?;
        // Snaps cannot use the IDE's folders. Ubuntu's `chromium-browser` is a script that opens one.
        let snap = p.starts_with("/snap") || p.canonicalize().is_ok_and(|r| r.ends_with("snap")) || is_snap_script(&p);
        (!snap).then_some(p)
    })
}

fn is_snap_script(p: &Path) -> bool {
    let mut start = Vec::new();
    let _ = fs::File::open(p).and_then(|f| f.take(4096).read_to_end(&mut start));
    start.starts_with(b"#!") && String::from_utf8_lossy(&start).contains("/snap/bin")
}

/// A running Chrome. It ends when this is dropped, or if the IDE dies.
pub struct Browser {
    pub port: u16,
    /// Path of the socket that controls the whole browser.
    pub path: String,
    /// This Linux does not let Chrome isolate the pages from the rest of the machine.
    pub exposed: bool,
    /// Its pictures have twice the pixels, for screens that do too.
    pub fine: bool,
    guard: Mutex<Child>,
    /// Keeps the profile for this Chrome alone.
    _profile: fs::File,
}

enum Failed {
    Sandbox,
    Other(String),
}

impl Browser {
    /// `ide` is this program, which looks after Chrome (see [`guard`]).
    pub fn start(ide: &Path, fine: bool) -> Result<Self> {
        let Some(exe) = find() else { return invalid("Falta el navegador") };
        let (dir, lock) = profile()?;
        let root = is_root();
        let started = match launch(ide, &exe, &dir, fine, root) {
            Err(Failed::Sandbox) if !root => launch(ide, &exe, &dir, fine, true).map(|s| (s, true)),
            other => other.map(|s| (s, root)),
        };
        match started {
            Ok(((guard, port, path), exposed)) => Ok(Self { port, path, exposed, fine, guard: Mutex::new(guard), _profile: lock }),
            Err(Failed::Sandbox) => invalid("Este sistema no deja arrancar el navegador"),
            Err(Failed::Other(why)) => invalid(why),
        }
    }

    /// Waits for it to save its data.
    pub fn stop(&self) {
        if let Ok(mut g) = self.guard.lock() {
            drop(g.stdin.take()); // the guard takes it as the order to end
            let _ = g.wait();
        }
    }

    pub fn alive(&self) -> bool {
        self.guard.lock().is_ok_and(|mut g| matches!(g.try_wait(), Ok(None)))
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(unix)]
fn is_root() -> bool {
    // SAFETY: it only reads the user of this process.
    unsafe { libc::geteuid() == 0 }
}
#[cfg(not(unix))]
fn is_root() -> bool {
    false
}

/// Cookies and storage last between sessions. A second IDE running at once gets another profile.
fn profile() -> Result<(PathBuf, fs::File)> {
    let base = tools::data_dir().join("browser");
    fs::create_dir_all(&base)?;
    for n in 0..50 {
        let lock = fs::OpenOptions::new().create(true).truncate(false).write(true).open(base.join(format!("{n}.lock")))?;
        if lock.try_lock().is_ok() {
            return Ok((base.join(n.to_string()), lock));
        }
    }
    invalid("Hay demasiados navegadores abiertos")
}

fn launch(ide: &Path, exe: &Path, profile: &Path, fine: bool, exposed: bool) -> std::result::Result<(Child, u16, String), Failed> {
    let other = |e: std::io::Error| Failed::Other(format!("No se puede arrancar el navegador: {e}"));
    let mut command = crate::command(ide);
    command.arg("browser").arg("--").arg(exe).args([
        "--headless=new",
        "--remote-debugging-port=0", // only listens on this machine
        "--window-size=1280,800",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-breakpad",
        // The interface decides what is visible; Chrome must not slow down the rest.
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--password-store=basic",
        "--use-mock-keychain",
    ]);
    let mut dir = std::ffi::OsString::from("--user-data-dir=");
    dir.push(profile);
    command.arg(dir);
    if fine {
        command.arg("--force-device-scale-factor=2");
    }
    if exposed {
        command.arg("--no-sandbox");
    }
    command.arg("about:blank").stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut guard = command.spawn().map_err(other)?;

    let (tx, rx) = mpsc::channel();
    let stderr = guard.stderr.take().expect("piped");
    std::thread::spawn(move || {
        // It has to be read to the end, or Chrome would block writing.
        for line in BufReader::new(stderr).split(b'\n').map_while(std::io::Result::ok) {
            let _ = tx.send(String::from_utf8_lossy(&line).trim().to_owned());
        }
    });
    let limit = Instant::now() + Duration::from_secs(30);
    let mut said: Vec<String> = Vec::new();
    loop {
        match rx.recv_timeout(limit.saturating_duration_since(Instant::now())) {
            Ok(line) => {
                if let Some((port, path)) = line.strip_prefix("DevTools listening on ws://").and_then(address) {
                    return Ok((guard, port, path));
                }
                if !line.is_empty() {
                    said.push(line);
                }
            }
            Err(e) => {
                drop(guard.stdin.take());
                let _ = guard.wait();
                if said.iter().any(|l| l.contains("No usable sandbox") || l.contains("sandbox_host_linux") || l.contains("credentials.cc")) {
                    return Err(Failed::Sandbox);
                }
                if let Some(l) = said.iter().find(|l| l.contains("shared libraries")) {
                    return Err(Failed::Other(format!("Al sistema le faltan librerías que necesita Chrome. Instálalas con el gestor de paquetes. {l}")));
                }
                let why = said.last().map_or(String::new(), |l| format!(": {l}"));
                return Err(Failed::Other(if e == mpsc::RecvTimeoutError::Timeout { "El navegador no responde".into() } else { format!("El navegador terminó al arrancar{why}") }));
            }
        }
    }
}

/// `127.0.0.1:4321/devtools/browser/…`
fn address(s: &str) -> Option<(u16, String)> {
    let (host, path) = s.split_once('/')?;
    Some((host.rsplit(':').next()?.parse().ok()?, format!("/{path}")))
}

/// Runs a program until it ends or the standard input closes, which also happens when the IDE
/// dies in any way. Without it, an IDE that is killed would leave its Chrome running.
pub fn guard(argv: &[String]) -> Result<i32> {
    let Some((exe, args)) = argv.split_first() else { return invalid("Falta el programa") };
    let mut child = crate::command(exe).args(args).stdin(Stdio::null()).stdout(Stdio::null()).spawn()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        let _ = tx.send(());
    });
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status.code().unwrap_or(1));
        }
        if rx.recv_timeout(Duration::from_millis(200)).is_ok() {
            // First politely, so that it saves cookies and storage.
            #[cfg(unix)]
            // SAFETY: the child has not been waited for, so its pid is still its own.
            unsafe {
                libc::kill(child.id() as i32, libc::SIGTERM);
            }
            #[cfg(unix)]
            for _ in 0..40 {
                if child.try_wait()?.is_some() {
                    return Ok(0);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
            let _ = child.wait();
            return Ok(0);
        }
    }
}

/// Whether something on this machine listens at a port.
pub fn listening(port: u16) -> bool {
    let at = |ip: std::net::IpAddr| TcpStream::connect_timeout(&SocketAddr::new(ip, port), Duration::from_millis(200)).is_ok();
    at(std::net::Ipv4Addr::LOCALHOST.into()) || at(std::net::Ipv6Addr::LOCALHOST.into())
}

/// Usual ports of development servers with something listening on this machine.
pub fn servers(except: u16) -> Vec<u16> {
    const PORTS: [u16; 14] = [5173, 5174, 3000, 3001, 4200, 4321, 8080, 8000, 1234, 5000, 8081, 4173, 8888, 9000];
    std::thread::scope(|s| {
        let all: Vec<_> = PORTS.iter().filter(|&&p| p != except).map(|&p| (p, s.spawn(move || listening(p)))).collect();
        all.into_iter().filter_map(|(p, t)| t.join().unwrap_or(false).then_some(p)).collect()
    })
}

#[derive(Debug, Serialize, PartialEq)]
pub struct WebRoot {
    pub dir: String,
    /// The files that the page loads are there; otherwise it is a guess.
    pub sure: bool,
}

/// The folder a web server takes its files from, so that `/src/main.ts` in a page is found in the
/// project. `paths` are those of the scripts and styles that the page loads.
pub fn web_root(root: &Path, paths: &[String]) -> WebRoot {
    let mut dirs: Vec<PathBuf> = ignore::WalkBuilder::new(root)
        .max_depth(Some(5))
        .filter_entry(|e| e.file_name() != "node_modules")
        .build()
        .flatten()
        .filter(|e| e.file_name() == "package.json" || e.file_name() == "index.html")
        .filter_map(|e| Some(e.path().parent()?.to_path_buf()))
        .collect();
    dirs.sort_by_key(|d| (d.components().count(), d.clone()));
    dirs.dedup();
    let found = |d: &Path| paths.iter().filter(|p| crate::resolve(d, p.trim_start_matches('/')).is_ok_and(|f| f.is_file())).count();
    let shown = |d: &Path, sure: bool| WebRoot { dir: d.to_string_lossy().into_owned(), sure };
    let best = std::iter::once(root).chain(dirs.iter().map(PathBuf::as_path)).map(|d| (found(d), d)).reduce(|a, b| if b.0 > a.0 { b } else { a });
    if let Some((n, d)) = best.filter(|b| b.0 > 0) {
        return shown(d, n > 0);
    }
    // Bundled code says nothing about the folder. The one with a page and a package, or either.
    let has = |d: &Path, f: &str| d.join(f).is_file();
    let guess = dirs.iter().find(|d| has(d, "package.json") && (has(d, "index.html") || has(d, "public/index.html") || has(d, "src/index.html")));
    shown(guess.or(dirs.iter().find(|d| has(d, "package.json"))).map_or(root, |d| d), false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_folder_of_the_site() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        for f in ["package.json", "api/package.json", "apps/web/package.json", "apps/web/index.html", "apps/web/src/main.ts", "node_modules/x/package.json", "node_modules/x/src/main.ts"] {
            fs::create_dir_all(r.join(f).parent().unwrap()).unwrap();
            fs::write(r.join(f), "").unwrap();
        }
        let dir = |d: &str| r.join(d).components().collect::<std::path::PathBuf>().to_string_lossy().into_owned();
        assert_eq!(web_root(r, &["/src/main.ts".into(), "/@vite/client".into()]), WebRoot { dir: dir("apps/web"), sure: true });
        assert_eq!(web_root(r, &["/bundle.js".into(), "/../../etc/passwd".into()]), WebRoot { dir: dir("apps/web"), sure: false });
        fs::remove_file(r.join("apps/web/index.html")).unwrap();
        assert_eq!(web_root(r, &[]).dir, r.to_string_lossy());
    }

    #[test]
    fn reads_the_address() {
        assert_eq!(address("127.0.0.1:4321/devtools/browser/a-b"), Some((4321, "/devtools/browser/a-b".into())));
        assert_eq!(address("nothing"), None);
    }
}
