//! A language server, through the IDE server that starts it.
//!
//! Positions here are those of the protocol: lines from 0 and columns in UTF-16 units.

use crate::{paths, Project, Received};
use anyhow::{anyhow, bail, Result};
use lsp_types::{Diagnostic, TextDocumentContentChangeEvent, WorkspaceEdit};
use reqwest::Method;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::sync::{mpsc, oneshot};

/// What the IDE server knows about the language server of a language.
#[derive(Clone, Debug, Deserialize)]
pub struct Found {
    /// Nothing when none is installed.
    pub command: Option<Vec<String>>,
    pub install: Option<String>,
    /// What the IDE can install to have it.
    pub tool: Option<String>,
    pub init: Value,
    pub settings: Value,
    pub folders: Vec<Folder>,
    /// All those it is for.
    pub languages: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Folder {
    pub path: String,
    pub settings: Value,
}

pub enum Event {
    Diagnostics { uri: String, found: Vec<Diagnostic> },
    /// What it is doing, or nothing.
    Busy(Option<String>),
    /// It wants to change files. The answer is whether it was done.
    Edit(WorkspaceEdit, oneshot::Sender<bool>),
    Closed,
}

type Waiting = Mutex<HashMap<i64, oneshot::Sender<Result<Value>>>>;

pub struct Lsp {
    pub name: String,
    pub languages: Vec<String>,
    project: Project,
    found: Found,
    to: mpsc::UnboundedSender<String>,
    next: AtomicI64,
    waiting: Waiting,
    capabilities: OnceLock<Value>,
}

impl Project {
    pub async fn language_server(&self, language: &str) -> Result<Found> {
        self.server.ask(Method::GET, "/api/lsp", &[("root", &self.root), ("language", language)], None).await
    }
}

/// Cancels a request when nobody waits for it any more.
struct Cancel<'a>(&'a Lsp, i64);
impl Drop for Cancel<'_> {
    fn drop(&mut self) {
        if self.0.waiting.lock().unwrap().remove(&self.1).is_some() {
            self.0.notify("$/cancelRequest", json!({ "id": self.1 }));
        }
    }
}

