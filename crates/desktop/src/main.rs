//! Desktop app: the same server as `ai-ide serve`, plus a native window onto it.
//! While it is open, the IDE can also be used from a browser.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use aide_core::config::Config;
use aide_server::{bind, Cli, Options};
use clap::Parser;
use tauri::{webview::NewWindowResponse, WebviewUrl, WebviewWindowBuilder};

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
    let origin = url.origin();

    tauri::Builder::default()
        .setup(move |tauri| {
            WebviewWindowBuilder::new(tauri, "main", WebviewUrl::External(url.clone()))
                .title("AI IDE")
                .inner_size(1360.0, 860.0)
                .min_inner_size(640.0, 400.0)
                // The window is only for the IDE; it never shows another site.
                .on_navigation(move |to| to.origin() == origin)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_document_title_changed(|window, title| {
                    let _ = window.set_title(&title);
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())?;
    runtime.shutdown_background();
    Ok(())
}
