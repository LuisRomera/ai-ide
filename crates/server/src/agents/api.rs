//! The IDE's own agent: it speaks with any model through its API, and does what the model asks for.

use super::{ide, Hub, Images, Live, Order, Start};
use aide_core::{
    agents::{self as core, acp::FREE, api::{self, Call, Head, May, New, Pieces, Provider, Talk}, chat::{title, Alternative, Ask, AskOption, Chat, Choice, Item, Order as Command}, claude::mine},
    config::Config,
};
use anthropic::{types::{beta::messages::{BetaCacheControl, BetaFallbacksParam, BetaMessageParam, BetaMessageStreamEvent, BetaOutputConfig, BetaThinkingConfigParam, BetaTool, BetaToolInputSchema, BetaToolUnion, MessageCreateParams}, models::ModelListParams}, ClientBuilder};
use futures_util::{future::join_all, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::HashMap, future::Future, sync::{atomic::{AtomicBool, Ordering}, Arc, LazyLock, Mutex}, time::{Duration, Instant}};
use tokio::sync::{mpsc::UnboundedReceiver, oneshot, Notify};

type Out<T> = std::result::Result<T, String>;

static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| reqwest::Client::builder().connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(600)).user_agent("ai-ide").build().unwrap_or_default());

// ---------- Which models there are ----------

#[derive(Clone, Debug, Default, Serialize)]
pub struct Model {
    id: String,
    name: String,
    /// How many tokens fit, or 0 if nobody says so.
    context: u64,
    output: u64,
    efforts: Vec<String>,
    /// It decides by itself how much to think.
    adaptive: bool,
}

type Listed = (Instant, Out<Vec<Model>>);
#[derive(Default)]
pub struct Models(Mutex<HashMap<String, Listed>>);
impl Models {
    pub fn forget(&self) { self.0.lock().unwrap_or_else(|e| e.into_inner()).clear(); }

    async fn of(&self, p: &Provider) -> Out<Vec<Model>> {
        if let Some((t, m)) = self.0.lock().unwrap_or_else(|e| e.into_inner()).get(&p.id) {
            if t.elapsed() < Duration::from_secs(if m.is_ok() { 900 } else { 15 }) { return m.clone(); }
        }
        let m = models(p).await;
        self.0.lock().unwrap_or_else(|e| e.into_inner()).insert(p.id.clone(), (Instant::now(), m.clone()));
        m
    }
}

pub async fn models(p: &Provider) -> Out<Vec<Model>> {
    let listed = tokio::time::timeout(Duration::from_secs(20), if p.kind == "anthropic" { Box::pin(claude_models(p)) as std::pin::Pin<Box<dyn Future<Output = _> + Send>> } else { Box::pin(other_models(p)) }).await.unwrap_or_else(|_| Err("No ha respondido a tiempo".into()));
    let mut all = match listed {
        // If the user has written their names, it does not matter that it does not list them.
        Err(e) if p.models.is_empty() => return Err(e),
        l => l.unwrap_or_default(),
    };
    for m in &p.models {
        if !all.iter().any(|a| a.id == *m) { all.insert(0, Model { id: m.clone(), name: m.clone(), ..Default::default() }); }
    }
    for m in &mut all { if p.context > 0 { m.context = p.context; } }
    Ok(all)
}

fn claude(p: &Provider) -> Out<anthropic::Client> {
    // Without a key, that of the user's environment or of `ant auth login`.
    let mut b = if p.secret().is_empty() { ClientBuilder::from_env() } else { ClientBuilder::new().api_key(p.secret()) };
    if !p.url.is_empty() { b = b.base_url(p.url.trim_end_matches('/').trim_end_matches("/v1")); }
    b.build().map_err(|e| e.to_string())
}

fn why(e: impl Into<anthropic::Error>) -> String {
    let e = e.into();
    match &e { anthropic::Error::Api(a) => format!("{}: {}", a.status().as_u16(), a.message().map_or_else(|| e.to_string(), Into::into)), _ => e.to_string() }
}

async fn claude_models(p: &Provider) -> Out<Vec<Model>> {
    let client = claude(p)?;
    // Other servers that speak like Claude do not say everything about their models.
    let mut pages = client.models().list(ModelListParams::new().limit(100)).unvalidated().auto_pager();
    let mut all = Vec::new();
    while let Some(m) = pages.try_next().await.map_err(why)? {
        let v = serde_json::to_value(&m).unwrap_or_default();
        let (c, Some(id)) = (&v["capabilities"], v["id"].as_str()) else { continue };
        all.push(Model {
            id: id.into(), name: v["display_name"].as_str().unwrap_or(id).into(), context: v["max_input_tokens"].as_u64().unwrap_or(0), output: v["max_tokens"].as_u64().unwrap_or(0),
            efforts: ["low", "medium", "high", "xhigh", "max"].into_iter().filter(|e| c["effort"][e]["supported"] == true).map(Into::into).collect(),
            adaptive: c["thinking"]["types"]["adaptive"]["supported"] == true,
        });
    }
    Ok(all)
}

