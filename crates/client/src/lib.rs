//! Talks to an IDE server: the one inside the app, or that of another machine. Nothing here draws.
//!
//! Everything runs on the given tokio runtime, and what is returned can be awaited from any other executor.

pub mod lsp;
pub mod paths;
pub mod term;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Method, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{future::Future, sync::Arc, time::Duration};
use tokio::{runtime::Handle, sync::mpsc};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message};

/// As much as the server sends in one message.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;

#[derive(Clone)]
pub struct Server(Arc<Inner>);
struct Inner {
    /// Without a final slash.
    base: String,
    token: String,
    http: reqwest::Client,
    runtime: Handle,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
}

#[derive(Debug, Deserialize)]
pub struct FileContent {
    pub content: String,
    /// Given back when saving, so as not to overwrite what others wrote meanwhile.
    pub version: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Info {
    pub version: String,
    /// Of the machine with the server, as Rust names it.
    pub os: String,
    pub home: String,
    #[serde(default)]
    pub recent: Vec<String>,
}

/// The address of a server and its token, from what the user writes: `192.168.1.5:7117`, or the whole address
/// that the server prints, which carries the token.
pub fn address(given: &str) -> Result<(String, Option<String>)> {
    let given = given.trim();
    let whole = if given.contains("://") { given.to_owned() } else { format!("http://{given}") };
    let url = Url::parse(&whole).with_context(|| format!("La dirección no es correcta: {given}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        bail!("La dirección no es correcta: {given}");
    }
    let token = url.query_pairs().find(|(k, _)| k == "token").map(|(_, v)| v.into_owned());
    Ok((url.origin().ascii_serialization(), token))
}

impl Server {
    pub fn new(given: &str, token: Option<&str>, runtime: Handle) -> Result<Self> {
        let (base, inside) = address(given)?;
        let token = token.map(|t| t.trim().to_owned()).or(inside).unwrap_or_default();
        let mut http = reqwest::Client::builder().connect_timeout(Duration::from_secs(10));
        // A proxy knows nothing of this machine.
        if ["://127.0.0.1", "://localhost", "://[::1]"].iter().any(|l| base.contains(l)) {
            http = http.no_proxy();
        }
        Ok(Self(Arc::new(Inner { base, token, http: http.build()?, runtime })))
    }

    pub fn address(&self) -> &str {
        &self.0.base
    }

    /// Runs something where the network is, whoever waits for it.
    pub async fn run<T: Send + 'static>(&self, work: impl Future<Output = Result<T>> + Send + 'static) -> Result<T> {
        self.0.runtime.spawn(work).await.map_err(|e| anyhow!("{e}"))?
    }

    pub async fn ask<T: DeserializeOwned + Send + 'static>(&self, method: Method, path: &str, query: &[(&str, &str)], body: Option<Value>) -> Result<T> {
        let mut url = Url::parse(&format!("{}{path}", self.0.base))?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        let mut request = self.0.http.request(method, url).bearer_auth(&self.0.token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        self.run(async move {
            let response = request.send().await.map_err(|e| anyhow!("Sin conexión con el servidor: {}", e.without_url()))?;
            let status = response.status();
            if status == StatusCode::UNAUTHORIZED {
                bail!("El token no es correcto.");
            }
            let bytes = response.bytes().await?;
            if !status.is_success() {
                let said = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["error"].as_str().map(str::to_owned));
                bail!("{}", said.unwrap_or_else(|| format!("Error {}", status.as_u16())));
            }
            Ok(serde_json::from_slice(&bytes)?)
        })
        .await
    }

    pub async fn info(&self) -> Result<Info> {
        self.ask(Method::GET, "/api/info", &[], None).await
    }

    pub async fn open(&self, path: &str) -> Result<Project> {
        #[derive(Deserialize)]
        struct Opened {
            root: String,
            name: String,
        }
        let o: Opened = self.ask(Method::POST, "/api/open", &[], Some(json!({ "path": path, "create": false }))).await?;
        Ok(Project { server: self.clone(), root: o.root, name: o.name })
    }

