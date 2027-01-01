use crate::{bind, Options};
use aide_core::config::Config;
use clap::{Args, Parser, Subcommand};
use std::net::{IpAddr, Ipv4Addr};

#[derive(Parser)]
#[command(name = "ai-ide", version, about = "IDE rápido para cualquier lenguaje, en el escritorio o en el navegador")]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Subcommand)]
pub enum Command {
    /// Arranca el IDE como servidor, para usarlo desde un navegador
    Serve(ServeArgs),
    /// Muestra la dirección de acceso, con el token incluido
    Url,
    /// Lista las herramientas de lenguaje disponibles
    Tools,
    /// Instala una herramienta de lenguaje: servidor, depurador o JDK
    Install { tool: String },
    /// Descarga el conector de una base de datos
    #[command(hide = true)]
    InstallDriver { driver: String, #[arg(default_value = "")] artifacts: String },
    /// Lets an agent use the IDE that has started it
    #[command(hide = true)]
    AgentTools,
    /// Runs the IDE's browser, and ends it when the IDE ends
    #[command(hide = true)]
    Browser { #[arg(last = true)] argv: Vec<String> },
}

#[derive(Args, Default)]
pub struct ServeArgs {
    /// Acepta conexiones de otros equipos de la red
    #[arg(long)]
    pub lan: bool,
    /// Dirección concreta en la que escuchar
    #[arg(long, conflicts_with = "lan")]
    pub host: Option<IpAddr>,
    #[arg(long)]
    pub port: Option<u16>,
}

impl ServeArgs {
    pub fn options(&self, config: &Config) -> Options {
        let mut o = Options::from_settings(&config.settings());
        if self.lan {
            o.host = Ipv4Addr::UNSPECIFIED.into();
        }
        o.host = self.host.unwrap_or(o.host);
        o.port = self.port.unwrap_or(o.port);
        o
    }
}

impl Command {
    /// Runs until it is stopped. Needs a Tokio runtime.
    pub async fn run(self) -> anyhow::Result<()> {
        let config = Config::load()?;
        // Written by the running server, so `url` is right whatever flags it was given.
        let url_file = config.dir().join("server-url");
        match self {
            Command::Url => match std::fs::read_to_string(&url_file) {
                Ok(url) => println!("{url}"),
                Err(_) => anyhow::bail!("El servidor no está en marcha. Arráncalo con: ai-ide serve"),
            },
            Command::AgentTools => crate::agents::ide::bridge().await?,
            Command::Tools => {
                for t in aide_core::tools::list() {
                    let state = if t.installed { "instalada" } else if t.on_system { "en el sistema" } else { "" };
                    println!("{:<14} {:<13} {}: {}", t.id, state, t.name, t.gives);
                }
            }
            Command::Install { tool } => tokio::task::block_in_place(|| aide_core::tools::install(&tool))?,
            Command::InstallDriver { driver, artifacts } => tokio::task::block_in_place(|| aide_core::db::install(&driver, &artifacts))?,
            Command::Browser { argv } => std::process::exit(tokio::task::block_in_place(|| aide_core::browser::guard(&argv))?),
            Command::Serve(args) => {
                let (app, serve) = bind(config, args.options(&Config::load()?)).await?;
                write_private(&url_file, &app.url())?;
                println!("AI IDE en marcha:\n  {}", app.url());
                println!("Quien tenga esta dirección puede ejecutar programas como tu usuario.");
                let result = tokio::select! {
                    r = serve => r,
                    _ = stop_signal() => Ok(()),
                };
                let _ = std::fs::remove_file(&url_file);
                result?;
            }
        }
        Ok(())
    }
}

fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    std::io::Write::write_all(&mut o.open(path)?, text.as_bytes())
}

async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = term.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