async fn other_models(p: &Provider) -> Out<Vec<Model>> {
    let base = p.url.trim_end_matches('/');
    let v = json_of(signed(HTTP.get(format!("{base}/models")), p)).await?;
    let list = v["data"].as_array().or(v["models"].as_array()).or(v.as_array()).cloned().unwrap_or_default();
    let mut all: Vec<Model> = list.iter().filter_map(|m| {
        let id = m["id"].as_str().or(m["name"].as_str())?;
        let n = |k: &str| m[k].as_u64();
        Some(Model { id: id.into(), name: m["name"].as_str().filter(|n| *n != id).unwrap_or(id.trim_start_matches("models/")).into(), context: n("context_length").or(n("context_window")).or(n("max_context_length")).unwrap_or(0), efforts: ["minimal", "low", "medium", "high", "xhigh"].map(String::from).into(), ..Default::default() })
    }).filter(|m| !["embed", "whisper", "tts", "dall-e", "moderation", "transcribe", "realtime", "imagen", "veo-"].iter().any(|w| m.id.to_lowercase().contains(w))).collect();
    // Google says how much fits only in its own list.
    if let Some(root) = base.strip_suffix("/openai").filter(|b| b.contains("generativelanguage.googleapis.com")) {
        if let Ok(v) = json_of(HTTP.get(format!("{root}/models?pageSize=1000")).header("x-goog-api-key", p.secret())).await {
            for m in v["models"].as_array().into_iter().flatten() {
                if let Some(a) = all.iter_mut().find(|a| a.id.trim_start_matches("models/") == m["name"].as_str().unwrap_or_default().trim_start_matches("models/")) { a.context = m["inputTokenLimit"].as_u64().unwrap_or(0); }
            }
        }
    }
    all.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(all)
}

fn signed(r: reqwest::RequestBuilder, p: &Provider) -> reqwest::RequestBuilder {
    let key = p.secret();
    if key.is_empty() { r } else { r.bearer_auth(key) }
}
async fn json_of(r: reqwest::RequestBuilder) -> Out<Value> {
    let r = r.timeout(Duration::from_secs(20)).send().await.map_err(net)?;
    if !r.status().is_success() { return Err(refused(r).await.1); }
    r.json().await.map_err(net)
}
/// Without the address, which may have a key, but with what has gone wrong.
fn net(e: reqwest::Error) -> String {
    let e = e.without_url();
    let mut out = e.to_string();
    let mut from = std::error::Error::source(&e);
    while let Some(s) = from { out = format!("{out}: {s}"); from = s.source(); }
    out
}
async fn refused(r: reqwest::Response) -> (u16, String) {
    let status = r.status().as_u16();
    let t = r.text().await.unwrap_or_default();
    let v: Value = serde_json::from_str(&t).unwrap_or_default();
    let e = if v[0].is_object() { &v[0]["error"] } else { &v["error"] };
    let said = e["message"].as_str().or(e.as_str()).or(v["message"].as_str()).or(v["detail"].as_str()).unwrap_or(t.trim());
    (status, format!("{status}: {}", said.chars().take(1500).collect::<String>()))
}

// ---------- The conversation ----------

/// What the turn and who gives the orders both need.
struct Desk {
    live: Arc<Live>,
    config: Arc<Config>,
    models: Arc<Models>,
    head: Mutex<Head>,
    talk: tokio::sync::Mutex<Talk>,
    waits: Mutex<HashMap<String, oneshot::Sender<(String, String)>>>,
    stop: Arc<AtomicBool>,
    stopped: Notify,
    /// What gives the IDE to the model. Without it, it only writes something and can do nothing else.
    hub: Option<Arc<Hub>>,
    /// What it has seen, to be told after the answers.
    seen: Mutex<Images>,
}

fn split(model: &str) -> (&str, &str) {
    model.split_once(':').unwrap_or(("", model))
}

impl Desk {
    fn head(&self) -> Head { self.head.lock().unwrap_or_else(|e| e.into_inner()).clone() }

    fn provider(&self) -> Out<Provider> {
        let h = self.head();
        let all = core::saved(&self.config).providers;
        all.iter().find(|p| p.id == h.provider).or(all.first()).cloned().ok_or_else(|| "Añade un proveedor para usar sus modelos".into())
    }
    async fn model(&self, p: &Provider) -> Model {
        let id = self.head().model;
        self.models.of(p).await.unwrap_or_default().into_iter().find(|m| m.id == id).unwrap_or(Model { id, context: p.context, ..Default::default() })
    }

