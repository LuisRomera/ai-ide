//! Which language server to use for each language.

use crate::{project, python, tools};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Editor language ids, commands in order of preference, how to install the first one.
#[rustfmt::skip]
const SERVERS: &[(&[&str], &[&str], &str)] = &[
    (&["rust"], &["rust-analyzer"], "rustup component add rust-analyzer"),
    (&["python"], &["basedpyright-langserver --stdio", "pyright-langserver --stdio", "pylsp"], "npm install -g pyright"),
    (&["typescript", "javascript"], &["typescript-language-server --stdio"], "npm install -g typescript typescript-language-server"),
    (&["go"], &["gopls"], "go install golang.org/x/tools/gopls@latest"),
    (&["c", "cpp", "objective-c"], &["clangd"], "Instala clangd (LLVM)"),
    (&["java"], &["jdtls"], "Instala Eclipse JDT Language Server (jdtls)"),
    (&["kotlin"], &["kotlin-lsp --stdio", "kotlin-language-server"], "Instala kotlin-lsp"),
    (&["scala"], &["metals"], "coursier install metals"),
    (&["csharp"], &["csharp-ls"], "dotnet tool install -g csharp-ls"),
    (&["fsharp"], &["fsautocomplete"], "dotnet tool install -g fsautocomplete"),
    (&["php"], &["intelephense --stdio", "phpactor language-server"], "npm install -g intelephense"),
    (&["ruby"], &["ruby-lsp", "solargraph stdio"], "gem install ruby-lsp"),
    (&["lua"], &["lua-language-server"], "Instala lua-language-server"),
    (&["shell"], &["bash-language-server start"], "npm install -g bash-language-server"),
    (&["swift"], &["sourcekit-lsp"], "Incluido con Swift"),
    (&["dart"], &["dart language-server"], "Incluido con Dart"),
    (&["elixir"], &["elixir-ls", "language_server.sh"], "Instala elixir-ls"),
    (&["zig"], &["zls"], "Instala zls"),
    (&["haskell"], &["haskell-language-server-wrapper --lsp"], "ghcup install hls"),
    (&["ocaml"], &["ocamllsp"], "opam install ocaml-lsp-server"),
    (&["julia"], &["julia --startup-file=no -e \"using LanguageServer; runserver()\""], "Instala LanguageServer.jl"),
    (&["r"], &["R --no-echo -e languageserver::run()"], "install.packages(\"languageserver\")"),
    (&["clojure"], &["clojure-lsp"], "Instala clojure-lsp"),
    (&["perl"], &["perlnavigator --stdio"], "npm install -g perlnavigator-server"),
    (&["yaml"], &["yaml-language-server --stdio"], "npm install -g yaml-language-server"),
    (&["dockerfile"], &["docker-langserver --stdio"], "npm install -g dockerfile-language-server-nodejs"),
    (&["hcl"], &["terraform-ls serve"], "Instala terraform-ls"),
];

#[derive(Debug, Serialize)]
pub struct Folder {
    pub path: String,
    pub settings: Value,
}

#[derive(Debug, Default, Serialize)]
pub struct Server {
    /// Program and arguments, when one is installed.
    pub command: Option<Vec<String>>,
    pub install: Option<String>,
    /// Tool the IDE can install to get this server.
    pub tool: Option<&'static str>,
    /// `initializationOptions` for the server.
    pub init: Value,
    /// Answers to `workspace/configuration`, by section.
    pub settings: Value,
    /// Subprojects with settings of their own.
    pub folders: Vec<Folder>,
    /// Every editor language this server handles.
    pub languages: Vec<String>,
}

const TOOLS: &[(&str, &str)] =
    &[("rust", "rust-analyzer"), ("python", "pyright"), ("typescript", "typescript"), ("go", "gopls"), ("c", "clangd"), ("java", "jdtls")];

