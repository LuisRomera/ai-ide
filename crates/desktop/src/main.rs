//! Desktop app: the same server as `ai-ide serve`, plus a native window onto it.
//! While it is open, the IDE can also be used from a browser.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use aide_core::config::Config;
use aide_server::{bind, wake, Cli, Options, Shared};
use clap::Parser;
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem},
    utils::config::BackgroundThrottlingPolicy,
    webview::NewWindowResponse,
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

/// A window onto the IDE. From it, others can be opened with a project or a file.
fn window(app: &AppHandle, label: &str, url: tauri::Url, size: (f64, f64)) -> tauri::Result<()> {
    static OPENED: AtomicU32 = AtomicU32::new(0);
    let origin = url.origin();
    let inside = origin.clone();
    let handle = app.clone();
    let own = label.to_owned();
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("AI IDE")
        .inner_size(size.0, size.1)
        .min_inner_size(640.0, 400.0)
        .initialization_script("window.aideDesktop = true")
        // What the page is doing goes on while the window is hidden.
        .background_throttling(BackgroundThrottlingPolicy::Throttle)
        // Otherwise the page is not told of what is dragged over it.
        .disable_drag_drop_handler()
        // The window is only for the IDE; it never shows another site.
        .on_navigation(move |to| to.scheme() == "about" || to.origin() == inside)
        .on_new_window(move |to, _| {
            if to.origin() == origin {
                let (handle, own) = (handle.clone(), own.clone());
                // Windows cannot be made while the engine waits for this answer.
                std::thread::spawn(move || {
                    // Not a page, but the order to fill the screen or stop doing it.
                    if to.query() == Some("fullscreen") {
                        if let Some(w) = handle.get_webview_window(&own) {
                            let _ = w.set_fullscreen(!w.is_fullscreen().unwrap_or(false));
                        }
                        return;
                    }
                    let label = format!("window-{}", OPENED.fetch_add(1, Ordering::Relaxed));
                    if let Err(e) = window(&handle, &label, to, (1040.0, 780.0)) {
                        eprintln!("No se pudo abrir la ventana: {e}");
                    }
                });
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .build()?;
    Ok(())
}

/// How long a page has to say that it has understood. Closing again after it ends the app, so
/// that a page that does not work cannot keep it open.
const PATIENCE: Duration = Duration::from_secs(2);

/// The end of the app. It has the server inside, and with it all that is running, so the page
/// asks first. Its part is in `ui/src/closing.ts`.
struct Ending {
    server: Shared,
    /// Since when a page has been asked without a sign of it.
    asked: Mutex<Option<Instant>>,
    /// Windows that are saving what they have, before ending.
    leaving: Mutex<HashSet<String>>,
}

impl Ending {
    /// The user wants to end, from this window.
    fn ask(&self, window: &WebviewWindow) {
        let mut asked = self.asked.lock().unwrap();
        match *asked {
            Some(since) if since.elapsed() < PATIENCE => return,
            Some(_) => return window.app_handle().exit(0),
            None => *asked = Some(Instant::now()),
        }
        let running = self.server.running();
        // A page that has not loaded has nothing to save.
        let unloaded = if running.is_empty() { "fetch('/api/desktop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{\"window\":\"\",\"says\":\"quit\"}' })" } else { "0" };
        let running = serde_json::to_string(&running).unwrap_or_else(|_| "{}".into());
        let _ = window.eval(format!("window.ideClosing ? window.ideClosing({:?}, {running}) : {unloaded}", window.label()));
    }

    /// What a window says. Runs in the main thread.
    fn hear(&self, app: &AppHandle, window: &str, says: &str) {
        *self.asked.lock().unwrap() = None;
        match says {
            "hide" => self.hide(app),
            "show" => self.show(app),
            "quit" => {
                let others: Vec<_> = app.webview_windows().into_values().filter(|w| w.label() != window).collect();
                *self.leaving.lock().unwrap() = others.iter().map(|w| w.label().to_owned()).collect();
                for w in &others {
                    let _ = w.eval(format!("window.ideLeaving?.({:?})", w.label()));
                }
                if others.is_empty() {
                    app.exit(0);
                } else {
                    // If one of them does not answer, asking to end again is enough.
                    *self.asked.lock().unwrap() = Some(Instant::now());
                }
            }
            "left" => {
                let mut leaving = self.leaving.lock().unwrap();
                if leaving.remove(window) && leaving.is_empty() {
                    app.exit(0);
                }
            }
            "stay" => self.leaving.lock().unwrap().clear(),
            _ => {} // only that it has understood
        }
    }

    fn hide(&self, app: &AppHandle) {
        if let Err(e) = self.server.to_background() {
            // Nobody could call it back.
            return eprintln!("No se puede dejar en segundo plano: {e}");
        }
        for w in app.webview_windows().into_values() {
            if cfg!(target_os = "macos") && w.is_fullscreen().unwrap_or(false) {
                // Hidden while it fills the screen, it would leave its space black.
                let _ = w.set_fullscreen(false);
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(1));
                    let _ = w.hide();
                });
            } else {
                let _ = w.hide();
            }
        }
    }

    fn show(&self, app: &AppHandle) {
        self.server.to_foreground();
        for w in app.webview_windows().into_values() {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }
}

/// The usual menu of a Mac, except that ending also asks.
fn mac_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    if let Some(own) = menu.items()?.first().and_then(|m| m.as_submenu()) {
        let last = own.items()?.len().saturating_sub(1);
        own.remove_at(last)?;
        own.append(&MenuItem::with_id(app, "quit", format!("Quit {}", app.package_info().name), true, Some("Cmd+Q"))?)?;
    }
    Ok(menu)
}

