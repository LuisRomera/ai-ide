//! A terminal of the server. The program goes on when this is dropped: closing it is asked for apart.

use crate::{Project, Received};
use anyhow::Result;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

#[derive(Clone, Debug, Deserialize)]
pub struct Info {
    pub id: u64,
    pub title: String,
    pub command: Option<String>,
    pub exit: Option<u32>,
}

#[derive(Debug, PartialEq)]
pub enum Output {
    Bytes(Vec<u8>),
    Exit(i64),
    /// The connection ended before the program.
    Lost,
}

/// Writes to the program.
#[derive(Clone)]
pub struct Input(mpsc::UnboundedSender<String>);

impl Input {
    fn say(&self, message: Value) {
        let _ = self.0.send(message.to_string());
    }
    pub fn write(&self, text: &str) {
        self.say(json!({ "t": "data", "d": text }));
    }
    pub fn resize(&self, cols: u16, rows: u16) {
        self.say(json!({ "t": "resize", "cols": cols, "rows": rows }));
    }
    /// How many bytes have been drawn since connecting. The server waits for it, so that a program that prints a lot
    /// does not fill the memory.
    pub fn drawn(&self, bytes: u64) {
        self.say(json!({ "t": "ack", "n": bytes }));
    }
}

impl Project {
    /// Starts a program, or a shell without `command`.
    pub async fn start(&self, command: Option<&str>, title: &str, (cols, rows): (u16, u16)) -> Result<Info> {
        let body = json!({ "root": self.root, "command": command, "title": title, "cols": cols, "rows": rows });
        self.server.ask(Method::POST, "/api/terms", &[], Some(body)).await
    }

    pub async fn terminals(&self) -> Result<Vec<Info>> {
        self.server.ask(Method::GET, "/api/terms", &[("root", &self.root), ("path", "")], None).await
    }

    pub async fn close_terminal(&self, id: u64) -> Result<Value> {
        self.server.ask(Method::DELETE, &format!("/api/terms/{id}"), &[], None).await
    }

    /// Connects to a program: what it has printed until now comes first.
    pub async fn terminal(&self, id: u64) -> Result<(Input, mpsc::UnboundedReceiver<Output>)> {
        let mut socket = self.server.socket(&format!("/ws/term/{id}"), &[]).await?;
        let (send, output) = mpsc::unbounded_channel();
        let input = Input(socket.to.clone());
        self.server
            .run(async move {
                tokio::spawn(async move {
                    loop {
                        let got = tokio::select! {
                            got = socket.from.recv() => got,
                            _ = send.closed() => return,
                        };
                        let (out, last) = match got {
                            Some(Received::Bytes(b)) => (Output::Bytes(b), false),
                            Some(Received::Text(t)) => match serde_json::from_str::<Value>(&t).ok().and_then(|v| v["exit"].as_i64()) {
                                Some(code) => (Output::Exit(code), true),
                                None => continue,
                            },
                            None => (Output::Lost, true),
                        };
                        if send.send(out).is_err() || last {
                            return;
                        }
                    }
                });
                Ok(())
            })
            .await?;
        Ok((input, output))
    }
}
