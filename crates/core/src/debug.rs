//! Debug adapters (DAP) and how to start each kind of program under one.

use crate::{invalid, python, resolve, run, tools, Error, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::{Path, PathBuf}};

pub struct Adapter {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Talks over a local port, whose number replaces `{port}` in the arguments.
    pub tcp: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct Plan {
    pub adapter: String,
    /// Arguments of the DAP `launch` request.
    pub launch: Value,
    /// Runs first, and must succeed.
    pub build: Option<String>,
    /// After building, ask [`cargo_binary`] which program to debug.
    pub cargo: Option<Vec<String>>,
    /// Folder for `build`, relative to the project.
    pub cwd: String,
    /// Tool that has to be installed first.
    pub install: Option<&'static str>,
}

pub fn adapter(kind: &str, root: &Path) -> Result<Adapter> {
    let need = |p: &str| tools::which(p).ok_or_else(|| Error::Invalid(format!("Hace falta {p}, que no está instalado")));
    let base = tools::dir();
    let mut env: BTreeMap<String, String> =
        tools::env().into_iter().map(|(k, v)| (k.to_string(), v.to_string_lossy().into_owned())).collect();
    let (program, args, tcp): (PathBuf, Vec<String>, bool) = match kind {
        "python" => {
            env.insert("PYTHONPATH".into(), base.join("debugpy").to_string_lossy().into_owned());
            let Some(py) = python::interpreter(root, root) else { return invalid("No se encuentra Python") };
            (py, vec!["-m".into(), "debugpy.adapter".into()], false)
        }
        "node" => {
            let server = base.join("js-debug/js-debug/src/dapDebugServer.js").to_string_lossy().into_owned();
            (need("node")?, vec![server, "{port}".into(), "127.0.0.1".into()], true)
        }
        "lldb" => (base.join(if cfg!(windows) { "codelldb/adapter/codelldb.exe" } else { "codelldb/adapter/codelldb" }), vec!["--port".into(), "{port}".into()], true),
        // rust-gdb is gdb plus the printers for Rust's own types.
        "gdb" => (tools::which("rust-gdb").map_or_else(|| need("gdb"), Ok)?, vec!["-q".into(), "-i".into(), "dap".into()], false),
        "go" => (need("dlv")?, vec!["dap".into(), "--listen=127.0.0.1:{port}".into()], true),
        _ => return invalid(format!("Depurador desconocido: {kind}")),
    };
    Ok(Adapter { program, args, env, tcp })
}

/// CodeLLDB when installed, else a gdb recent enough to speak DAP.
fn native() -> (&'static str, Option<&'static str>) {
    if tools::installed("codelldb") {
        return ("lldb", None);
    }
    let gdb = tools::which("gdb").and_then(|g| crate::command(g).arg("--version").output().ok());
    let major = gdb.and_then(|o| {
        let first = String::from_utf8_lossy(&o.stdout).lines().next()?.to_owned();
        first.rsplit(' ').next()?.split('.').next()?.parse::<u32>().ok()
    });
    if major.is_some_and(|v| v >= 14) { ("gdb", None) } else { ("lldb", Some("codelldb")) }
}

fn native_launch(adapter: &str, program: &str, args: &[String], cwd: &Path) -> Value {
    let mut v = json!({ "program": program, "args": args, "cwd": cwd });
    if adapter == "lldb" {
        v["terminal"] = "integrated".into();
        v["sourceLanguages"] = json!(["rust", "cpp"]);
    }
    v
}

fn missing(id: &'static str) -> Option<&'static str> {
    (!tools::installed(id)).then_some(id)
}

fn python_launch(root: &Path, target: Value, args: &[String], cwd: &Path) -> Plan {
    let mut launch = json!({
        "args": args, "cwd": cwd, "console": "integratedTerminal", "justMyCode": false, "redirectOutput": false,
        "python": python::interpreter(root, cwd), "env": { "PYTHONUNBUFFERED": "1", "PYTHONPATH": python::search_path(root, cwd) },
    });
    launch.as_object_mut().unwrap().extend(target.as_object().cloned().unwrap_or_default());
    Plan { adapter: "python".into(), launch, install: missing("debugpy"), ..Default::default() }
}

fn node_launch(extra: Value, cwd: &Path) -> Plan {
    let mut launch = json!({ "type": "pwa-node", "request": "launch", "name": "Node", "cwd": cwd, "console": "integratedTerminal", "skipFiles": ["<node_internals>/**"] });
    launch.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
    Plan { adapter: "node".into(), launch, install: missing("js-debug"), ..Default::default() }
}

pub fn for_file(root: &Path, rel: &str) -> Result<Plan> {
    let path = resolve(root, rel)?;
    let dir = path.parent().unwrap_or(root).to_path_buf();
    let file = path.to_string_lossy().into_owned();
    let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    let compiled = |compiler: String| -> Result<Plan> {
        let (adapter, install) = native();
        let stem = path.file_stem().unwrap_or_default().to_string_lossy();
        std::fs::create_dir_all(run::scratch(root))?;
        let exe = if cfg!(windows) { ".exe" } else { "" };
        let out = run::scratch(root).join(format!("{stem}-{ext}-debug{exe}")).to_string_lossy().into_owned();
        Ok(Plan {
            adapter: adapter.into(),
            launch: native_launch(adapter, &out, &[], &dir),
            build: Some(format!("{compiler} {} -o {}", run::quote(&file), run::quote(&out))),
            cwd: crate::relative(root, &dir),
            install,
            ..Default::default()
        })
    };
    let (cc, cxx) = if cfg!(windows) { ("gcc", "g++") } else { ("cc", "c++") };
    match ext.as_str() {
        "py" => Ok(python_launch(root, json!({ "program": file }), &[], &dir)),
        "js" | "mjs" | "cjs" => Ok(node_launch(json!({ "program": file }), &dir)),
        "ts" | "mts" | "cts" | "tsx" => {
            Ok(node_launch(json!({ "runtimeExecutable": "npx", "runtimeArgs": ["--yes", "tsx", file] }), &dir))
        }
        "java" => Ok(Plan { adapter: "java".into(), launch: json!({ "file": file }), install: missing("jdtls"), ..Default::default() }),
        "go" => Ok(Plan {
            adapter: "go".into(),
            launch: json!({ "mode": "debug", "program": file, "cwd": dir }),
            install: if tools::which("dlv").is_some() { None } else { Some("dlv") },
            ..Default::default()
        }),
        "c" => compiled(format!("{cc} -g -O0 -Wall")),
        "cpp" | "cc" | "cxx" => compiled(format!("{cxx} -std=c++20 -g -O0 -Wall")),
        "rs" => compiled("rustc --edition 2021 -g".into()),
        _ => invalid("Todavía no se puede depurar este tipo de archivo"),
    }
}

/// Works out how to debug a run configuration, already filled in.
pub fn for_config(root: &Path, c: &run::RunConfig) -> Result<Plan> {
    let mut plan = if c.type_ == "file" || c.type_ == "java" {
        let script = Path::new(&c.cwd).join(c.values.get("script").map_or("", String::as_str));
        let mut plan = for_file(root, &script.to_string_lossy())?;
        let args = c.values.get("args").map_or("", String::as_str);
        plan.launch["args"] = if plan.adapter == "java" { args.into() } else { json!(split(args)) };
        if let Some(vm) = c.values.get("vm") {
            plan.launch["vmArgs"] = vm.as_str().into();
        }
        plan
    } else {
        for_command(root, &c.command, &c.cwd)?
    };
    if !c.vars.is_empty() {
        let mut env = plan.launch["env"].as_object().cloned().unwrap_or_default();
        env.extend(c.vars.iter().map(|(k, v)| (k.clone(), v.as_str().into())));
        plan.launch["env"] = env.into();
    }
    Ok(plan)
}

/// Works out how to debug a command.
pub fn for_command(root: &Path, command: &str, cwd: &str) -> Result<Plan> {
    let dir = resolve(root, cwd)?;
    let words = split(command);
    let Some((first, rest)) = words.split_first() else { return invalid("El comando está vacío") };
    let rest = rest.to_vec();
    let program = Path::new(first).file_stem().unwrap_or_default().to_string_lossy().into_owned();
    match program.as_str() {
        "python" | "python3" => {
            // The interpreter's own options come first; two of them take a value.
            let mut at = 0;
            while rest.get(at).is_some_and(|a| a.starts_with('-') && a != "-m" && a != "-c") {
                at += if ["-X", "-W"].contains(&rest[at].as_str()) { 2 } else { 1 };
            }
            let (options, rest) = rest.split_at(at.min(rest.len()));
            let mut plan = match rest.split_first() {
                Some((m, args)) if m == "-m" && !args.is_empty() => python_launch(root, json!({ "module": args[0] }), &args[1..], &dir),
                Some((file, args)) if !file.starts_with('-') => python_launch(root, json!({ "program": dir.join(file) }), args, &dir),
                _ => return invalid("No sé cómo depurar este comando de Python"),
            };
            let interpreter = if first.contains(['/', '\\']) { json!(first) } else { plan.launch["python"].take() };
            plan.launch["python"] = std::iter::once(interpreter).chain(options.iter().filter(|o| *o != "-u").map(|o| json!(o))).collect();
            Ok(plan)
        }
        "node" => match rest.split_first() {
            Some((file, args)) if !file.starts_with('-') => Ok(node_launch(json!({ "program": dir.join(file), "args": args }), &dir)),
            _ => Ok(node_launch(json!({ "runtimeExecutable": "node", "runtimeArgs": rest }), &dir)),
        },
        "npm" | "pnpm" | "yarn" | "npx" | "bunx" | "tsx" | "bun" => Ok(node_launch(json!({ "runtimeExecutable": first, "runtimeArgs": rest }), &dir)),
        "cargo" if matches!(rest.first().map(String::as_str), Some("run" | "r")) => {
            let at = rest.iter().position(|a| a == "--").unwrap_or(rest.len());
            let build: Vec<String> = rest[1..at].to_vec();
            let args = rest.get(at + 1..).unwrap_or_default();
            let (adapter, install) = native();
            Ok(Plan {
                adapter: adapter.into(),
                launch: native_launch(adapter, "", args, &dir),
                build: Some(std::iter::once("cargo build".to_string()).chain(build.iter().map(|a| run::quote(a))).collect::<Vec<_>>().join(" ")),
                cargo: Some(build),
                cwd: cwd.into(),
                install,
            })
        }
        "go" if rest.first().is_some_and(|a| a == "run") && rest.len() > 1 => Ok(Plan {
            adapter: "go".into(),
            launch: json!({ "mode": "debug", "program": dir.join(&rest[1]), "args": &rest[2..], "cwd": dir }),
            install: if tools::which("dlv").is_some() { None } else { Some("dlv") },
            ..Default::default()
        }),
        "go" if rest.first().is_some_and(|a| a == "test") => {
            // dlv compiles one package and gives the test program its own options.
            let package = rest.iter().skip(1).rfind(|a| a.starts_with('.')).cloned().unwrap_or(".".into());
            if package.ends_with("...") {
                return invalid("Para depurar pruebas de Go, elige un solo paquete, por ejemplo ./internal/x");
            }
            let filter = rest.iter().position(|a| a == "-run").and_then(|i| rest.get(i + 1));
            let args: Vec<&str> = ["-test.v"].into_iter().chain(filter.iter().flat_map(|f| ["-test.run", f.as_str()])).collect();
            Ok(Plan {
                adapter: "go".into(),
                launch: json!({ "mode": "test", "program": dir.join(package), "args": args, "cwd": dir }),
                install: if tools::which("dlv").is_some() { None } else { Some("dlv") },
                ..Default::default()
            })
        }
        // Compile, then run.
        "cc" | "c++" | "gcc" | "g++" | "clang" | "clang++" | "rustc" if words.iter().filter(|w| *w == "&&").count() == 1 => {
            let at = words.iter().position(|w| w == "&&").unwrap();
            let Some((program, args)) = words[at + 1..].split_first() else { return invalid("Falta el programa que se ejecuta") };
            let (adapter, install) = native();
            Ok(Plan {
                adapter: adapter.into(),
                launch: native_launch(adapter, &dir.join(program).to_string_lossy(), args, &dir),
                build: Some(words[..at].iter().map(|w| run::quote(w)).collect::<Vec<_>>().join(" ")),
                cwd: cwd.into(),
                install,
                ..Default::default()
            })
        }
        _ => invalid(format!("No sé cómo depurar «{command}». Depura el archivo principal con «Archivo actual»")),
    }
}

/// The program `cargo build` with these arguments produces.
pub fn cargo_binary(root: &Path, cwd: &str, args: &[String]) -> Result<String> {
    let dir = resolve(root, cwd)?;
    let Some(cargo) = tools::which("cargo") else { return invalid("No se encuentra cargo") };
    let out = crate::command(cargo).arg("build").args(args).arg("--message-format=json").current_dir(dir).envs(tools::env()).output()?;
    let mut found: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|m| m["target"]["kind"].as_array().is_some_and(|k| k.iter().any(|k| k == "bin" || k == "example")))
        .filter_map(|m| m["executable"].as_str().map(str::to_owned))
        .collect();
    match found.len() {
        0 => invalid("El proyecto no genera ningún programa ejecutable"),
        1 => Ok(found.remove(0)),
        _ => invalid("El proyecto tiene varios programas. Crea una configuración con «cargo run --bin nombre»"),
    }
}

/// Splits a simple command line; enough for commands without shell operators.
pub(crate) fn split(command: &str) -> Vec<String> {
    let (mut out, mut word, mut open, mut quote) = (Vec::new(), String::new(), false, None);
    for c in command.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (None, '"' | '\'') => {
                quote = Some(c);
                open = true;
            }
            (None, c) if c.is_whitespace() => {
                if open {
                    out.push(std::mem::take(&mut word));
                    open = false;
                }
            }
            (_, c) => {
                word.push(c);
                open = true;
            }
        }
    }
    if open {
        out.push(word);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_from_commands() {
        let root = std::env::temp_dir();
        assert_eq!(split(r#"a "b c" '' d'e f'"#), ["a", "b c", "", "de f"]);
        let p = for_command(&root, "python3 -u app.py --x 'a b'", "").unwrap();
        assert_eq!((p.adapter.as_str(), &p.launch["args"]), ("python", &json!(["--x", "a b"])));
        assert_eq!(p.launch["program"], json!(root.join("app.py")));
        assert_eq!(for_command(&root, "python3 -m pytest -q", "").unwrap().launch["module"], "pytest");
        let p = for_command(&root, "cargo run --bin x -- 1 2", "").unwrap();
        let build = format!("cargo build {}", ["--bin", "x"].map(run::quote).join(" "));
        assert_eq!((p.build, &p.launch["args"]), (Some(build), &json!(["1", "2"])));
        assert!(for_command(&root, "make all", "").is_err());
        let p = for_command(&root, "/v/bin/python -u -X dev -O -m flask run", "").unwrap();
        assert_eq!((&p.launch["module"], &p.launch["python"]), (&json!("flask"), &json!(["/v/bin/python", "-X", "dev", "-O"])));
        let p = for_command(&root, "cc -g 'a b.c' -o x && x 1", "").unwrap();
        assert_eq!((&p.launch["program"], &p.launch["args"]), (&json!(root.join("x")), &json!(["1"])));
        assert_eq!(p.build.unwrap(), ["cc", "-g", "a b.c", "-o", "x"].map(run::quote).join(" "));
        assert_eq!(for_command(&root, "go test -v -run X ./a", "").unwrap().launch["args"], json!(["-test.v", "-test.run", "X"]));
    }
}
