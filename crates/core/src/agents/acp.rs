//! Agents that speak the Agent Client Protocol: Antigravity, OpenCode, Gemini CLI and others.

use super::chat::{diff, read, Alternative, Ask, AskOption, Chat, Choice, Diff, Order, Plan};
use serde_json::{json, Value};
use std::collections::HashMap;

/// The mode that only the IDE has: it says yes to everything.
pub const FREE: &str = "bypassPermissions";

/// How Antigravity calls the one where only commands need a question.
pub const EDITS: &str = "accept-edits";

/// Whether the mode already answers this question.
pub fn is_settled(chat: &Chat, q: &Value) -> bool {
    let call = &q["toolCall"];
    let places = call["locations"].as_array().map_or(&[][..], Vec::as_slice);
    match chat.meta.choices.iter().find(|c| c.kind == "mode").map(|c| c.value.as_str()) {
        Some(FREE) => true,
        // It is told to ask always.
        Some(EDITS) => chat.meta.agent == "antigravity" && s(call, "kind") == "edit" && !places.is_empty() && places.iter().all(|l| super::api::is_inside(&chat.root, s(l, "path"))),
        _ => false,
    }
}

#[derive(Default)]
pub struct Reader {
    /// How files were when a tool said it was going to change them.
    before: HashMap<String, Option<String>>,
    /// To tell apart the messages of an agent that does not give them a name.
    turn: usize,
    last: String,
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}

pub fn update(chat: &mut Chat, r: &mut Reader, u: &Value) {
    let kind = s(u, "sessionUpdate");
    match kind {
        "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" => {
            let item = match kind { "agent_message_chunk" => "text", "agent_thought_chunk" => "thought", _ => "user" };
            // What the user has just written is already there.
            if item == "user" && !chat.past {
                return;
            }
            let c = &u["content"];
            let text = match s(c, "type") {
                "text" => s(c, "text").to_owned(),
                "resource_link" => format!("@{}", chat.shown(s(c, "uri").trim_start_matches("file://"))),
                "image" => "[imagen]".into(),
                _ => return,
            };
            let named = s(u, "messageId");
            if named.is_empty() && r.last != kind {
                r.turn += 1;
            }
            r.last = kind.into();
            let id = if named.is_empty() { format!("{item}#{}", r.turn) } else { format!("{item}:{named}") };
            chat.add(&id, item, None, &text);
        }
        "tool_call" | "tool_call_update" => {
            r.last.clear();
            tool(chat, r, u);
        }
        "plan" => chat.meta.plan = u["entries"].as_array().into_iter().flatten().map(|e| Plan { text: s(e, "content").into(), status: s(e, "status").into() }).collect(),
        "available_commands_update" => {
            chat.meta.orders = u["availableCommands"].as_array().into_iter().flatten().map(|c| Order { name: s(c, "name").trim_start_matches('/').into(), about: s(c, "description").into(), hint: s(&c["input"], "hint").into() }).collect();
        }
        "config_option_update" => choices(chat, u),
        "current_mode_update" => {
            if let Some(c) = chat.meta.choices.iter_mut().find(|c| c.kind == "mode" && c.value != FREE) { c.value = s(u, "currentModeId").into(); }
        }
        "session_info_update" => {
            if let Some(t) = u["title"].as_str() { chat.meta.title = t.into(); }
            let again = &u["_meta"]["opencode/retry"];
            if again.is_object() { chat.meta.note = format!("retrying: {}", s(&again["error"], "message")); }
        }
        "usage_update" => {
            let us = &mut chat.meta.usage;
            us.used = u["used"].as_u64().unwrap_or(us.used);
            us.size = u["size"].as_u64().unwrap_or(us.size);
            us.cost = u["cost"]["amount"].as_f64().unwrap_or(us.cost);
        }
        _ => {}
    }
}