    /// What can be chosen: the models of all the providers.
    async fn choices(&self) {
        let saved = core::saved(&self.config).providers;
        let lists = join_all(saved.iter().map(|p| self.models.of(p))).await;
        let mut wrong = Vec::new();
        let mut all: Vec<(Alternative, Model, String)> = Vec::new();
        for (p, l) in saved.iter().zip(lists) {
            match l {
                Ok(l) => all.extend(l.into_iter().map(|m| (Alternative { value: format!("{}:{}", p.id, m.id), name: m.name.clone(), about: p.name.clone() }, m, p.id.clone()))),
                Err(e) => wrong.push(format!("{}: {e}", p.name)),
            }
        }
        let head = {
            let mut h = self.head.lock().unwrap_or_else(|e| e.into_inner());
            if !saved.iter().any(|p| p.id == h.provider) { h.provider.clear(); h.model.clear(); }
            if h.model.is_empty() {
                if let Some((_, m, p)) = all.iter().find(|a| a.1.id == "claude-opus-5-6").or(all.first()) { (h.provider, h.model) = (p.clone(), m.id.clone()); }
            }
            h.clone()
        };
        let now = format!("{}:{}", head.provider, head.model);
        let model = all.iter().find(|a| a.0.value == now).map(|a| a.1.clone()).unwrap_or_default();
        let mut models: Vec<Alternative> = all.into_iter().map(|a| a.0).collect();
        if !head.model.is_empty() && !models.iter().any(|m| m.value == now) { models.insert(0, Alternative { value: now.clone(), name: head.model.clone(), about: String::new() }); }
        let plain = |v: &str| Alternative { value: v.into(), name: v.into(), about: String::new() };
        let choice = |kind: &str, value: String, values: Vec<Alternative>| Choice { id: kind.into(), kind: kind.into(), name: kind.into(), value, values };
        let efforts: Vec<Alternative> = std::iter::once("").chain(model.efforts.iter().map(String::as_str)).map(plain).collect();
        self.live.with(|c| {
            c.meta.choices = vec![choice("mode", head.mode.clone(), ["default", "acceptEdits", "plan", FREE].map(plain).into()), choice("model", now, models)];
            if efforts.len() > 1 { c.meta.choices.push(choice("effort", if efforts.iter().any(|e| e.value == head.effort) { head.effort.clone() } else { String::new() }, efforts)); }
            if model.context > 0 { c.meta.usage.size = model.context; }
            c.meta.orders = vec![Command { name: "compact".into(), about: "Resumir la conversación para dejar sitio".into(), hint: String::new() }, Command { name: "clear".into(), about: "Empezar de cero".into(), hint: String::new() }];
            if !wrong.is_empty() && c.items.is_empty() { c.say("error", wrong.join("\n")); }
        });
    }

    async fn keep(&self) {
        let talk = self.talk.lock().await.clone();
        let (live, head) = (self.live.clone(), self.head());
        let _ = tokio::task::spawn_blocking(move || {
            let chat = live.lock();
            let head = Head { title: chat.meta.title.clone(), ..head };
            if !chat.items.is_empty() { let _ = api::keep(&chat.root, &chat.meta.session, &head, &chat, &talk); }
        }).await;
    }

    fn halted(&self) -> bool { self.stop.load(Ordering::Relaxed) }

    /// From what the user says to the last word of the model.
    async fn turn(&self, text: String, images: Images) -> Out<()> {
        let p = self.provider()?;
        if self.head().model.is_empty() { self.choices().await; }
        if self.head().model.is_empty() { return Err("Elige un modelo".into()); }
        let mut talk = self.talk.lock().await;
        talk.turn_to(&p);
        if talk.system.is_empty() {
            let root = self.live.root.clone();
            talk.system = tokio::task::spawn_blocking(move || api::system(&root)).await.unwrap_or_default();
        }
        if text.trim() == "/compact" { return self.compact(&p, &mut talk).await; }
        let text = if self.head().mode == "plan" { format!("{text}\n\n{}", api::PLAN) } else { text };
        talk.say(&text, &images);
        loop {
            let model = self.model(&p).await;
            let (used, size) = self.live.with(|c| (c.meta.usage.used, c.meta.usage.size));
            if size > 0 && used > size * 8 / 10 && talk.messages.len() > 3 {
                let last = talk.messages.pop();
                // The answers of the tools need their questions.
                let split = last.as_ref().is_some_and(|m| m["role"] == "tool" || m["content"][0]["type"] == "tool_result");
                if split { talk.messages.extend(last.clone()); }
                self.compact(&p, &mut talk).await?;
                if split { talk.say("Go on with the work.", &[]); } else { talk.messages.extend(last); }
            }
            let (calls, cut) = self.reply(&p, &model, &mut talk, true).await?;
            if self.halted() {
                let none: Vec<_> = calls.into_iter().map(|c| (c, Err("Stopped by the user".to_owned()))).collect();
                if !none.is_empty() { talk.answer(&none); }
                return Ok(());
            }
            if calls.is_empty() { return Ok(()); }
            let mut results = Vec::new();
            for c in calls {
                let r = if cut { Err("The call was cut before its end, and it has not been done. Write less at once.".into()) } else if self.halted() { Err("Stopped by the user".into()) } else { self.act(&c, &mut talk).await };
                results.push((c, r));
            }
            talk.answer(&results);
            let seen = std::mem::take(&mut *self.seen.lock().unwrap_or_else(|e| e.into_inner()));
            if !seen.is_empty() { talk.say("[What the browser shows]", &seen); }
            if self.halted() { return Ok(()); }
        }
    }

