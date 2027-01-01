//! Requests to other servers, to try an API from its document: the page cannot make them, because
//! browsers only let a page talk to the server it comes from.

use crate::api::Reply;
use aide_core::Error;
use axum::Json;
use base64::{prelude::BASE64_STANDARD, Engine};
use futures_util::TryStreamExt;
use reqwest::{header::{HeaderName, HeaderValue}, Client, Method};
use serde::Deserialize;
use serde_json::json;
use std::{sync::LazyLock, time::{Duration, Instant}};

/// Of a longer answer, only the beginning is shown.
const MOST: usize = 10 << 20;

#[derive(Deserialize)]
pub struct Request {
    method: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    /// In base64.
    #[serde(default)]
    body: Option<String>,
}

static CLIENT: LazyLock<Client> = LazyLock::new(|| Client::builder().connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(120)).user_agent("ai-ide").build().unwrap_or_default());

pub async fn send(Json(q): Json<Request>) -> Reply {
    let bad = |e: &dyn std::fmt::Display| Error::Invalid(e.to_string());
    let method = Method::from_bytes(q.method.to_uppercase().as_bytes()).map_err(|e| bad(&e))?;
    let mut r = CLIENT.request(method, &q.url);
    for (k, v) in &q.headers {
        r = r.header(HeaderName::from_bytes(k.as_bytes()).map_err(|_| bad(&format!("Cabecera no válida: {k}")))?, HeaderValue::from_str(v).map_err(|_| bad(&format!("Cabecera no válida: {k}")))?);
    }
    if let Some(b) = q.body { r = r.body(BASE64_STANDARD.decode(b).map_err(|e| bad(&e))?); }
    let start = Instant::now();
    let answer = r.send().await.map_err(|e| bad(&why(e)))?;
    let status = answer.status();
    let headers: Vec<(String, String)> = answer.headers().iter().map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
    let url = answer.url().to_string();
    let (mut body, mut parts, mut cut) = (Vec::new(), answer.bytes_stream(), false);
    while let Some(b) = parts.try_next().await.map_err(|e| bad(&why(e)))? {
        body.extend_from_slice(&b);
        if body.len() > MOST {
            body.truncate(MOST);
            cut = true;
            break;
        }
    }
    let time = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
    Ok(Json(json!({ "status": status.as_u16(), "reason": status.canonical_reason().unwrap_or_default(), "url": url, "headers": headers, "body": BASE64_STANDARD.encode(body), "cut": cut, "time": time })))
}

/// With what is behind: «error sending request» alone says nothing.
fn why(e: reqwest::Error) -> String {
    let e = e.without_url();
    let mut out = e.to_string();
    let mut from = std::error::Error::source(&e);
    while let Some(s) = from {
        out = format!("{out}: {s}");
        from = s.source();
    }
    out
}
