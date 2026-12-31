//! Access control. Whoever gets in can run programs, so everything needs the token.

use crate::{App, Shared};
use axum::{
    extract::{Form, Request, State},
    http::{header, HeaderMap, Method, StatusCode, Uri},
    middleware::Next,
    response::{Html, IntoResponse, Response},
};
use serde::Deserialize;

fn matches(app: &App, given: &str) -> bool {
    let (a, b) = (app.token.as_bytes(), given.trim().as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Browsers share cookies between ports of one host, hence the port in the name.
fn cookie_name(app: &App) -> String {
    format!("ai_ide_{}", app.addr.port())
}

fn signed_in(app: &App, headers: &HeaderMap) -> bool {
    let bearer = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
    if bearer.is_some_and(|t| matches(app, t)) {
        return true;
    }
    let name = cookie_name(app);
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|c| c.trim().split_once('='))
        .any(|(k, v)| k == name && matches(app, v))
}

/// Another site, or another port on this host, must not use the browser's cookie.
fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else { return true };
    let origin = origin.to_str().ok().and_then(|o| o.parse::<Uri>().ok());
    let origin = origin.as_ref().and_then(|o| o.authority()).map(|a| a.as_str());
    origin.is_some() && origin == headers.get(header::HOST).and_then(|h| h.to_str().ok())
}

fn sign_in(app: &App) -> Response {
    let cookie = format!(
        "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000",
        cookie_name(app),
        app.token
    );
    (StatusCode::SEE_OTHER, [(header::SET_COOKIE, cookie), (header::LOCATION, "/".into())]).into_response()
}

pub async fn require(State(app): State<Shared>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if req.method() == Method::GET && path == "/" {
        let token = req.uri().query().and_then(|q| q.split('&').find_map(|p| p.strip_prefix("token=")));
        if token.is_some_and(|t| matches(&app, t)) {
            return sign_in(&app); // and drop the token from the address bar
        }
    }
    if !signed_in(&app, req.headers()) {
        return if path == "/" { login_page("") } else { StatusCode::UNAUTHORIZED.into_response() };
    }
    if !same_origin(req.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(req).await
}

#[derive(Deserialize)]
pub struct Login {
    token: String,
}

pub async fn login(State(app): State<Shared>, Form(form): Form<Login>) -> Response {
    if matches(&app, &form.token) {
        sign_in(&app)
    } else {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        login_page("El token no es correcto.")
    }
}

fn login_page(error: &str) -> Response {
    let page = include_str!("login.html").replace("{{error}}", error);
    (StatusCode::UNAUTHORIZED, [(header::CACHE_CONTROL, "no-store")], Html(page)).into_response()
}