    /// Does what the model wants, if it may.
    async fn act(&self, call: &Call, talk: &mut Talk) -> Out<String> {
        let root = &self.live.root;
        let (kind, target) = api::describe(&call.name, &call.input);
        let bad = api::check(&call.name, &call.input).err();
        let change = if bad.is_none() && kind == "edit" { api::preview(root, &call.name, &call.input) } else { None };
        self.live.with(|c| c.tool(&call.id, None, |t| {
            (t.name, t.kind, t.target, t.status) = (call.name.clone(), kind.into(), target, "running".into());
            if kind != "edit" { t.input = call.input.clone(); }
            t.diffs = change.into_iter().collect();
        }));
        let end = |r: Out<String>| {
            self.live.with(|c| {
                c.tool(&call.id, None, |t| {
                    t.status = if r.is_ok() { "done" } else { "failed" }.into();
                    t.output = match &r { Ok(_) if kind == "edit" => String::new(), Ok(t) => t.clone(), Err(e) => e.clone() };
                });
                if kind == "edit" && r.is_ok() { c.recount(); }
            });
            r
        };
        if let Some(b) = bad { return end(Err(b)); }
        if let Some(hub) = self.hub.as_ref().filter(|_| call.name.starts_with("ide_")) {
            let r = tokio::select! {
                r = ide::call(hub, &self.live, &call.id, &call.name, &call.input) => r,
                () = self.stopped.notified() => Err("Stopped by the user".into()),
            };
            return end(match r {
                Ok(g) => { self.seen.lock().unwrap_or_else(|e| e.into_inner()).extend(g.image); Ok(g.text) }
                // Saying no is to stop, unless there is something to do instead.
                Err(e) if e.is_empty() => { self.stop.store(true, Ordering::Relaxed); self.stopped.notify_waiters(); Err("The user does not want this. Wait for them.".into()) }
                Err(e) => Err(e),
            });
        }
        let mut said = String::new();
        match api::may(root, &self.head().mode, &talk.allowed, &call.name, &call.input) {
            May::Yes => {}
            May::No => return end(Err("Not in plan mode: write the plan and wait".into())),
            May::Ask => {
                let id = core::new_id();
                let (tx, rx) = oneshot::channel();
                self.waits.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), tx);
                let option = |id: &str, name: &str, kind: &str| AskOption { id: id.into(), name: name.into(), kind: kind.into() };
                let always = match kind { "edit" => Some(option("mode:acceptEdits", "acceptEdits", "allow_always")), "execute" => Some(option("always", call.input["command"].as_str().unwrap_or_default(), "allow_always")), _ => None };
                let options = [Some(option("yes", "", "allow_once")), always, Some(option("no", "", "reject_once"))].into_iter().flatten().collect();
                self.live.with(|c| c.meta.asks.push(Ask { id: id.clone(), item: call.id.clone(), title: call.name.clone(), options, ..Default::default() }));
                let (answer, say) = rx.await.unwrap_or_default();
                self.live.with(|c| c.meta.asks.retain(|a| a.id != id));
                match answer.as_str() {
                    "yes" => {}
                    "always" => { talk.allowed.insert(call.input["command"].as_str().unwrap_or_default().into()); }
                    "mode:acceptEdits" => self.mode("acceptEdits"),
                    _ => {
                        // Saying no is to stop, unless there is something to do instead.
                        if say.trim().is_empty() { self.stop.store(true, Ordering::Relaxed); self.stopped.notify_waiters(); }
                        return end(Err(if say.trim().is_empty() { "The user does not want this. Wait for them.".into() } else { format!("The user does not want this. They say: {say}") }));
                    }
                }
                said = say;
            }
        }
        if kind == "edit" { self.live.with(|c| c.before(call.input["path"].as_str().unwrap_or_default(), None)); }
        let (live, root, call2, stop) = (self.live.clone(), root.clone(), call.clone(), self.stop.clone());
        let r = tokio::task::spawn_blocking(move || {
            let id = call2.id.clone();
            api::act(&root, &call2.name, &call2.input, &stop, &|t| live.say(|c| c.tool(&id, None, |x| x.output = t.into())))
        }).await.unwrap_or_else(|e| Err(e.to_string()));
        let r = end(r);
        if said.trim().is_empty() { r } else { r.map(|t| format!("{t}\n\nThe user says: {said}")) }
    }

    fn mode(&self, mode: &str) {
        self.head.lock().unwrap_or_else(|e| e.into_inner()).mode = mode.into();
        self.live.with(|c| core::claude::pick(c, "mode", mode));
    }

    async fn compact(&self, p: &Provider, talk: &mut Talk) -> Out<()> {
        if talk.messages.is_empty() { return Ok(()); }
        self.live.with(|c| c.meta.note = "compacting".into());
        let before = talk.messages.len();
        talk.say(api::SUMMARY, &[]);
        let model = self.model(p).await;
        let count = self.live.with(|c| c.items.len());
        let r = self.reply(p, &model, talk, false).await;
        let text = self.live.with(|c| { c.meta.note.clear(); c.items[count.min(c.items.len())..].iter().filter(|i| i.kind == "text").map(|i| i.text.clone()).collect::<Vec<_>>().join("\n") });
        if let Err(e) = r { talk.messages.truncate(before); return Err(e); }
        if self.halted() || text.trim().is_empty() { talk.messages.truncate(before); return Ok(()); }
        talk.replace(&text);
        self.live.with(|c| {
            // It is there, for who wants to read it, but it is not an answer.
            let ids: Vec<Item> = c.items[count.min(c.items.len())..].iter().filter(|i| i.kind == "text").cloned().collect();
            for i in ids { c.put(Item { kind: "summary".into(), ..i }); }
            c.say("note", "compacted");
            c.meta.usage.used = (talk.system.len() + text.len()) as u64 / 4;
        });
        Ok(())
    }

    /// One answer of the model: what it wants to do, and whether it was cut.
    async fn reply(&self, p: &Provider, model: &Model, talk: &mut Talk, tools: bool) -> Out<(Vec<Call>, bool)> {
        let mut wait = 2;
        for again in 0.. {
            let n = core::new_id();
            let sent = AtomicBool::new(false);
            let r = if p.kind == "anthropic" { self.ask_claude(p, model, talk, &n).await } else { self.ask_other(p, model, talk, tools, &n, &sent).await };
            match r {
                Err((later, _)) if later && again < 4 && !self.halted() && !sent.load(Ordering::Relaxed) => {
                    self.live.with(|c| c.meta.note = "retrying".into());
                    tokio::select! { () = tokio::time::sleep(Duration::from_secs(wait)) => {}, () = self.stopped.notified() => return Ok((Vec::new(), false)) }
                    wait *= 2;
                    self.live.with(|c| c.meta.note.clear());
                }
                Err((_, e)) => return Err(e),
                Ok(x) => return Ok(x),
            }
        }
        unreachable!()
    }

    fn hear(&self, n: &str, at: i64, thought: bool, text: &str) {
        self.live.say(|c| c.add(&format!("{n}:{at}"), if thought { "thought" } else { "text" }, None, text));
    }

    // ---------- Claude, with its own library ----------

    async fn ask_claude(&self, p: &Provider, model: &Model, talk: &mut Talk, n: &str) -> std::result::Result<(Vec<Call>, bool), (bool, String)> {
        let fail = |e: String| (false, e);
        let client = claude(p).map_err(fail)?;
        let max = if model.output > 0 { model.output.min(64_000) } else { 32_000 };
        let messages: Vec<BetaMessageParam> = talk.messages.iter().cloned().map(BetaMessageParam::from_raw).collect();
        let mut params = MessageCreateParams::new(model.id.as_str(), messages, max as i64).system(talk.system.clone()).cache_control(BetaCacheControl::ephemeral());
        // Also when they cannot be used: the beginning has to be the same to be read from the cache.
        let abilities: Vec<BetaToolUnion> = api::abilities().into_iter().filter_map(|a| Some(BetaTool::new(a.name, BetaToolInputSchema::try_from(a.input).ok()?).description(a.about).eager_input_streaming(true).into())).collect();
        if self.hub.is_some() { params = params.tools(abilities); }
        if model.adaptive { params = params.thinking(BetaThinkingConfigParam::from_raw(json!({ "type": "adaptive", "display": "summarized" }))); }
        let effort = self.head().effort;
        if !model.efforts.is_empty() {
            // Not all of them have the same when nothing is said.
            let effort = if model.efforts.contains(&effort) { effort } else { "high".into() };
            params = params.output_config(BetaOutputConfig::from_raw_effort(&effort));
        }
        if p.url.is_empty() || p.url.contains("api.anthropic.com") {
            // If it declines, another model of Claude answers.
            params = params.add_beta("server-side-fallback-2026-07-01").fallbacks(BetaFallbacksParam::Default);
        }
        let halt = self.stopped.notified();
        tokio::pin!(halt);
        let start = client.beta().messages().create_stream(params).accumulate();
        let mut stream = tokio::select! { s = start => s.map_err(|e| fail(why(e)))?, () = &mut halt => return Ok((Vec::new(), false)) };
        let mut text = String::new();
        loop {
            let e = tokio::select! { e = stream.try_next() => e.map_err(|e| fail(why(e)))?, () = &mut halt => {
                // Only what can be said again: without its end, the rest is not valid.
                if !text.trim().is_empty() { talk.messages.push(json!({ "role": "assistant", "content": [{ "type": "text", "text": text }] })); }
                return Ok((Vec::new(), false));
            } };
            let Some(e) = e else { break };
            if let BetaMessageStreamEvent::ContentBlockDelta(d) = &e {
                let v = serde_json::to_value(&d.delta).unwrap_or_default();
                match v["type"].as_str() {
                    Some("text_delta") => { let t = v["text"].as_str().unwrap_or_default(); text += t; self.hear(n, d.index, false, t); }
                    Some("thinking_delta") => if let Some(t) = v["thinking"].as_str().filter(|t| !t.is_empty()) { self.hear(n, d.index, true, t); },
                    _ => {}
                }
            }
        }
        let message = serde_json::to_value(stream.final_message().await.map_err(|e| fail(why(e)))?).unwrap_or_default();
        let u = &message["usage"];
        let k = |k: &str| u[k].as_u64().unwrap_or(0);
        self.live.with(|c| {
            let s = &mut c.meta.usage;
            let (fresh, cached) = (k("input_tokens") + k("cache_creation_input_tokens"), k("cache_read_input_tokens"));
            (s.input, s.cached, s.output) = (s.input + fresh, s.cached + cached, s.output + k("output_tokens"));
            s.used = fresh + cached + k("output_tokens");
            if model.context > 0 { s.size = model.context; }
        });
        let reason = message["stop_reason"].as_str().unwrap_or_default();
        let mut content = message["content"].as_array().cloned().unwrap_or_default();
        // What the first model left half done is not for the one that followed.
        if let Some(at) = content.iter().rposition(|b| b["type"] == "fallback") {
            let mut i = 0;
            content.retain(|b| { i += 1; i > at || ["text", "fallback"].contains(&b["type"].as_str().unwrap_or_default()) });
        }
        let calls: Vec<Call> = content.iter().filter(|b| b["type"] == "tool_use").map(|b| Call { id: b["id"].as_str().unwrap_or_default().into(), name: b["name"].as_str().unwrap_or_default().into(), input: b["input"].clone() }).collect();
        if reason == "refusal" {
            let more = message["stop_details"]["explanation"].as_str().unwrap_or_default();
            return Err(fail(format!("El modelo no quiere responder a esto. {more}").trim().into()));
        }
        if !content.is_empty() { talk.messages.push(json!({ "role": "assistant", "content": content })); }
        if reason == "max_tokens" && calls.is_empty() { self.live.with(|c| c.say("note", "max_tokens")); }
        Ok((calls, reason != "tool_use"))
    }

    // ---------- All the others ----------

    async fn ask_other(&self, p: &Provider, model: &Model, talk: &mut Talk, tools: bool, n: &str, sent: &AtomicBool) -> std::result::Result<(Vec<Call>, bool), (bool, String)> {
        let mut messages = vec![json!({ "role": "system", "content": talk.system })];
        messages.extend(talk.messages.iter().cloned());
        let mut body = json!({ "model": model.id, "messages": messages, "stream": true, "stream_options": { "include_usage": true } });
        if tools { body["tools"] = api::abilities().into_iter().map(|a| json!({ "type": "function", "function": { "name": a.name, "description": a.about, "parameters": a.input } })).collect(); }
        let effort = self.head().effort;
        if !effort.is_empty() { body["reasoning_effort"] = json!(effort); }
        let halt = self.stopped.notified();
        tokio::pin!(halt);
        let url = format!("{}/chat/completions", p.url.trim_end_matches('/'));
        let response = loop {
            let r = tokio::select! { r = signed(HTTP.post(&url), p).json(&body).send() => r.map_err(|e| (e.is_connect() && !p.url.contains("127.0.0.1") && !p.url.contains("localhost"), net(e)))?, () = &mut halt => return Ok((Vec::new(), false)) };
            if r.status().is_success() { break r; }
            let (status, why) = refused(r).await;
            // Some do not know this, and say so.
            if [400, 422].contains(&status) && why.contains("stream_options") && body["stream_options"].is_object() {
                body.as_object_mut().map(|o| o.remove("stream_options"));
                continue;
            }
            return Err((status == 429 || status >= 500, why));
        };
        let (mut pieces, mut bytes, mut buffer) = (Pieces::default(), response.bytes_stream(), Vec::new());
        let mut whole = false;
        'read: loop {
            let b = tokio::select! { b = bytes.next() => b, () = &mut halt => break };
            let Some(b) = b else { whole = true; break };
            buffer.extend_from_slice(&b.map_err(|e| (true, net(e)))?);
            while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = buffer.drain(..=end).collect();
                let line = String::from_utf8_lossy(&line);
                let Some(data) = line.trim().strip_prefix("data:").map(str::trim) else { continue };
                if data == "[DONE]" { whole = true; break 'read; }
                let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
                if v["error"].is_object() || v["error"].is_string() { return Err((false, v["error"]["message"].as_str().or(v["error"].as_str()).unwrap_or(data).into())); }
                for new in pieces.add(&v) {
                    sent.store(true, Ordering::Relaxed);
                    match new { New::Thought(t) => self.hear(n, 0, true, t), New::Text(t) => self.hear(n, 1, false, t) }
                }
            }
        }
        let u = &pieces.usage;
        let (input, output, cached) = (u["prompt_tokens"].as_u64().unwrap_or(0), u["completion_tokens"].as_u64().unwrap_or(0), u["prompt_tokens_details"]["cached_tokens"].as_u64().unwrap_or(0));
        // Ollama decides how much fits when it loads the model.
        let mut size = model.context;
        if size == 0 && p.url.contains(":11434") {
            if let Ok(v) = json_of(HTTP.get(format!("{}/api/ps", p.url.trim_end_matches('/').trim_end_matches("/v1")))).await {
                size = v["models"].as_array().into_iter().flatten().find(|m| m["name"] == model.id.as_str()).and_then(|m| m["context_length"].as_u64()).unwrap_or(0);
            }
        }
        self.live.with(|c| {
            let s = &mut c.meta.usage;
            (s.input, s.cached, s.output) = (s.input + input.saturating_sub(cached), s.cached + cached, s.output + output);
            if input > 0 { s.used = input + output; }
            if size > 0 { s.size = size; }
            s.cost += u["cost"].as_f64().unwrap_or(0.0);
        });
        if let Some(m) = pieces.message(whole, p.wants_thoughts()) { talk.messages.push(m); }
        if !whole { return Ok((Vec::new(), false)); }
        let calls = if tools { pieces.calls() } else { Vec::new() };
        if calls.is_empty() {
            if pieces.reason == "length" { self.live.with(|c| c.say("note", "max_tokens")); }
            if pieces.text.is_empty() && pieces.thought.is_empty() { return Err((false, "El modelo no ha respondido nada".into())); }
        }
        Ok((calls, pieces.reason == "length"))
    }
}

