//! HTTP and WebSocket access to the engine, plus the embedded UI.
//! Used by both the `ai-ide` server and the desktop app.

mod http;
mod agents;
mod api;
mod auth;
mod browser;
mod cli;
mod cloud;
mod desktop;
mod docker;
mod k8s;
mod sockets;

pub use cli::{Cli, Command, ServeArgs};
pub use desktop::wake;

use aide_core::{config::{Config, Settings}, db::Databases, term::Terminals};
use anyhow::Context;
use axum::{
    body::Body,
    extract::Request,
    http::{header, HeaderValue, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Router,
};
use std::{net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket}, sync::Arc};
use tokio::net::TcpListener;

pub struct App {
    pub config: Config,
    pub terminals: Terminals,
    pub databases: Databases,
    pub browser: browser::Slot,
    pub agents: Arc<agents::Hub>,
    pub desktop: desktop::Desktop,
    pub token: String,
    pub addr: SocketAddr,
}

pub type Shared = Arc<App>;

pub struct Options {
    pub host: IpAddr,
    pub port: u16,
    /// Use any free port when the requested one is taken.
    pub any_port: bool,
}

impl Options {
    pub fn from_settings(s: &Settings) -> Self {
        let host = if s.lan { Ipv4Addr::UNSPECIFIED } else { Ipv4Addr::LOCALHOST };
        Self { host: host.into(), port: s.port, any_port: false }
    }
}

/// Binds the port and returns the state and the future that serves requests.
pub async fn bind(
    config: Config,
    opts: Options,
) -> anyhow::Result<(Shared, impl std::future::Future<Output = std::io::Result<()>>)> {
    let mut listener = TcpListener::bind((opts.host, opts.port)).await;
    if listener.is_err() && opts.any_port {
        listener = TcpListener::bind((opts.host, 0)).await;
    }
    let listener = listener.with_context(|| format!("No se puede escuchar en {}:{}", opts.host, opts.port))?;
    let app = Arc::new(App {
        token: config.token()?,
        databases: Databases::new(config.dir()),
        agents: agents::Hub::new(Config::at(config.dir().into())?),
        config,
        terminals: Terminals::default(),
        browser: Default::default(),
        desktop: Default::default(),
        addr: listener.local_addr()?,
    });
    app.agents.belongs_to(&app);
    let router = router(app.clone());
    Ok((app, async move { axum::serve(listener, router).await }))
}

impl App {
    /// Address that opens the IDE already signed in.
    pub fn url(&self) -> String {
        let ip = if self.addr.ip().is_unspecified() { lan_ip() } else { self.addr.ip() };
        format!("http://{}/?token={}", SocketAddr::new(ip, self.addr.port()), self.token)
    }

    /// From this machine.
    pub fn base(&self) -> String {
        let ip = if self.addr.ip().is_unspecified() { Ipv4Addr::LOCALHOST.into() } else { self.addr.ip() };
        format!("http://{}", SocketAddr::new(ip, self.addr.port()))
    }

    pub fn local_url(&self) -> String {
        format!("{}/?token={}", self.base(), self.token)
    }
}

/// The address of the main network interface. Connecting a UDP socket sends nothing.
fn lan_ip() -> IpAddr {
    UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("192.0.2.1:9").and_then(|_| s.local_addr()))
        .map(|a| a.ip())
        .unwrap_or(Ipv4Addr::LOCALHOST.into())
}

fn router(app: Shared) -> Router {
    Router::new()
        .merge(api::routes())
        .route("/api/desktop", post(desktop::hear))
        .route("/ws/term/{id}", any(sockets::terminal))
        .route("/ws/lsp", any(sockets::language_server))
        .route("/ws/dap", any(sockets::debugger))
        .route("/ws/watch", any(sockets::watch))
        .route("/ws/agent", any(agents::follow))
        .route("/ws/agents", any(agents::lives))
        .route("/ws/window", any(agents::ide::window))
        .route("/ws/k8s/watch", any(k8s::watch))
        .route("/ws/cloud/watch", any(cloud::watch))
        .route("/ws/cloud/logs", any(cloud::logs))
        .route("/ws/docker/watch", any(docker::watch))
        .route("/ws/docker/logs", any(docker::logs))
        .route("/ws/k8s/logs", any(k8s::logs))
        .route("/ws/browser/{kind}/{id}", any(browser::socket))
        .route("/devtools/{version}/{*path}", get(browser::devtools))
        .fallback(get(asset))
        .layer(middleware::from_fn_with_state(app.clone(), auth::require))
        .route("/login", post(auth::login))
        .route("/show/{key}", post(desktop::show))
        // Each conversation has its own key, which is all that its agent gets.
        .route("/mcp/{key}", post(agents::ide::serve))
        .layer(tower_http::compression::CompressionLayer::new())
        .layer(middleware::map_response(security_headers))
        .with_state(app)
}

async fn security_headers(mut res: Response) -> Response {
    let h = res.headers_mut();
    h.entry(header::X_FRAME_OPTIONS).or_insert(HeaderValue::from_static("SAMEORIGIN"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    res
}

#[derive(rust_embed::RustEmbed)]
#[folder = "../../ui/dist"]
struct Ui;

async fn asset(req: Request) -> Response {
    let path = req.uri().path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    // Files in assets/ have a content hash in their name.
    let cache = if path.starts_with("assets/") { "private, max-age=31536000, immutable" } else { "no-cache" };
    let head = [(header::CONTENT_TYPE, mime.as_ref()), (header::CACHE_CONTROL, cache)];
    if let Some(file) = Ui::get(path) {
        return (head, body(file.data)).into_response();
    }
    // The UI build leaves large files already compressed, so serving them costs nothing.
    let Some(file) = Ui::get(&format!("{path}.gz")) else { return StatusCode::NOT_FOUND.into_response() };
    let gzip = req.headers().get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("gzip"));
    if gzip {
        return (head, [(header::CONTENT_ENCODING, "gzip")], body(file.data)).into_response();
    }
    let mut plain = Vec::new();
    match std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&*file.data), &mut plain) {
        Ok(_) => (head, plain).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// Embedded files are served from the executable's memory, without copying.
fn body(data: std::borrow::Cow<'static, [u8]>) -> Body {
    match data {
        std::borrow::Cow::Borrowed(b) => Body::from(b),
        std::borrow::Cow::Owned(v) => Body::from(v),
    }
}
