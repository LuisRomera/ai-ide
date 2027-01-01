//! Language servers, debuggers and runtimes the IDE can install for the user, without
//! administrator rights, in its own data folder. Programs already on PATH always win.

use crate::{browser, invalid, Error, Result};
use serde::Serialize;
use std::{ffi::OsString, fs, path::{Path, PathBuf}};

const PYRIGHT: &str = "1.1.414";
const TS_SERVER: &str = "6.1.0";
const JS_DEBUG: &str = "1.151.0";
const CODELLDB: &str = "1.12.3";
const CLANGD: &str = "23.1.0";
const JDTLS: &str = "1.64.0";
const JAVA_DEBUG: &str = "0.53.1";
const SONARLINT: &str = "6.6.0";
const SONARLINT_BUILD: &str = "91576";

#[derive(Debug, Serialize)]
pub struct Tool {
    pub id: &'static str,
    pub name: &'static str,
    pub gives: &'static str,
    pub download_mb: u32,
    /// Installed by the IDE, so the IDE can also remove it.
    pub installed: bool,
    /// Found elsewhere on the machine.
    pub on_system: bool,
}

/// id, name, what it gives, MB, program that shows it is already on the system
const TOOLS: &[(&str, &str, &str, u32, &str)] = &[
    ("pyright", "Python: Pyright", "Autocompletado, navegación y errores", 20, "pyright-langserver"),
    ("debugpy", "Python: debugpy", "Depurador", 4, ""),
    ("jdk", "Java: JDK 25 (Eclipse Temurin)", "Compilar y ejecutar Java, con el código fuente de la biblioteca estándar", 200, "javac"),
    ("jdtls", "Java: Eclipse JDT", "Autocompletado, navegación, errores y depurador. Necesita Java 25 o posterior", 52, "jdtls"),
    ("typescript", "JavaScript y TypeScript: servidor de lenguaje", "Navegación entre archivos y tipos de las librerías", 15, "typescript-language-server"),
    ("js-debug", "JavaScript y TypeScript: js-debug", "Depurador de Node.js y de páginas web. Necesita Node.js", 2, ""),
    ("sonarlint", "SonarLint", "Avisa de errores, código confuso y fallos de seguridad mientras escribes. Necesita Java 25 o posterior", 110, ""),
    ("chrome", "Navegador: Chrome sin ventana", "Ver y depurar páginas web dentro del IDE", 130, ""),
    ("clangd", "C y C++: clangd", "Autocompletado, navegación y errores", 112, "clangd"),
    ("codelldb", "C, C++ y Rust: CodeLLDB", "Depurador", 52, ""),
    ("rust-analyzer", "Rust: rust-analyzer", "Autocompletado, navegación y errores. Necesita rustup", 40, "rust-analyzer"),
    ("gopls", "Go: gopls", "Autocompletado, navegación y errores. Necesita Go", 30, "gopls"),
    ("dlv", "Go: Delve", "Depurador. Necesita Go", 20, "dlv"),
    ("kubectl", "Kubernetes: kubectl", "Ver y cambiar lo que hay en un clúster", 55, "kubectl"),
    ("kubelogin", "Kubernetes: kubelogin", "Entrar en AKS con una cuenta de Azure", 20, "kubelogin"),
    ("azure", "Azure: az", "Ver y gestionar suscripciones y servicios de Azure. En Linux y Mac necesita Python", 100, "az"),
    ("aws", "AWS: aws", "Ver y gestionar cuentas y servicios de AWS", 80, "aws"),
    ("gcloud", "Google Cloud: gcloud", "Ver y gestionar proyectos y servicios de Google Cloud", 100, "gcloud"),
];

pub fn data_dir() -> PathBuf {
    dirs::data_local_dir().unwrap_or_else(std::env::temp_dir).join("ai-ide")
}

pub fn dir() -> PathBuf {
    data_dir().join("tools")
}