    /// Opens a socket. It closes when `Socket` is dropped.
    pub async fn socket(&self, path: &str, query: &[(&str, &str)]) -> Result<Socket> {
        let mut url = Url::parse(&format!("{}{path}", self.0.base.replacen("http", "ws", 1)))?;
        url.query_pairs_mut().extend_pairs(query);
        let mut request = url.as_str().into_client_request()?;
        request.headers_mut().insert("Authorization", format!("Bearer {}", self.0.token).parse()?);
        self.run(async move {
            let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
            let (socket, _) = tokio_tungstenite::connect_async_with_config(request, Some(config), true).await?;
            let (mut sink, mut stream) = socket.split();
            let (to, mut outgoing) = mpsc::unbounded_channel::<String>();
            let (arrived, from) = mpsc::unbounded_channel();
            let sending = tokio::spawn(async move {
                while let Some(text) = outgoing.recv().await {
                    if sink.send(Message::Text(text.into())).await.is_err() {
                        return;
                    }
                }
                let _ = sink.close().await;
            });
            tokio::spawn(async move {
                loop {
                    let message = tokio::select! {
                        m = stream.next() => m,
                        _ = arrived.closed() => break,
                    };
                    let got = match message {
                        Some(Ok(Message::Text(t))) => Received::Text(t.as_str().to_owned()),
                        Some(Ok(Message::Binary(b))) => Received::Bytes(b.into()),
                        Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                        Some(Ok(_)) => continue,
                    };
                    if arrived.send(got).is_err() {
                        break;
                    }
                }
                sending.abort();
            });
            Ok(Socket { to, from })
        })
        .await
    }
}

pub enum Received {
    Text(String),
    Bytes(Vec<u8>),
}

pub struct Socket {
    pub to: mpsc::UnboundedSender<String>,
    /// Ends when the connection does.
    pub from: mpsc::UnboundedReceiver<Received>,
}

/// An open project. Paths are relative to its root, with `/`, as the server gives them.
#[derive(Clone)]
pub struct Project {
    pub server: Server,
    pub root: String,
    pub name: String,
}

impl Project {
    pub async fn tree(&self, path: &str) -> Result<Vec<Entry>> {
        self.server.ask(Method::GET, "/api/tree", &[("root", &self.root), ("path", path)], None).await
    }

    pub async fn read(&self, path: &str) -> Result<FileContent> {
        self.server.ask(Method::GET, "/api/file", &[("root", &self.root), ("path", path)], None).await
    }

    /// Gives the new version. Fails if the file is no longer at `version`.
    pub async fn write(&self, path: &str, content: &str, version: Option<&str>) -> Result<String> {
        let body = json!({ "root": self.root, "path": path, "content": content, "version": version });
        self.server.ask(Method::PUT, "/api/file", &[], Some(body)).await
    }

    /// What git prints.
    pub async fn git(&self, args: &[&str]) -> Result<String> {
        let body = json!({ "op": "run", "root": self.root, "args": args });
        self.server.ask(Method::POST, "/api/git", &[], Some(body)).await
    }

    /// The whole path of a file, as the machine with the server writes it.
    pub fn absolute(&self, path: &str) -> String {
        paths::join(&self.root, path)
    }

    /// A file that may be outside, such as the code of a library: where it is, and its name there.
    pub fn beside(&self, path: &str) -> Option<(Project, String)> {
        if let Some(inside) = self.relative(path) {
            return Some((self.clone(), inside));
        }
        let (folder, name) = path.rsplit_once(['/', '\\'])?;
        Some((Project { root: if folder.is_empty() { "/".into() } else { folder.into() }, ..self.clone() }, name.into()))
    }

    /// The path inside the project of a whole one.
    pub fn relative(&self, path: &str) -> Option<String> {
        paths::inside(&self.root, path)
    }
}