fn tool(chat: &mut Chat, r: &mut Reader, u: &Value) {
    let id = s(u, "toolCallId").to_owned();
    if id.is_empty() {
        return;
    }
    let input = &u["rawInput"];
    let place = s(&u["locations"][0], "path");
    let old = chat.get(&id).and_then(|i| i.tool.clone()).unwrap_or_default();
    let kind = match s(u, "kind") { "" => old.kind.clone(), k => k.into() };
    let status = match s(u, "status") { "in_progress" => "running", "completed" => "done", "failed" => "failed", "" if old.status.is_empty() => "pending", "" => &old.status, _ => "pending" }.to_owned();
    if ["edit", "delete", "move"].contains(&kind.as_str()) && !chat.past {
        for l in u["locations"].as_array().into_iter().flatten() {
            let path = chat.real(s(l, "path"));
            if path.is_dir() { continue; }
            r.before.entry(path.to_string_lossy().into_owned()).or_insert_with(|| read(&path));
        }
    }
    let (mut output, mut diffs) = (Vec::new(), Vec::new());
    for c in u["content"].as_array().into_iter().flatten() {
        match s(c, "type") {
            "content" if s(&c["content"], "type") == "text" => output.push(s(&c["content"], "text").to_owned()),
            "diff" => {
                let (path, was, is) = (s(c, "path"), c["oldText"].as_str(), s(c, "newText"));
                diffs.push(Diff { path: chat.shown(path), created: was.is_none(), ..diff(was.unwrap_or(""), is) });
                if status == "done" && !chat.past {
                    // Some give the whole file, and others only the part that changes.
                    let whole = read(&chat.real(path)).is_some_and(|now| now == is);
                    let was = if whole { was.map(Into::into) } else { r.before.get(&*chat.real(path).to_string_lossy()).cloned().unwrap_or(None) };
                    chat.before(path, Some(was));
                }
            }
            _ => {}
        }
    }
    if output.is_empty() {
        output.extend(["output", "stdout", "error", "combinedOutput", "Output"].iter().filter_map(|k| u["rawOutput"][k].as_str()).chain(u["rawOutput"].as_str()).filter(|t| !t.is_empty()).map(Into::into).take(1));
    }
    if status == "done" && !chat.past {
        let touched: Vec<String> = u["locations"].as_array().into_iter().flatten().map(|l| s(l, "path").to_owned()).collect();
        for path in touched.iter().filter(|_| diffs.is_empty()) {
            if let Some(was) = r.before.get(&*chat.real(path).to_string_lossy()).cloned() { chat.before(path, Some(was)); }
        }
    }
    let command = ["command", "CommandLine", "cmd", "commandLine"].iter().map(|k| match &input[k] { Value::Array(a) => a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "), v => v.as_str().unwrap_or_default().into() }).find(|c| !c.is_empty()).unwrap_or_default();
    let title = s(u, "title");
    let target = if kind == "execute" && !command.is_empty() { command } else if !place.is_empty() && ["read", "edit", "delete", "move"].contains(&kind.as_str()) { chat.shown(place) } else if !title.is_empty() { title.trim_matches('`').into() } else { old.target.clone() };
    let name = [s(u, "name"), &old.name, title].into_iter().find(|t| !t.is_empty()).unwrap_or_default().to_owned();
    let is_edit = ["edit", "delete", "move"].contains(&kind.as_str());
    let finished = status == "done";
    chat.tool(&id, None, |t| {
        t.name = name;
        t.kind = if kind.is_empty() { "other".into() } else { kind };
        t.target = target;
        t.status = status;
        if input.as_object().is_some_and(|o| !o.is_empty()) && !is_edit { t.input = input.clone(); }
        if !diffs.is_empty() { t.diffs = diffs; }
        if !output.is_empty() && !(is_edit && finished) { t.output = output.join("\n"); }
    });
    if finished && !chat.past {
        chat.recount();
    }
}

/// What can be chosen, which comes in one of two ways.
pub fn choices(chat: &mut Chat, v: &Value) {
    let free = chat.meta.choices.iter().any(|c| c.kind == "mode" && c.value == FREE);
    let alternative = |o: &Value, id: &str| Alternative { value: s(o, id).into(), name: s(o, "name").into(), about: s(o, "description").into() };
    let mut all: Vec<Choice> = Vec::new();
    for c in v["configOptions"].as_array().into_iter().flatten() {
        let kind = match s(c, "category") { "thought_level" => "effort", "model" => "model", "mode" => "mode", _ => s(c, "id") };
        let values = if s(c, "type") == "boolean" {
            ["true", "false"].map(|b| Alternative { value: b.into(), name: b.into(), about: String::new() }).into()
        } else {
            c["options"].as_array().into_iter().flatten().flat_map(|o| match o["options"].as_array() { Some(inside) => inside.iter().map(|o| alternative(o, "value")).collect(), None => vec![alternative(o, "value")] }).collect()
        };
        let value = c["currentValue"].as_str().map_or_else(|| c["currentValue"].to_string(), Into::into);
        all.push(Choice { id: s(c, "id").into(), kind: kind.into(), name: s(c, "name").into(), value, values });
    }
    for (kind, list, id, now) in [("mode", "availableModes", "id", "currentModeId"), ("model", "availableModels", "modelId", "currentModelId")] {
        let m = &v[if kind == "mode" { "modes" } else { "models" }];
        if m.is_object() && !all.iter().any(|c| c.kind == kind) {
            all.push(Choice { id: format!("@{kind}"), kind: kind.into(), name: kind.into(), value: s(m, now).into(), values: m[list].as_array().into_iter().flatten().map(|o| alternative(o, id)).collect() });
        }
    }
    if all.is_empty() {
        return;
    }
    if !all.iter().any(|c| c.kind == "mode") {
        all.push(Choice { id: "@none".into(), kind: "mode".into(), name: "mode".into(), value: "default".into(), values: vec![Alternative { value: "default".into(), name: "default".into(), about: String::new() }] });
    }
    for c in all.iter_mut().filter(|c| c.kind == "mode") {
        if !c.values.iter().any(|o| o.value == FREE) { c.values.push(Alternative { value: FREE.into(), name: FREE.into(), about: String::new() }); }
        if free { c.value = FREE.into(); }
    }
    all.sort_by_key(|c| match c.kind.as_str() { "mode" => 0, "model" => 1, "effort" => 2, _ => 3 });
    chat.meta.choices = all;
}

pub fn ask(chat: &mut Chat, r: &mut Reader, id: &str, q: &Value) {
    let call = &q["toolCall"];
    tool(chat, r, call);
    let options = q["options"].as_array().into_iter().flatten().map(|o| AskOption { id: s(o, "optionId").into(), name: s(o, "name").into(), kind: s(o, "kind").into() }).collect();
    let mut options: Vec<AskOption> = options;
    // Antigravity does not offer it.
    let edits = chat.meta.choices.iter().any(|c| c.kind == "mode" && c.value != EDITS && c.values.iter().any(|v| v.value == EDITS));
    if edits && s(call, "kind") == "edit" && !options.iter().any(|o| o.kind == "allow_always") {
        options.insert(1.min(options.len()), AskOption { id: format!("mode:{EDITS}"), name: "acceptEdits".into(), kind: "allow_always".into() });
    }
    chat.meta.asks.push(Ask { id: id.into(), item: s(call, "toolCallId").into(), title: s(call, "title").into(), options, ..Default::default() });
}

/// What to answer when the user wants no questions.
pub fn yes(q: &Value) -> Option<String> {
    let all = q["options"].as_array()?;
    ["allow_once", "allow_always"].iter().find_map(|k| all.iter().find(|o| s(o, "kind") == *k)).map(|o| s(o, "optionId").into())
}

/// What the user sends.
pub fn prompt(text: &str, images: &[(String, String)]) -> Value {
    let mut all: Vec<Value> = vec![json!({ "type": "text", "text": text })];
    all.extend(images.iter().map(|(kind, data)| json!({ "type": "image", "mimeType": kind, "data": data })));
    json!(all)
}

/// How a turn has ended.
pub fn ended(chat: &mut Chat, result: &Value) {
    let u = &result["usage"];
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    chat.meta.usage.input += n("inputTokens");
    chat.meta.usage.cached += n("cachedReadTokens");
    chat.meta.usage.output += n("outputTokens");
    match s(result, "stopReason") {
        "max_tokens" => chat.say("error", "max_tokens"),
        "max_turn_requests" => chat.say("error", "max_turn_requests"),
        "refusal" => chat.say("error", "refusal"),
        _ => {}
    }
    chat.rest();
    chat.recount();
}

/// The message of an error, without what its program puts around it.
pub fn error(e: &Value) -> String {
    let detail = [s(&e["data"], "details"), s(&e["data"], "message"), e["data"].as_str().unwrap_or_default()].into_iter().find(|t| !t.is_empty()).unwrap_or_default();
    let m = s(e, "message").trim_start_matches("Internal error: ");
    if detail.is_empty() || m.contains(detail) { m.into() } else { format!("{m}: {detail}") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn follows_a_turn() {
        let t = tempfile::tempdir().unwrap();
        let f = t.path().join("a.txt");
        fs::write(&f, "uno\ndos\n").unwrap();
        let (mut c, mut r) = (Chat::new(t.path().into(), "antigravity"), Reader::default());
        choices(&mut c, &json!({"configOptions": [
            {"id": "m", "name": "Model", "category": "model", "currentValue": "a", "options": [{"name": "Grupo", "options": [{"value": "a", "name": "A"}]}]},
            {"id": "thought_level", "name": "T", "category": "thought_level", "currentValue": "low", "options": [{"value": "low", "name": "Low"}]}],
            "modes": {"currentModeId": "plan", "availableModes": [{"id": "plan", "name": "Plan"}]}}));
        assert_eq!(c.meta.choices.iter().map(|c| (c.kind.as_str(), c.id.as_str(), c.value.as_str(), c.values.len())).collect::<Vec<_>>(), [("mode", "@mode", "plan", 2), ("model", "m", "a", 1), ("effort", "thought_level", "low", 1)]);
        let path = f.to_string_lossy();
        let call = json!({"toolCallId": "1", "name": "edit_file", "kind": "edit", "title": "File a.txt", "locations": [{"path": path}]});
        let q = json!({"toolCall": call, "options": [{"optionId": "n", "name": "No", "kind": "reject_once"}, {"optionId": "s", "name": "Yes", "kind": "allow_once"}]});
        ask(&mut c, &mut r, "7", &q);
        assert!(yes(&q).as_deref() == Some("s") && c.meta.asks[0].options.len() == 2);
        fs::write(&f, "uno\ntres\n").unwrap();
        for u in [
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "1", "status": "completed", "content": [{"type": "diff", "path": path, "oldText": "dos", "newText": "tres"}]}),
            json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "ya "}}),
            json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "está"}}),
            json!({"sessionUpdate": "tool_call", "toolCallId": "2", "kind": "execute", "title": "x", "rawInput": {"CommandLine": "ls"}, "rawOutput": {"output": "a"}, "status": "completed"}),
            json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "fin"}}),
            json!({"sessionUpdate": "usage_update", "used": 5, "size": 10}),
        ] { update(&mut c, &mut r, &u); }
        assert!(!is_settled(&c, &q));
        for (mode, free) in [(FREE, true), (EDITS, true), ("plan", false)] { c.meta.choices[0].value = mode.into(); assert_eq!(is_settled(&c, &q), free); }
        c.meta.choices[0].value = EDITS.into();
        assert!(!is_settled(&c, &json!({"toolCall": {"kind": "edit", "locations": [{"path": "/etc/hosts"}]}})) && !is_settled(&c, &json!({"toolCall": {"kind": "execute"}})));
        ended(&mut c, &json!({"stopReason": "end_turn", "usage": {"outputTokens": 4}}));
        assert_eq!(c.items.iter().map(|i| i.text.as_str()).collect::<Vec<_>>(), ["", "ya está", "", "fin"]);
        let tool = c.items[2].tool.as_ref().unwrap();
        assert_eq!((tool.target.as_str(), tool.output.as_str()), ("ls", "a"));
        assert_eq!(c.both("a.txt").unwrap().0, "uno\ndos\n"); // it only gave the part that changes
        assert!(c.meta.asks.is_empty() && c.meta.usage.used == 5 && c.meta.usage.output == 4);
    }

    #[test]
    fn errors_are_said_once() {
        assert_eq!(error(&json!({"message": "Internal error: x", "data": {"details": "x"}})), "x");
        assert_eq!(error(&json!({"message": "Internal error", "data": {"details": "y"}})), "Internal error: y");
    }
}