/// PATH for everything the IDE starts: the user's, then the installed tools.
pub fn path() -> OsString {
    let own = std::env::var_os("PATH").unwrap_or_default();
    let (base, home) = (dir(), dirs::home_dir().unwrap_or_default());
    let bins = [
        base.join("pyright/node_modules/.bin"),
        base.join("typescript/node_modules/.bin"),
        java_home().join("bin"),
        base.join("clangd/bin"),
        base.join("gopls"),
        base.join("dlv"),
        base.join("kubectl"),
        base.join("kubelogin"),
        base.join(if cfg!(windows) { "azure/bin" } else { "azure/env/bin" }),
        base.join("aws"),
        base.join("gcloud/google-cloud-sdk/bin"),
        // Where the installers of the agents leave them, which may not have existed when this started.
        home.join(".local/bin"),
        home.join(".opencode/bin"),
        dirs::data_local_dir().unwrap_or_default().join("agy/bin"),
    ];
    let all = std::env::split_paths(&own).chain(bins.into_iter().filter(|b| b.is_dir()));
    std::env::join_paths(all).unwrap_or(own)
}

fn java_home() -> PathBuf {
    let jdk = dir().join("jdk");
    if cfg!(target_os = "macos") { jdk.join("Contents/Home") } else { jdk }
}

/// The Java that runs the language server, which needs a recent one even if the project does not.
pub fn java_for_ide() -> Option<PathBuf> {
    let own = java_home().join("bin").join(if cfg!(windows) { "java.exe" } else { "java" });
    [which("java"), Some(own).filter(|p| p.is_file())].into_iter().flatten().find(|p| java_version(p).is_some_and(|v| v >= 25))
}

/// Home of a JDK, the user's or the installed one, of at least this version.
pub fn jdk(at_least: u32) -> Option<PathBuf> {
    let own = java_home().join("bin").join(if cfg!(windows) { "javac.exe" } else { "javac" });
    let javac = [which("javac"), Some(own).filter(|p| p.is_file())].into_iter().flatten().find(|p| java_version(p).is_some_and(|v| v >= at_least))?;
    Some(javac.canonicalize().ok()?.parent()?.parent()?.to_path_buf())
}

/// Major version, from the `release` file that every JDK has at its top.
fn java_version(java: &Path) -> Option<u32> {
    let home = java.canonicalize().ok()?.parent()?.parent()?.to_path_buf();
    let release = fs::read_to_string(home.join("release")).ok()?;
    let version = release.lines().find_map(|l| l.strip_prefix("JAVA_VERSION=\""))?;
    version.split(['.', '"', '-', '+']).next()?.parse().ok()
}

/// Variables that installed tools need, on top of PATH.
pub fn env() -> Vec<(&'static str, OsString)> {
    let mut out = vec![("PATH", path())];
    // Only when this is the JDK that will run; otherwise Maven and java would disagree.
    if std::env::var_os("JAVA_HOME").is_none() && which::which("javac").is_err() && java_home().is_dir() {
        out.push(("JAVA_HOME", java_home().into_os_string()));
    }
    out
}

pub fn which(program: &str) -> Option<PathBuf> {
    which::which_in(program, Some(path()), std::env::current_dir().unwrap_or_default()).ok()
}

pub fn installed(id: &str) -> bool {
    dir().join(id).is_dir()
}

pub fn list() -> Vec<Tool> {
    TOOLS
        .iter()
        .map(|&(id, name, gives, download_mb, program)| Tool {
            id,
            name,
            gives,
            download_mb,
            installed: installed(id),
            on_system: if id == "chrome" { browser::on_system().is_some() } else { !program.is_empty() && which::which(program).is_ok() },
        })
        .collect()
}

pub fn remove(id: &str) -> Result<()> {
    if !TOOLS.iter().any(|t| t.0 == id) {
        return invalid("Herramienta desconocida");
    }
    Ok(fs::remove_dir_all(dir().join(id))?)
}

