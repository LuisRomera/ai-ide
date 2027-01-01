//! Desktop app: the same server as `ai-ide serve`, plus a native window onto it.
//! While it is open, the IDE can also be used from a browser.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use aide_core::config::Config;
use aide_server::{bind, Cli, Options};
use clap::Parser;
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{webview::NewWindowResponse, Manager, WebviewUrl, WebviewWindowBuilder};

/// A window onto the IDE. From it, others can be opened with a project or a file.
fn window(app: &tauri::AppHandle, label: &str, url: tauri::Url, size: (f64, f64)) -> tauri::Result<()> {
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
    let mut options = Options::from_settings(&config.settings());
    options.any_port = true; // another copy, or a server, may already be running
    let (app, serve) = runtime.block_on(bind(config, options))?;
    runtime.spawn(serve);
    let url: tauri::Url = app.local_url().parse()?;

    tauri::Builder::default()
        .setup(move |tauri| Ok(window(tauri.handle(), "main", url.clone(), (1360.0, 860.0))?))
        .run(tauri::generate_context!())?;
    runtime.shutdown_background();
    Ok(())
}