/// One answer, without a conversation.
pub async fn once(live: Arc<Live>, config: Arc<Config>, models: Arc<Models>, chosen: &str, system: String, text: &str) -> Out<String> {
    let (p, m) = split(chosen);
    let head = Head { provider: p.into(), model: m.into(), ..Default::default() };
    let desk = Desk { live, config, models, head: Mutex::new(head), talk: Default::default(), waits: Default::default(), stop: Default::default(), stopped: Notify::new(), hub: None, seen: Default::default() };
    if m.is_empty() { desk.choices().await; }
    let p = desk.provider()?;
    let model = desk.model(&p).await;
    if model.id.is_empty() { return Err("Elige un modelo".into()); }
    {
        // It is a short text: there is not much to think about.
        let mut h = desk.head.lock().unwrap_or_else(|e| e.into_inner());
        h.effort = if model.efforts.iter().any(|e| e == "low") { "low".into() } else { String::new() };
    }
    let mut talk = Talk { system, ..Default::default() };
    talk.turn_to(&p);
    talk.say(text, &[]);
    desk.reply(&p, &model, &mut talk, false).await?;
    Ok(desk.live.with(|c| c.items.iter().filter(|i| i.kind == "text").map(|i| i.text.clone()).collect::<Vec<_>>().join("")))
}