/// Installs one tool, printing progress. Nothing is left behind if it fails.
pub fn install(id: &str) -> Result<()> {
    let Some(tool) = TOOLS.iter().find(|t| t.0 == id) else { return invalid(format!("Herramienta desconocida: {id}")) };
    println!("Instalando {} (unos {} MB)…", tool.1, tool.3);
    if id == "rust-analyzer" {
        return run("rustup", &["component", "add", "rust-analyzer", "rust-src"], &[]);
    }
    fs::create_dir_all(dir())?;
    let tmp = dir().join(format!(".{id}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp)?;
    let result = fill(id, &tmp).and_then(|_| {
        let target = dir().join(id);
        if target.exists() {
            fs::remove_dir_all(&target)?;
        }
        Ok(fs::rename(&tmp, &target)?)
    });
    let _ = fs::remove_dir_all(&tmp);
    if result.is_ok() {
        println!("Listo.");
    }
    result
}

fn fill(id: &str, to: &Path) -> Result<()> {
    let arm = cfg!(target_arch = "aarch64");
    let to_str = to.to_string_lossy();
    match id {
        "pyright" => npm(&to_str, &[&format!("pyright@{PYRIGHT}")]),
        "typescript" => npm(&to_str, &["typescript@5", &format!("typescript-language-server@{TS_SERVER}")]),
        "debugpy" => {
            // The pure Python wheel works with any interpreter, and does not need pip.
            let index = to.join("index.json");
            curl("https://pypi.org/pypi/debugpy/json", &index)?;
            let index: serde_json::Value = serde_json::from_slice(&fs::read(&index)?).map_err(std::io::Error::from)?;
            let wheel = index["urls"].as_array().into_iter().flatten().find_map(|u| {
                u["filename"].as_str()?.ends_with("none-any.whl").then(|| u["url"].as_str())?
            });
            let Some(url) = wheel else { return invalid("No se encuentra debugpy en PyPI") };
            download_zip(url, to, "")
        }
        "jdk" => {
            let os = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "mac" } else { "linux" };
            let arch = if arm { "aarch64" } else { "x64" };
            let url = format!("https://api.adoptium.net/v3/binary/latest/25/ga/{os}/{arch}/jdk/hotspot/normal/eclipse");
            let unpacked = to.join("unpacked");
            if cfg!(windows) { download_zip(&url, &unpacked, "")? } else { download_tar(&url, &unpacked)? }
            lift(&unpacked, to)
        }
        "jdtls" => {
            let base = format!("https://download.eclipse.org/jdtls/milestones/{JDTLS}");
            let latest = to.join("latest.txt");
            curl(&format!("{base}/latest.txt"), &latest)?;
            download_tar(&format!("{base}/{}", fs::read_to_string(&latest)?.trim()), to)?;
            let jar = format!("com.microsoft.java.debug.plugin-{JAVA_DEBUG}.jar");
            curl(
                &format!("https://repo1.maven.org/maven2/com/microsoft/java/com.microsoft.java.debug.plugin/{JAVA_DEBUG}/{jar}"),
                &to.join("java-debug.jar"),
            )
        }
        "js-debug" => download_tar(
            &format!("https://github.com/microsoft/vscode-js-debug/releases/download/v{JS_DEBUG}/js-debug-dap-v{JS_DEBUG}.tar.gz"),
            to,
        ),
        "sonarlint" => {
            let file = format!("sonarlint-vscode-{SONARLINT}.vsix");
            download_zip(&format!("https://github.com/SonarSource/sonarlint-vscode/releases/download/{SONARLINT}%2B{SONARLINT_BUILD}/{file}"), to, "extension/")?;
            // Only the engine is of use here; the rest is for VS Code.
            for e in fs::read_dir(to)?.flatten().filter(|e| !["server", "analyzers", "LICENSE.txt", "NOTICE.txt"].iter().any(|k| e.file_name() == *k)) {
                if e.path().is_dir() { fs::remove_dir_all(e.path())? } else { fs::remove_file(e.path())? }
            }
            if node_for_sonarlint().is_none() {
                println!("  Node.js para analizar JavaScript, TypeScript y CSS…");
                node(&to.join("node"))?;
            }
            Ok(())
        }
        "chrome" => {
            let (url, folder) = browser::download()?;
            download_zip(&url, to, &folder)
        }
        "codelldb" => {
            let platform = match (std::env::consts::OS, arm) {
                ("linux", false) => "linux-x64",
                ("linux", true) => "linux-arm64",
                ("macos", false) => "darwin-x64",
                ("macos", true) => "darwin-arm64",
                ("windows", false) => "win32-x64",
                _ => return invalid("CodeLLDB no está disponible para este sistema"),
            };
            let url = format!("https://github.com/vadimcn/codelldb/releases/download/v{CODELLDB}/codelldb-{platform}.vsix");
            download_zip(&url, to, "extension/")
        }
        "clangd" => {
            let platform = match (std::env::consts::OS, arm) {
                ("linux", false) => "linux",
                ("macos", _) => "mac",
                ("windows", _) => "windows",
                _ => return invalid("No hay una versión de clangd para descargar en este sistema. Instala el paquete clangd"),
            };
            let url = format!("https://github.com/clangd/clangd/releases/download/{CLANGD}/clangd-{platform}-{CLANGD}.zip");
            download_zip(&url, to, &format!("clangd_{CLANGD}/"))
        }
        "gopls" => run("go", &["install", "golang.org/x/tools/gopls@latest"], &[("GOBIN", &to_str)]),
        "dlv" => run("go", &["install", "github.com/go-delve/delve/cmd/dlv@latest"], &[("GOBIN", &to_str)]),
        "kubectl" => {
            let (os, cpu) = go_platform();
            let latest = to.join("latest.txt");
            curl("https://dl.k8s.io/release/stable.txt", &latest)?;
            let version = fs::read_to_string(&latest)?.trim().to_owned();
            let file = if cfg!(windows) { "kubectl.exe" } else { "kubectl" };
            curl(&format!("https://dl.k8s.io/release/{version}/bin/{os}/{cpu}/{file}"), &to.join(file))?;
            executable(&to.join(file))
        }
        "kubelogin" => {
            let (mut os, cpu) = go_platform();
            if os == "windows" {
                os = "win";
            }
            let folder = if os == "win" { format!("bin/windows_{cpu}/") } else { format!("bin/{os}_{cpu}/") };
            download_zip(&format!("https://github.com/Azure/kubelogin/releases/latest/download/kubelogin-{os}-{cpu}.zip"), to, &folder)?;
            executable(&to.join(if cfg!(windows) { "kubelogin.exe" } else { "kubelogin" }))
        }
        "azure" if cfg!(windows) => download_zip("https://aka.ms/installazurecliwindowszipx64", to, ""),
        "azure" => {
            // Microsoft only gives packages for the whole system, or this one of Python.
            let env = to.join("env");
            let python = if which("python3").is_some() { "python3" } else { "python" };
            run(python, &["-m", "venv", &env.to_string_lossy()], &[])?;
            run(&env.join("bin/pip").to_string_lossy(), &["install", "--no-cache-dir", "--disable-pip-version-check", "azure-cli"], &[])
        }
        "aws" if cfg!(windows) => {
            let msi = to.join("aws.msi");
            curl("https://awscli.amazonaws.com/AWSCLIV2.msi", &msi)?;
            // Only takes the files out, which needs no administrator.
            let out = to.join("out");
            run("msiexec", &["/a", &msi.to_string_lossy(), "/qn", &format!("TARGETDIR={}", out.display())], &[])?;
            let Some(from) = find_dir(&out, "aws.exe", 5) else { return invalid("Descarga con un formato inesperado") };
            for e in fs::read_dir(from)? {
                let e = e?;
                fs::rename(e.path(), to.join(e.file_name()))?;
            }
            fs::remove_dir_all(out)?;
            Ok(fs::remove_file(msi)?)
        }
        "aws" if cfg!(target_os = "macos") => {
            let pkg = to.join("aws.pkg");
            curl("https://awscli.amazonaws.com/AWSCLIV2.pkg", &pkg)?;
            let out = to.join("out");
            run("pkgutil", &["--expand-full", &pkg.to_string_lossy(), &out.to_string_lossy()], &[])?;
            let Some(from) = find_dir(&out, "aws", 6) else { return invalid("Descarga con un formato inesperado") };
            for e in fs::read_dir(from)? {
                let e = e?;
                fs::rename(e.path(), to.join(e.file_name()))?;
            }
            fs::remove_dir_all(out)?;
            Ok(fs::remove_file(pkg)?)
        }
        "aws" => {
            download_zip(&format!("https://awscli.amazonaws.com/awscli-exe-linux-{}.zip", if arm { "aarch64" } else { "x86_64" }), to, "aws/dist")?;
            executable(&to.join("aws"))
        }
        "gcloud" => {
            let base = "https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli";
            if cfg!(windows) {
                download_zip(&format!("{base}-windows-x86_64-bundled-python.zip"), to, "")?;
            } else {
                download_tar(&format!("{base}-{}-{}.tar.gz", if cfg!(target_os = "macos") { "darwin" } else { "linux" }, if arm { "arm" } else { "x86_64" }), to)?;
            }
            // What kubectl needs for the clusters of Google. Without it, everything else works.
            let bin = to.join("google-cloud-sdk/bin").join(if cfg!(windows) { "gcloud.cmd" } else { "gcloud" });
            if run(&bin.to_string_lossy(), &["components", "install", "gke-gcloud-auth-plugin", "--quiet"], &[]).is_err() {
                println!("  No se ha podido instalar gke-gcloud-auth-plugin, que solo hace falta para GKE.");
            }
            Ok(())
        }
        _ => invalid("Herramienta desconocida"),
    }
}

/// What SonarLint needs to analyse JavaScript: 22.12 or later, or the one that was downloaded for it.
pub fn node_for_sonarlint() -> Option<PathBuf> {
    let own = dir().join("sonarlint/node").join(if cfg!(windows) { "node.exe" } else { "node" });
    if own.is_file() {
        return Some(own);
    }
    let node = which("node")?;
    let out = crate::command(&node).arg("--version").output().ok()?;
    let version = String::from_utf8_lossy(&out.stdout);
    let mut parts = version.trim().trim_start_matches('v').split('.').map_while(|n| n.parse::<u32>().ok());
    ((parts.next()?, parts.next()?) >= (22, 12)).then_some(node)
}

/// Only the program of Node.js, without npm.
fn node(to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    let index = to.join("index.json");
    curl("https://nodejs.org/dist/index.json", &index)?;
    let versions: serde_json::Value = serde_json::from_slice(&fs::read(&index)?).map_err(std::io::Error::from)?;
    let Some(version) = versions.as_array().into_iter().flatten().filter_map(|v| v["version"].as_str()).find(|v| v.starts_with("v24.")) else {
        return invalid("No se encuentra Node.js para descargar");
    };
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let os = match std::env::consts::OS { "macos" => "darwin", "windows" => "win", os => os };
    let (base, unpacked) = (format!("https://nodejs.org/dist/{version}/node-{version}-{os}-{arch}"), to.join("unpacked"));
    if cfg!(windows) { download_zip(&format!("{base}.zip"), &unpacked, "")? } else { download_tar(&format!("{base}.tar.gz"), &unpacked)? }
    let file = if cfg!(windows) { "node.exe" } else { "node" };
    let Some(from) = find_dir(&unpacked, file, 3) else { return invalid("Descarga con un formato inesperado") };
    fs::rename(from.join(file), to.join(file))?;
    fs::remove_dir_all(&unpacked)?;
    Ok(fs::remove_file(index)?)
}

/// The folder with this file, at most so deep.
fn find_dir(from: &Path, file: &str, deep: u32) -> Option<PathBuf> {
    if from.join(file).is_file() {
        return Some(from.to_path_buf());
    }
    if deep == 0 {
        return None;
    }
    fs::read_dir(from).ok()?.flatten().map(|e| e.path()).filter(|p| p.is_dir()).find_map(|p| find_dir(&p, file, deep - 1))
}

/// How programs written in Go name this system.
fn go_platform() -> (&'static str, &'static str) {
    let os = match std::env::consts::OS { "macos" => "darwin", os => os };
    (os, if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" })
}

fn executable(file: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::set_permissions(file, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
    if file.is_file() { Ok(()) } else { invalid("Descarga con un formato inesperado") }
}

fn run(program: &str, args: &[&str], env: &[(&str, &str)]) -> Result<()> {
    let Some(exe) = which(program) else { return invalid(format!("Hace falta {program}, que no está instalado")) };
    let status = std::process::Command::new(exe).args(args).env("PATH", path()).envs(env.iter().copied()).status()?;
    if status.success() { Ok(()) } else { invalid(format!("{program} terminó con un error")) }
}

fn npm(prefix: &str, packages: &[&str]) -> Result<()> {
    run("npm", &[&["install", "--no-audit", "--no-fund", "--ignore-scripts", "--prefix", prefix], packages].concat(), &[])
}

/// curl comes with macOS, Windows 10 and nearly every Linux, and knows the system's proxies.
pub(crate) fn curl(url: &str, to: &Path) -> Result<()> {
    println!("  {url}");
    run("curl", &["-fL", "--proto", "=https", "--retry", "2", "--progress-bar", "-o", &to.to_string_lossy(), url], &[])
}

fn download_zip(url: &str, to: &Path, strip: &str) -> Result<()> {
    fs::create_dir_all(to)?;
    let file = to.join(".download");
    curl(url, &file)?;
    println!("  Descomprimiendo…");
    let bad = |e: zip::result::ZipError| Error::Invalid(format!("Descarga dañada: {e}"));
    let mut zip = zip::ZipArchive::new(fs::File::open(&file)?).map_err(bad)?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(bad)?;
        // `enclosed_name` rejects entries that would escape the folder.
        let Some(name) = entry.enclosed_name() else { continue };
        let Ok(name) = name.strip_prefix(strip) else { continue };
        let out = to.join(name);
        if entry.is_dir() {
            fs::create_dir_all(&out)?;
            continue;
        }
        if let Some(p) = out.parent() {
            fs::create_dir_all(p)?;
        }
        #[cfg(unix)]
        let mode = entry.unix_mode();
        #[cfg(unix)]
        if mode.is_some_and(|m| m & 0o170000 == 0o120000) {
            let mut target = String::new();
            std::io::Read::read_to_string(&mut entry, &mut target)?;
            // Only links inside the same folder, such as libfoo.so -> libfoo.so.1.
            if !target.contains('/') {
                std::os::unix::fs::symlink(target, &out)?;
            }
            continue;
        }
        std::io::copy(&mut entry, &mut fs::File::create(&out)?)?;
        #[cfg(unix)]
        if let Some(m) = mode {
            fs::set_permissions(&out, std::os::unix::fs::PermissionsExt::from_mode(m & 0o777 | 0o600))?;
        }
    }
    Ok(fs::remove_file(file)?)
}

fn download_tar(url: &str, to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    let file = to.join(".download");
    curl(url, &file)?;
    println!("  Descomprimiendo…");
    let gz = flate2::read::GzDecoder::new(std::io::BufReader::new(fs::File::open(&file)?));
    tar::Archive::new(gz).unpack(to)?;
    Ok(fs::remove_file(file)?)
}

/// Moves the contents of the single folder inside `from` to `to`.
fn lift(from: &Path, to: &Path) -> Result<()> {
    let Some(top) = fs::read_dir(from)?.flatten().map(|e| e.path()).find(|p| p.is_dir()) else {
        return invalid("Descarga con un formato inesperado");
    };
    for e in fs::read_dir(top)?.flatten() {
        fs::rename(e.path(), to.join(e.file_name()))?;
    }
    Ok(fs::remove_dir_all(from)?)
}
