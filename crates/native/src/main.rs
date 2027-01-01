//! The desktop app drawn by itself, without a web view. It has the same server inside as the others and talks to it as
//! to any other, so connecting to another machine is no different.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod code;
mod languages;
mod terminal;
mod workspace;

use aide_client::Server;
use aide_core::config::Config;
use aide_server::{bind, Options};
use clap::Parser;
use gpui_kit::{component::{set_locale, Theme, ThemeMode}, *};
use std::path::PathBuf;
use workspace::Workspace;

#[derive(Parser)]
struct Args {
    /// Carpeta que se abre: de este equipo, o del servidor con --connect.
    folder: Option<PathBuf>,
    /// Dirección de un servidor de AI IDE en otro equipo.
    #[arg(long, value_name = "DIRECCIÓN")]
    connect: Option<String>,
    /// Token de ese servidor. Mejor en la variable AI_IDE_TOKEN, que otros usuarios del equipo no ven.
    #[arg(long, value_name = "TOKEN", requires = "connect")]
    token: Option<String>,
}

fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    aide_core::extend_path();
    let runtime = tokio::runtime::Runtime::new()?;
    let config = Config::load()?;
    let mut options = Options::from_settings(&config.settings());
    options.any_port = true; // another copy, or a server, may already be running
    let (server, serve) = runtime.block_on(bind(config, options))?;
    runtime.spawn(serve);
    let own = Server::new(&server.local_url(), None, runtime.handle().clone())?;
    let token = args.token.or_else(|| std::env::var("AI_IDE_TOKEN").ok());
    let other = args.connect.map(|a| Server::new(&a, token.as_deref(), runtime.handle().clone())).transpose()?;
    let folder = match args.folder {
        // It is of the other machine, so it is left as it is.
        Some(f) if other.is_some() => Some(f),
        Some(f) => Some(std::path::absolute(f)?),
        None => other.as_ref().map(|_| PathBuf::new()),
    };

    let handle = runtime.handle().clone();
    application().with_assets(assets::Assets).run(move |cx| {
        init(cx);
        set_locale("es");
        Theme::change(ThemeMode::Dark, None, cx);
        workspace::bind_keys(cx);
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, size(px(1360.), px(860.)), cx))),
            titlebar: Some(TitlebarOptions { title: Some("AI IDE".into()), ..Default::default() }),
            app_id: Some("ai-ide".into()),
            ..Default::default()
        };
        open_window(options, cx, move |window, cx| {
            cx.new(|cx| {
                let mut w = Workspace::new(handle, own, window, cx);
                if let Some(f) = folder {
                    w.open_project(other, f.to_string_lossy().into_owned(), window, cx);
                }
                w
            })
        })
        .detach_and_log_err(cx);
        cx.activate(true);
    });
    server.terminals.close_all();
    runtime.shutdown_background();
    Ok(())
}