/// What can be analysed without a server of SonarQube.
const SONAR: &[&str] = &[
    "AZURERESOURCEMANAGER", "CLOUDFORMATION", "CSS", "DOCKER", "GO", "HTML", "JAVA", "JS", "JSON", "KUBERNETES", "PHP", "PYTHON", "SECRETS", "TERRAFORM", "TS", "XML", "YAML",
];

/// SonarLint goes along with the server of the language, whichever it is.
fn sonarlint(root: &Path) -> Server {
    let base = tools::dir().join("sonarlint");
    let jar = base.join("server/sonarlint-ls.jar");
    let java = tools::java_for_ide();
    let own = tools::data_dir().join("sonarlint");
    let command = java.as_ref().filter(|_| jar.is_file()).map(|java| {
        let mut c = vec![java.to_string_lossy().into_owned()];
        // Nothing about its use is sent to anybody.
        c.extend(["-Dsonarlint.telemetry.disabled=true", "-XX:-UseBASE64Intrinsics", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1", "-Xmx1g", "-jar"].map(String::from));
        c.extend([jar.to_string_lossy().into_owned(), "-stdio".into(), "-analyzers".into(), base.join("analyzers/sonarjava.jar").to_string_lossy().into_owned()]);
        c
    });
    // C and C++ cannot be understood without knowing how they are compiled.
    let compiled = ["compile_commands.json", "build/compile_commands.json", "out/compile_commands.json"].iter().map(|p| root.join(p)).find(|p| p.is_file());
    let languages: Vec<_> = SONAR.iter().copied().chain(compiled.iter().flat_map(|_| ["C", "CPP"])).collect();
    Server {
        command,
        tool: Some(if java.is_none() { "jdk" } else { "sonarlint" }),
        init: json!({
            "productKey": "ai-ide", "productName": "AI IDE", "productVersion": env!("CARGO_PKG_VERSION"), "telemetryStorage": own.join("usage"),
            "workspaceName": project::key(root), "firstSecretDetected": true, "showVerboseLogs": false, "platform": std::env::consts::OS, "architecture": std::env::consts::ARCH,
            "additionalAttributes": {}, "enableNotebooks": false, "standaloneEnabledLanguages": languages, "clientNodePath": tools::node_for_sonarlint(),
            "connections": { "sonarqube": [], "sonarcloud": [] }, "focusOnNewCode": false, "automaticAnalysis": true,
        }),
        settings: json!({ "sonarlint": { "disableTelemetry": true, "automaticAnalysis": true, "pathToCompileCommands": compiled } }),
        languages: languages.iter().map(|l| l.to_string()).collect(),
        ..Default::default()
    }
}

/// What a server needs to find in its environment.
pub fn env(language: &str) -> std::collections::BTreeMap<String, String> {
    let home = || tools::data_dir().join("sonarlint").to_string_lossy().into_owned();
    if language == "sonarlint" { [("SONARLINT_USER_HOME".to_owned(), home())].into() } else { Default::default() }
}

pub fn find(language: &str, root: &Path) -> Server {
    if language == "sonarlint" {
        return sonarlint(root);
    }
    let Some((langs, commands, install)) = SERVERS.iter().find(|s| s.0.contains(&language)) else {
        return Server::default();
    };
    let command = if langs[0] == "java" && tools::installed("jdtls") {
        // Without a JDK this is None, and the status bar offers to install it.
        jdtls()
    } else {
        commands.iter().find_map(|c| {
            let mut words = split(c);
            // The full path matters on Windows, where npm installs `.cmd` wrappers.
            words[0] = tools::which(&words[0])?.to_string_lossy().into_owned();
            Some(words)
        })
    };
    let tool = if langs[0] == "java" && tools::java_for_ide().is_none() {
        Some("jdk")
    } else {
        TOOLS.iter().find(|t| t.0 == langs[0]).map(|t| t.1)
    };
    let (init, settings) = options(langs[0], root, root);
    let folders = if langs[0] == "python" { python::subprojects(root) } else { vec![] };
    let folders = folders.into_iter().map(|path| Folder { settings: options("python", root, &root.join(&path)).1, path }).collect();
    Server {
        command,
        install: Some(install.to_string()),
        tool,
        init,
        settings,
        folders,
        languages: langs.iter().map(|l| l.to_string()).collect(),
    }
}

fn options(language: &str, root: &Path, dir: &Path) -> (Value, Value) {
    match language {
        "python" => {
            let linked: Vec<_> = python::linked(&python::packages(root, dir)).into_iter().map(|l| l.dir).collect();
            let analysis = json!({ "extraPaths": linked, "autoSearchPaths": true, "useLibraryCodeForTypes": true, "diagnosticMode": "openFilesOnly" });
            (json!({}), json!({ "python": { "pythonPath": python::interpreter(root, dir), "analysis": analysis }, "python.analysis": analysis }))
        }
        "java" => {
            let java = json!({
                "maven": { "downloadSources": true },
                "eclipse": { "downloadSources": true },
                "contentProvider": { "preferred": "fernflower" },
                "autobuild": { "enabled": true },
                "implementationsCodeLens": { "enabled": false },
                "signatureHelp": { "enabled": true },
            });
            let debug = tools::dir().join("jdtls/java-debug.jar");
            (
                json!({
                    "bundles": if debug.is_file() { json!([debug]) } else { json!([]) },
                    "extendedClientCapabilities": { "classFileContentsSupport": true, "progressReportProvider": false },
                    "settings": { "java": java },
                }),
                json!({ "java": java }),
            )
        }
        _ => (json!({}), json!({})),
    }
}

/// Eclipse JDT started directly. `{workspace}` is replaced when it is launched.
fn jdtls() -> Option<Vec<String>> {
    let base = tools::dir().join("jdtls");
    let launcher = std::fs::read_dir(base.join("plugins"))
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("org.eclipse.equinox.launcher_")))?;
    let arm = cfg!(target_arch = "aarch64");
    let config = match std::env::consts::OS {
        "macos" => if arm { "config_mac_arm" } else { "config_mac" },
        "windows" => "config_win",
        _ => if arm { "config_linux_arm" } else { "config_linux" },
    };
    let mut c = vec![tools::java_for_ide()?.to_string_lossy().into_owned()];
    c.extend(
        [
            "-Declipse.application=org.eclipse.jdt.ls.core.id1",
            "-Dosgi.bundles.defaultStartLevel=4",
            "-Declipse.product=org.eclipse.jdt.ls.core.product",
            "-Xms128m",
            "-Xmx2G",
            "-XX:+UseParallelGC",
            "-XX:TieredStopAtLevel=1",
            "--add-modules=ALL-SYSTEM",
            "--add-opens",
            "java.base/java.util=ALL-UNNAMED",
            "--add-opens",
            "java.base/java.lang=ALL-UNNAMED",
            "-jar",
        ]
        .map(String::from),
    );
    c.extend([
        launcher.to_string_lossy().into_owned(),
        "-configuration".into(),
        base.join(config).to_string_lossy().into_owned(),
        "-data".into(),
        "{workspace}".into(),
    ]);
    Some(c)
}

/// Where a server that needs one keeps its index of the project. Two servers cannot
/// share it, hence the number.
pub fn workspace(root: &Path, n: usize) -> PathBuf {
    tools::data_dir().join("workspaces").join(format!("{}-{n}", project::key(root)))
}

fn split(command: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut quoted = false;
    for c in command.chars() {
        match c {
            '"' => quoted = !quoted,
            ' ' if !quoted => out.push(String::new()),
            c => out.last_mut().unwrap().push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_quotes_and_reports_unknown() {
        assert_eq!(split("julia -e \"a; b()\""), ["julia", "-e", "a; b()"]);
        assert!(find("no-such-language", Path::new("/")).install.is_none());
        assert!(find("cpp", Path::new("/")).languages.contains(&"c".to_string()));
    }
}