/// Only to write it shorter.
trait Effort { fn from_raw_effort(e: &str) -> Self; }
impl Effort for BetaOutputConfig {
    fn from_raw_effort(e: &str) -> Self { serde_json::from_value(json!({ "effort": e })).unwrap_or_default() }
}

fn show_queue(live: &Live, queue: &[(String, Images)]) {
    live.with(|c: &mut Chat| c.meta.queued = queue.iter().map(|q| q.0.clone()).collect());
}

pub async fn run(live: Arc<Live>, hub: Arc<Hub>, start: Start, mut orders: UnboundedReceiver<Order>) {
    let (mut head, mut talk) = (Head::default(), Talk::default());
    if let Some(s) = &start.session {
        match live.with(|c| api::recall(&c.root.clone(), s, c)) { Ok((h, t)) => (head, talk) = (h, t), Err(e) => live.wrong(&e.to_string()) }
    }
    if start.session.is_none() || start.fork { live.with(|c| c.meta.session = core::new_id()); }
    if head.model.is_empty() { let (p, m) = split(start.choice("model")); (head.provider, head.model) = (p.into(), m.into()); head.effort = start.choice("effort").into(); }
    let mode = if start.choice("mode").is_empty() { head.mode.as_str() } else { start.choice("mode") };
    head.mode = if ["acceptEdits", "plan", FREE].contains(&mode) { mode.to_string() } else { "default".into() };
    let desk = Arc::new(Desk { live: live.clone(), config: hub.config.clone(), models: hub.models.clone(), head: Mutex::new(head), talk: tokio::sync::Mutex::new(talk), waits: Default::default(), stop: Default::default(), stopped: Notify::new(), hub: Some(hub), seen: Default::default() });
    desk.choices().await;
    live.state("idle");
    let mut queue: Vec<(String, Images)> = Vec::new();
    let mut turn: Option<tokio::task::JoinHandle<()>> = None;
    loop {
        if turn.is_none() && !queue.is_empty() {
            let (text, images) = queue.remove(0);
            show_queue(&live, &queue);
            if text.trim() == "/clear" {
                // The one before is kept; this is another.
                live.with(|c| { c.clear(); c.meta.session = core::new_id(); c.meta.title.clear(); c.meta.usage = Default::default(); });
                *desk.talk.lock().await = Talk::default();
                desk.choices().await;
                continue;
            }
            live.with(|c| {
                if c.meta.title.is_empty() { c.meta.title = title(&text); }
                c.put(mine(&core::new_id(), &text, images.len()));
                c.meta.state = "working".into();
                c.meta.sign_in = false;
            });
            desk.stop.store(false, Ordering::Relaxed);
            let d = desk.clone();
            turn = Some(tokio::spawn(async move {
                if let Err(e) = d.turn(text, images).await { d.live.wrong(&e); }
                d.live.with(|c| { c.rest(); c.recount(); c.meta.state = "idle".into(); });
                d.keep().await;
            }));
        }
        let order = tokio::select! {
            o = orders.recv() => o,
            _ = async { match turn.as_mut() { Some(t) => { let _ = t.await; } None => std::future::pending().await } } => { turn = None; live.state("idle"); continue; }
        };
        let halt = || {
            desk.stop.store(true, Ordering::Relaxed);
            desk.stopped.notify_waiters();
            // Nobody answers them any more.
            desk.waits.lock().unwrap_or_else(|e| e.into_inner()).clear();
        };
        match order {
            None => return,
            Some(Order::Close(done)) => {
                halt();
                if let Some(t) = turn.take() { let _ = tokio::time::timeout(Duration::from_secs(5), t).await; }
                live.state("ended");
                let _ = done.send(());
                return;
            }
            Some(Order::Prompt { text, images }) => { queue.push((text, images)); if turn.is_some() { show_queue(&live, &queue); } }
            Some(Order::Unqueue { at }) => if at < queue.len() { queue.remove(at); show_queue(&live, &queue); },
            Some(Order::Stop) => halt(),
            Some(Order::Answer { ask, option, say, .. }) => {
                let w = desk.waits.lock().unwrap_or_else(|e| e.into_inner()).remove(&ask);
                if !say.trim().is_empty() { live.with(|c| c.say("user", say.clone())); }
                if let Some(w) = w { let _ = w.send((option, say)); }
            }
            Some(Order::Set { choice, value }) => match choice.as_str() {
                "mode" => desk.mode(&value),
                "effort" => { desk.head.lock().unwrap_or_else(|e| e.into_inner()).effort = value.clone(); live.with(|c| if let Some(x) = c.meta.choices.iter_mut().find(|c| c.kind == "effort") { x.value = value; }); }
                _ => {
                    { let mut h = desk.head.lock().unwrap_or_else(|e| e.into_inner()); let (p, m) = split(&value); (h.provider, h.model) = (p.into(), m.into()); }
                    live.with(|c| c.meta.usage.size = 0);
                    desk.choices().await;
                }
            },
            Some(Order::Refresh) => desk.choices().await,
            Some(Order::Rename(t)) => { live.with(|c| c.meta.title = t); if turn.is_none() { desk.keep().await; } }
        }
    }
}