fn main() -> anyhow::Result<()> {
    #[cfg(windows)]
    unsafe {
        // Shows output when started from a console; harmless otherwise.
        use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
    let cli = Cli::parse();
    aide_core::extend_path();
    let runtime = tokio::runtime::Runtime::new()?;

    // `ai-ide-desktop serve` works too, so installing the app is enough for both modes.
    if let Some(command) = cli.command {
        let result = runtime.block_on(command.run());
        runtime.shutdown_background();
        return result;
    }

    let config = Config::load()?;
    #[cfg(windows)]
    unsafe {
        // Only the program that has just been opened may put a window in front, or let another.
        use windows_sys::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};
        AllowSetForegroundWindow(ASFW_ANY);
    }
    if wake(&config) {
        return Ok(());
    }
    let mut options = Options::from_settings(&config.settings());
    options.any_port = true; // another copy, or a server, may already be running
    let (server, serve) = runtime.block_on(bind(config, options))?;
    runtime.spawn(serve);
    let url: tauri::Url = server.local_url().parse()?;

    let mut builder = tauri::Builder::default()
        .manage(Ending { server: server.clone(), asked: Mutex::default(), leaving: Mutex::default() })
        .on_menu_event(|app, event| {
            let windows = app.webview_windows();
            let front = windows.values().find(|w| w.is_focused().unwrap_or(false)).or_else(|| windows.values().next());
            if event.id() == "quit" {
                match front {
                    Some(w) => {
                        // It may be hidden, and it is going to ask.
                        app.state::<Ending>().show(app);
                        let _ = w.set_focus();
                        app.state::<Ending>().ask(w);
                    }
                    None => app.exit(0),
                }
            }
        })
        .setup(move |tauri| {
            let handle = tauri.handle().clone();
            server.on_window(move |window, says| {
                let (app, window, says) = (handle.clone(), window.to_owned(), says.to_owned());
                let _ = handle.run_on_main_thread(move || app.state::<Ending>().hear(&app, &window, &says));
            });
            Ok(window(tauri.handle(), "main", url.clone(), (1360.0, 860.0))?)
        });
    if cfg!(target_os = "macos") {
        builder = builder.menu(mac_menu);
    }
    builder.build(tauri::generate_context!())?.run(|app, event| match event {
        // The others can be closed: the app goes on, and all that it runs.
        RunEvent::WindowEvent { label, event: WindowEvent::CloseRequested { api, .. }, .. } => {
            let windows = app.webview_windows();
            if let (1, Some(w)) = (windows.len(), windows.get(&label)) {
                api.prevent_close();
                app.state::<Ending>().ask(w);
            }
        }
        // Its icon was pressed, or it was opened again.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { has_visible_windows: false, .. } => app.state::<Ending>().show(app),
        RunEvent::Exit => {
            let server = &app.state::<Ending>().server;
            server.to_foreground();
            server.terminals.close_all();
        }
        _ => {}
    });
    runtime.shutdown_background();
    Ok(())
}