impl Lsp {
    /// Starts it, and waits until it can be asked.
    pub async fn start(project: &Project, language: &str, found: Found) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<Event>)> {
        let Some(command) = &found.command else { bail!("No hay servidor de lenguaje") };
        let program = command[0].rsplit(['/', '\\']).next().unwrap_or_default();
        let name = program.trim_end_matches(".exe").trim_end_matches(".cmd").to_owned();
        let mut socket = project.server.socket("/ws/lsp", &[("root", &project.root), ("language", language)]).await?;
        let (events, received) = mpsc::unbounded_channel();
        let lsp = Arc::new(Self {
            name,
            languages: found.languages.clone(),
            project: project.clone(),
            found,
            to: socket.to.clone(),
            next: AtomicI64::new(1),
            waiting: Mutex::default(),
            capabilities: OnceLock::new(),
        });
        let reader = Arc::downgrade(&lsp);
        project
            .server
            .run(async move {
                tokio::spawn(async move {
                    let mut progress = BTreeMap::new();
                    loop {
                        let got = tokio::select! {
                            got = socket.from.recv() => got,
                            _ = events.closed() => break,
                        };
                        let Some(Received::Text(text)) = got else { break };
                        let Some(lsp) = reader.upgrade() else { break };
                        if let Ok(message) = serde_json::from_str(&text) {
                            lsp.receive(message, &events, &mut progress);
                        }
                    }
                    if let Some(lsp) = reader.upgrade() {
                        lsp.waiting.lock().unwrap().clear();
                    }
                    let _ = events.send(Event::Closed);
                });
                Ok(())
            })
            .await?;
        lsp.initialize().await?;
        Ok((lsp, received))
    }

    fn send(&self, mut message: Value) {
        message["jsonrpc"] = "2.0".into();
        let _ = self.to.send(message.to_string());
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.send(json!({ "method": method, "params": params }));
    }

    pub async fn request<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (answer, answered) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id, answer);
        let _cancel = Cancel(self, id);
        self.send(json!({ "id": id, "method": method, "params": params }));
        let result = answered.await.map_err(|_| anyhow!("{} no está en marcha", self.name))??;
        Ok(serde_json::from_value(result)?)
    }

    /// Something about a place of a file.
    pub async fn at<T: DeserializeOwned>(&self, method: &str, uri: &str, (line, character): (u32, u32), extra: Value) -> Result<T> {
        let mut params = json!({ "textDocument": { "uri": uri }, "position": { "line": line, "character": character } });
        if let (Value::Object(p), Value::Object(e)) = (&mut params, extra) {
            p.extend(e);
        }
        self.request(method, params).await
    }

    pub fn can(&self, what: &str) -> bool {
        self.capabilities.get().is_some_and(|c| !matches!(c[what], Value::Null | Value::Bool(false)))
    }

    /// Characters that ask for suggestions.
    pub fn triggers(&self) -> Vec<String> {
        let list = self.capabilities.get().map(|c| &c["completionProvider"]["triggerCharacters"]);
        list.and_then(|l| serde_json::from_value(l.clone()).ok()).unwrap_or_default()
    }

    /// Whether it takes only what changed, instead of the whole text each time.
    pub fn incremental(&self) -> bool {
        let Some(sync) = self.capabilities.get().map(|c| &c["textDocumentSync"]) else { return false };
        sync.as_i64().or_else(|| sync["change"].as_i64()) == Some(2)
    }

    pub fn opened(&self, uri: &str, language: &str, text: &str) {
        self.notify("textDocument/didOpen", json!({ "textDocument": { "uri": uri, "languageId": language, "version": 1, "text": text } }));
    }
    pub fn changed(&self, uri: &str, version: i32, changes: &[TextDocumentContentChangeEvent]) {
        self.notify("textDocument/didChange", json!({ "textDocument": { "uri": uri, "version": version }, "contentChanges": changes }));
    }
    pub fn saved(&self, uri: &str) {
        self.notify("textDocument/didSave", json!({ "textDocument": { "uri": uri } }));
    }
    pub fn closed(&self, uri: &str) {
        self.notify("textDocument/didClose", json!({ "textDocument": { "uri": uri } }));
    }

    fn folders(&self) -> Vec<Value> {
        let mut out = vec![json!({ "uri": paths::uri(&self.project.root), "name": self.project.name })];
        out.extend(self.found.folders.iter().map(|f| {
            let name = f.path.rsplit('/').next().unwrap_or_default();
            json!({ "uri": paths::uri(&self.project.absolute(&f.path)), "name": name })
        }));
        out
    }

    /// The settings of a section for a file, which those of its subproject decide.
    fn setting(&self, item: &Value) -> Value {
        let file = item["scopeUri"].as_str().and_then(paths::from_uri).and_then(|p| self.project.relative(&p));
        let folder = file.and_then(|file| self.found.folders.iter().rev().find(|f| file == f.path || file.starts_with(&format!("{}/", f.path))));
        let settings = folder.map_or(&self.found.settings, |f| &f.settings);
        let section = item["section"].as_str().unwrap_or_default();
        if let Some(v) = settings.get(section) {
            return v.clone();
        }
        section.split('.').try_fold(settings, |v, k| v.get(k)).cloned().unwrap_or_default()
    }

    fn receive(self: &Arc<Self>, message: Value, events: &mpsc::UnboundedSender<Event>, progress: &mut BTreeMap<String, String>) {
        let (id, params) = (&message["id"], &message["params"]);
        let Some(method) = message["method"].as_str() else {
            let Some(answer) = id.as_i64().and_then(|id| self.waiting.lock().unwrap().remove(&id)) else { return };
            let _ = answer.send(match message["error"]["message"].as_str() {
                Some(e) => Err(anyhow!("{e}")),
                None => Ok(message["result"].clone()),
            });
            return;
        };
        if !id.is_null() {
            let answer = match method {
                "workspace/configuration" => json!(params["items"].as_array().into_iter().flatten().map(|i| self.setting(i)).collect::<Vec<_>>()),
                "workspace/workspaceFolders" => json!(self.folders()),
                "workspace/applyEdit" => {
                    let (done, was_done) = oneshot::channel();
                    let Ok(edit) = serde_json::from_value(params["edit"].clone()) else {
                        return self.send(json!({ "id": id, "result": { "applied": false } }));
                    };
                    let _ = events.send(Event::Edit(edit, done));
                    let (lsp, id) = (self.clone(), id.clone());
                    tokio::spawn(async move {
                        let applied = was_done.await.unwrap_or(false);
                        lsp.send(json!({ "id": id, "result": { "applied": applied } }));
                    });
                    return;
                }
                "client/registerCapability" | "client/unregisterCapability" | "window/workDoneProgress/create" | "window/showMessageRequest" => Value::Null,
                m if m.starts_with("workspace/") && m.ends_with("/refresh") => Value::Null,
                _ => return self.send(json!({ "id": id, "error": { "code": -32601, "message": format!("Unsupported: {method}") } })),
            };
            return self.send(json!({ "id": id, "result": answer }));
        }
        match method {
            "textDocument/publishDiagnostics" => {
                let Some(uri) = params["uri"].as_str() else { return };
                let all = params["diagnostics"].as_array().into_iter().flatten();
                let found = all.filter_map(|d| serde_json::from_value(d.clone()).ok()).collect();
                // Each server writes the same address in its way.
                let uri = paths::from_uri(uri).map_or_else(|| uri.to_owned(), |p| paths::uri(&p));
                let _ = events.send(Event::Diagnostics { uri, found });
            }
            "$/progress" => {
                let (token, value) = (params["token"].to_string(), &params["value"]);
                if value["kind"] == "end" {
                    progress.remove(&token);
                } else {
                    let title = value["title"].as_str().map(str::to_owned).or_else(|| progress.get(&token).map(|t| t.split(" · ").next().unwrap_or_default().to_owned())).unwrap_or_default();
                    let percentage = value["percentage"].as_u64().map(|p| format!(" · {p}%")).unwrap_or_default();
                    progress.insert(token, title + &percentage);
                }
                let _ = events.send(Event::Busy(progress.values().next_back().cloned()));
            }
            _ => {}
        }
    }

    async fn initialize(&self) -> Result<()> {
        let markup = ["markdown", "plaintext"];
        let init = if self.found.init.as_object().is_some_and(|o| !o.is_empty()) { self.found.init.clone() } else { Value::Null };
        let folders = self.folders();
        let result: Value = self
            .request(
                "initialize",
                json!({
                    "processId": null,
                    "clientInfo": { "name": "ai-ide" },
                    "rootUri": folders[0]["uri"],
                    "workspaceFolders": folders,
                    "initializationOptions": init,
                    "capabilities": {
                        "general": { "positionEncodings": ["utf-16"] },
                        "window": { "workDoneProgress": true },
                        "workspace": { "applyEdit": true, "configuration": true, "workspaceFolders": true, "workspaceEdit": { "documentChanges": true } },
                        "textDocument": {
                            "synchronization": { "didSave": true },
                            "publishDiagnostics": { "tagSupport": { "valueSet": [1, 2] } },
                            "completion": { "contextSupport": true, "completionItem": {
                                "snippetSupport": true, "documentationFormat": markup, "deprecatedSupport": true,
                                "resolveSupport": { "properties": ["documentation", "detail", "additionalTextEdits"] },
                            } },
                            "hover": { "contentFormat": markup },
                            "definition": { "linkSupport": true },
                            "codeAction": { "codeActionLiteralSupport": { "codeActionKind": { "valueSet": ["quickfix", "refactor", "source"] } } },
                            "rename": {},
                        },
                    },
                }),
            )
            .await?;
        let _ = self.capabilities.set(result["capabilities"].clone());
        self.notify("initialized", json!({}));
        if self.found.settings.as_object().is_some_and(|o| !o.is_empty()) {
            self.notify("workspace/didChangeConfiguration", json!({ "settings": self.found.settings }));
        }
        Ok(())
    }
}
