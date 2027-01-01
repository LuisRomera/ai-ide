//! Agents that read and change the project: Claude Code, Antigravity, OpenCode and others that speak
//! the Agent Client Protocol, and any model through its API.
//!
//! Each one talks in its own way; here it becomes the conversation of [`chat`], the only one the UI knows.

pub mod acp;
pub mod api;
pub mod chat;
pub mod claude;
pub mod ide;

use crate::{config::Config, debug::split, invalid, tools, Result};
use serde::{Deserialize, Serialize};
use std::{fs, path::{Path, PathBuf}, process::Command};

/// One that is installed by itself, and how.
struct Known { id: &'static str, name: &'static str, program: &'static str, acp: &'static [&'static str], login: &'static str, resume: &'static str, unix: &'static str, windows: &'static str }

const KNOWN: [Known; 3] = [
    Known {
        id: "claude", name: "Claude Code", program: "claude", acp: &[], login: "claude auth login", resume: "claude --resume",
        unix: "curl -fsSL https://claude.ai/install.sh | bash",
        windows: "powershell -NoProfile -ExecutionPolicy Bypass -Command \"irm https://claude.ai/install.ps1 | iex\"",
    },
    Known {
        id: "antigravity", name: "Antigravity", program: "agy", acp: &["acp", "--process-per-session", "--cli_dir_name=ai-ide"], login: "agy login", resume: "agy --conversation",
        unix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        windows: "powershell -NoProfile -ExecutionPolicy Bypass -Command \"irm https://antigravity.google/cli/install.ps1 | iex\"",
    },
    Known {
        id: "opencode", name: "OpenCode", program: "opencode", acp: &["acp"], login: "opencode auth login", resume: "opencode --session",
        unix: "curl -fsSL https://opencode.ai/v2/install | bash",
        windows: "winget install --id Anomaly.OpenCode --exact",
    },
];

#[derive(Serialize)]
pub struct Agent {
    pub id: String,
    pub name: String,
    /// `claude`, `acp` or `api`.
    pub kind: &'static str,
    pub installed: bool,
    /// Commands for a terminal; empty when there is none.
    pub install: String,
    pub login: String,
    pub resume: String,
    pub renames: bool,
}

/// An agent of the user that speaks the Agent Client Protocol.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Custom { pub id: String, pub name: String, pub command: String }

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Saved { pub providers: Vec<api::Provider>, pub custom: Vec<Custom> }

pub fn saved(config: &Config) -> Saved {
    fs::read(config.dir().join("agents.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
pub fn save(config: &Config, s: &Saved) -> Result<()> {
    // It has keys.
    crate::k8s::private(&config.dir().join("agents.json"), &serde_json::to_vec_pretty(s).map_err(std::io::Error::from)?)
}

pub fn list(config: &Config) -> Vec<Agent> {
    let saved = saved(config);
    let mut all: Vec<Agent> = KNOWN.iter().map(|k| Agent {
        id: k.id.into(), name: k.name.into(), kind: if k.acp.is_empty() { "claude" } else { "acp" }, installed: tools::which(k.program).is_some(),
        install: if cfg!(windows) { k.windows } else { k.unix }.into(), login: k.login.into(), resume: k.resume.into(), renames: k.acp.is_empty(),
    }).collect();
    all.push(Agent { id: "api".into(), name: "API".into(), kind: "api", installed: !saved.providers.is_empty(), install: String::new(), login: String::new(), resume: String::new(), renames: true });
    all.extend(saved.custom.into_iter().map(|c| Agent {
        installed: split(&c.command).first().is_some_and(|p| tools::which(p).is_some()),
        id: c.id, name: c.name, kind: "acp", install: String::new(), login: String::new(), resume: String::new(), renames: false,
    }));
    all
}

/// Variables that Claude Code leaves to its children, and that would make another one think it is inside the first.
const INHERITED: [&str; 6] = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_EXECPATH"];

pub fn command(program: &str, args: &[String], dir: &Path) -> Result<Command> {
    let Some(path) = tools::which(program) else { return invalid(format!("No está instalado: {program}")) };
    let mut c = crate::command(path);
    c.args(args).current_dir(dir).envs(tools::env());
    for v in INHERITED {
        c.env_remove(v);
    }
    Ok(c)
}

/// What the user has in the settings of Antigravity is for the terminal, where it may do everything
/// without asking. Here that is for the mode of each conversation to say, so it has its own copy of them.
fn antigravity_settings(home: &Path) -> Result<()> {
    let dir = home.join(".gemini/antigravity-cli");
    let mut v: serde_json::Value = fs::read(dir.join("settings.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).filter(serde_json::Value::is_object).unwrap_or_else(|| serde_json::json!({}));
    v["toolPermission"] = "request-review".into();
    if !v["permissions"].is_object() { v["permissions"] = serde_json::json!({}); }
    let ask = &mut v["permissions"]["ask"];
    if !ask.is_array() { *ask = serde_json::json!([]); }
    ask.as_array_mut().into_iter().for_each(|a| a.push("write_file(*)".into()));
    let own = dir.join("ai-ide");
    fs::create_dir_all(&own)?;
    Ok(fs::write(own.join("settings.json"), v.to_string())?)
}

/// The command of an agent that speaks the Agent Client Protocol.
pub fn acp_command(config: &Config, id: &str, dir: &Path) -> Result<Command> {
    if let Some(k) = KNOWN.iter().find(|k| k.id == id && !k.acp.is_empty()) {
        if id == "antigravity" { antigravity_settings(&dirs::home_dir().unwrap_or_default())?; }
        return command(k.program, &k.acp.iter().map(|a| a.to_string()).collect::<Vec<_>>(), dir);
    }
    let Some(c) = saved(config).custom.into_iter().find(|c| c.id == id) else { return invalid(format!("Agente desconocido: {id}")) };
    let words = split(&c.command);
    let Some((program, args)) = words.split_first() else { return invalid("Falta el comando") };
    command(program, args, dir)
}

/// Deletes a conversation of Antigravity, which its protocol cannot do.
pub fn clean(id: &str, session: &str) -> Result<bool> {
    if id != "antigravity" || !is_id(session) {
        return Ok(false);
    }
    let mut said = String::new();
    // Its process may take a moment to let it go.
    for wait in [0, 300, 1000, 2000] {
        std::thread::sleep(std::time::Duration::from_millis(wait));
        let c = command("agy", &["conversations", "clean", "--yes", session].map(String::from), &std::env::temp_dir())?;
        said = crate::cli::output(c, None, std::time::Duration::from_secs(20), |t| crate::Error::Invalid(t.trim().into()))?;
        if said.contains("Deleted") { return Ok(true); }
    }
    invalid(if said.contains("locked or marked active") { "Esa conversación está abierta en otro Antigravity. Ciérrala antes" } else { said.trim() })
}

/// Names of files are made with them.
pub fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() < 100 && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)) && !s.starts_with('-')
}

pub fn new_id() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b[6] = b[6] & 0x0f | 0x40;
    b[8] = b[8] & 0x3f | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

pub fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

// ---------- Instructions ----------

#[derive(Serialize)]
pub struct Instructions { pub path: String, pub exists: bool, pub lines: usize }

/// The files where a project tells agents how to work.
pub fn instructions(root: &Path) -> Vec<Instructions> {
    ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "GEMINI.md"].into_iter().map(|p| {
        let text = fs::read_to_string(root.join(p)).ok();
        Instructions { path: p.into(), exists: text.is_some(), lines: text.map_or(0, |t| t.lines().count()) }
    }).filter(|i| i.exists || ["CLAUDE.md", "AGENTS.md"].contains(&i.path.as_str())).collect()
}

/// Claude Code only reads `CLAUDE.md`, and the others `AGENTS.md`. Gives what an agent would not see by itself.
pub fn unseen(root: &Path, agent: &str) -> Option<String> {
    let claude = ["CLAUDE.md", ".claude/CLAUDE.md"];
    let others = ["AGENTS.md", "GEMINI.md"];
    // OpenCode reads both, and nobody knows what one of the user does.
    let (own, rest): (&[&str], &[&str]) = match agent { "claude" => (&claude, &others[..1]), "antigravity" => (&others, &claude), _ => return None };
    if own.iter().any(|p| root.join(p).is_file()) {
        return None;
    }
    read_instructions(root, rest)
}

/// Those of the project, for an agent that reads none by itself.
pub fn all_instructions(root: &Path) -> Option<String> {
    let home = dirs::home_dir().map(|h| h.join(".claude")).and_then(|h| read_instructions(&h, &["CLAUDE.md"]));
    let all: Vec<String> = home.into_iter().chain(read_instructions(root, &["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"])).collect();
    (!all.is_empty()).then(|| all.join("\n\n"))
}

fn read_instructions(root: &Path, names: &[&str]) -> Option<String> {
    let mut seen = Vec::new();
    let all: Vec<String> = names.iter().filter_map(|n| with_imports(&root.join(n), &mut seen, 0).map(|t| format!("# {n}\n\n{t}"))).collect();
    (!all.is_empty()).then(|| all.join("\n\n"))
}

/// The text of a file, with those it names as `@other.md` in their place.
fn with_imports(path: &Path, seen: &mut Vec<PathBuf>, depth: usize) -> Option<String> {
    let real = path.canonicalize().ok()?;
    if seen.contains(&real) || depth > 4 || fs::metadata(&real).ok()?.len() > 400_000 {
        return None;
    }
    let text = fs::read_to_string(&real).ok()?;
    seen.push(real);
    let (mut out, mut code) = (String::new(), false);
    for line in text.lines() {
        code ^= line.trim_start().starts_with("```");
        let named = line.trim().strip_prefix('@').filter(|n| !code && !n.is_empty() && !n.contains(char::is_whitespace));
        let other = named.map(|n| match n.strip_prefix("~/") { Some(r) => dirs::home_dir().unwrap_or_default().join(r), None => path.parent().unwrap_or(path).join(n) });
        match other.filter(|o| o.is_file()) {
            Some(o) => out += &with_imports(&o, seen, depth + 1).unwrap_or_default(),
            None => out += line,
        }
        out.push('\n');
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instructions_reach_every_agent() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        assert!(unseen(r, "claude").is_none());
        fs::write(r.join("AGENTS.md"), "uno\n@otro.md\n```\n@otro.md\n```\n").unwrap();
        fs::write(r.join("otro.md"), "dos\n@AGENTS.md\n").unwrap();
        let t = unseen(r, "claude").unwrap();
        assert!(t.contains("uno\ndos\n") && t.contains("```\n@otro.md\n```"), "{t}");
        assert!(unseen(r, "antigravity").is_none() && unseen(r, "opencode").is_none());
        fs::write(r.join("CLAUDE.md"), "@AGENTS.md\n").unwrap();
        assert!(unseen(r, "claude").is_none());
        let all = read_instructions(r, &["AGENTS.md", "CLAUDE.md"]).unwrap();
        assert_eq!(all.matches("uno").count(), 1);
        assert_eq!(instructions(r).len(), 2);
    }

    #[test]
    fn antigravity_asks_without_touching_what_the_user_has() {
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join(".gemini/antigravity-cli");
        fs::create_dir_all(&dir).unwrap();
        let theirs = r#"{"toolPermission":"always-proceed","model":"x","permissions":{"deny":["command(rm)"]}}"#;
        fs::write(dir.join("settings.json"), theirs).unwrap();
        antigravity_settings(t.path()).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&fs::read(dir.join("ai-ide/settings.json")).unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({"toolPermission": "request-review", "model": "x", "permissions": {"deny": ["command(rm)"], "ask": ["write_file(*)"]}}));
        assert_eq!(fs::read_to_string(dir.join("settings.json")).unwrap(), theirs);
    }

    #[test]
    fn ids() {
        assert!(is_id(&new_id()) && new_id() != new_id() && is_id("ses_d2ee9924") && !is_id("../a") && !is_id("") && !is_id("-rf"));
    }
}
