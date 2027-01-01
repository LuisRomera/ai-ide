use crate::{browser, desktop::Doing, Shared};
use aide_core::{autoimport, config::Settings, db, debug, files, git, history, imports, libraries, lsp, project, python, run, run_types, search, term, tools, Error};
use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::io::AsyncWriteExt;

pub struct Failure(Error);

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        Self(e)
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let status = match self.0 {
            Error::NotFound(_) => StatusCode::NOT_FOUND,
            Error::Conflict(_) => StatusCode::CONFLICT,
            Error::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Error::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, Json(json!({ "error": self.0.to_string() }))).into_response()
    }
}

pub type Reply = Result<Json<Value>, Failure>;

/// Runs engine code, which blocks, away from the threads that serve requests.
pub async fn blocking<T, F>(f: F) -> Reply
where
    T: Serialize + Send + 'static,
    F: FnOnce() -> aide_core::Result<T> + Send + 'static,
{
    let value = tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| Error::Invalid(format!("Error interno: {e}")))??;
    Ok(Json(serde_json::to_value(value).map_err(std::io::Error::from).map_err(Error::from)?))
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/info", get(info))
        .route("/api/settings", post(settings))
        .route("/api/browse", get(browse))
        .route("/api/open", post(open))
        .route("/api/tree", get(tree))
        .route("/api/files", get(all_files))
        .route("/api/file", get(read).put(write))
        .route("/api/image", get(image))
        .route("/api/fs", post(change))
        .route("/api/upload", put(upload))
        .route("/api/k8s", post(crate::k8s::ask))
        .route("/api/cloud", post(crate::cloud::ask))
        .route("/api/docker", post(crate::docker::ask))
        .route("/api/agents", post(crate::agents::ask))
        .route("/api/search", post(find))
        .route("/api/replace", post(replace))
        .route("/api/history", get(versions))
        .route("/api/history/file", get(version))
        .route("/api/project", get(project_settings).post(save_project_settings))
        .route("/api/languages", post(save_languages))
        .route("/api/libraries", get(all_libraries))
        .route("/api/sources", post(sources))
        .route("/api/archive", get(archive_list))
        .route("/api/archive/file", get(archive_read))
        .route("/api/tools", get(all_tools))
        .route("/api/tools/{id}", post(install_tool).delete(remove_tool))
        .route("/api/debug/plan", get(debug_plan))
        .route("/api/debug/cargo", post(debug_cargo))
        .route("/api/python", get(python_all).post(python_create))
        .route("/api/python/current", get(python_current))
        .route("/api/python/imports", get(python_imports))
        .route("/api/imports", post(imports_for))
        .route("/api/run", get(runnable).post(save_run))
        .route("/api/run/types", get(run_kinds))
        .route("/api/run/suggest", get(run_suggest))
        .route("/api/run/resolve", post(run_resolve))
        .route("/api/run/listening", get(run_listening))
        .route("/api/git", get(git_status).post(git_action))
        .route("/api/git/original", get(git_original))
        .route("/api/lsp", get(lsp_info))
        .route("/api/db", get(databases).post(database))
        .route("/api/http", post(crate::http::send))
        .route("/api/browser", get(browser::state).post(browser::start))
        .route("/api/browser/root", post(browser::web_root))
        .route("/api/terms", get(terms).post(new_term))
        .route("/api/terms/{id}", delete(close_term))
        .route("/api/terms/{id}/stop", post(stop_term))
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
}

async fn info(State(app): State<Shared>) -> Reply {
    blocking(move || {
        Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "home": dirs_home(),
            "recent": app.config.recent(),
            "settings": app.config.settings(),
            "listening_lan": app.addr.ip().is_unspecified(),
            "url": app.url(),
            "languages": run::languages(&app.config),
            "custom_languages": run::custom_languages(&app.config),
        }))
    })
    .await
}

fn dirs_home() -> String {
    std::env::home_dir().unwrap_or_else(|| PathBuf::from("/")).to_string_lossy().into_owned()
}

async fn settings(State(app): State<Shared>, Json(s): Json<Settings>) -> Reply {
    blocking(move || app.config.save_settings(&s)).await
}

#[derive(Deserialize)]
struct At {
    #[serde(default)]
    root: PathBuf,
    #[serde(default)]
    path: String,
}

async fn browse(Query(q): Query<At>) -> Reply {
    blocking(move || {
        let path = PathBuf::from(&q.path);
        if !path.is_absolute() {
            return Err(Error::Invalid("Escribe una ruta absoluta".into()));
        }
        Ok(json!({
            "path": path.to_string_lossy(),
            "parent": path.parent().map(|p| p.to_string_lossy()),
            "dirs": files::browse(&path)?,
        }))
    })
    .await
}

#[derive(Deserialize)]
struct Open {
    path: PathBuf,
    #[serde(default)]
    create: bool,
}

async fn open(State(app): State<Shared>, Json(o): Json<Open>) -> Reply {
    blocking(move || {
        if !o.path.is_absolute() {
            return Err(Error::Invalid("Escribe una ruta absoluta".into()));
        }
        if o.create {
            std::fs::create_dir_all(&o.path)?;
        }
        if !o.path.is_dir() {
            return Err(Error::NotFound(o.path.display().to_string()));
        }
        // Dropping `.` and trailing slashes gives each project a single identity.
        let path: PathBuf = o.path.components().collect();
        let root = path.to_string_lossy().into_owned();
        app.config.add_recent(&root)?;
        let name = path.file_name().map_or(root.clone(), |n| n.to_string_lossy().into_owned());
        Ok(json!({ "root": root, "name": name }))
    })
    .await
}

async fn tree(Query(q): Query<At>) -> Reply {
    blocking(move || files::list(&q.root, &q.path)).await
}

async fn all_files(Query(q): Query<At>) -> Reply {
    blocking(move || Ok(search::files(&q.root))).await
}

async fn read(Query(q): Query<At>) -> Reply {
    blocking(move || files::read(&q.root, &q.path)).await
}

/// The images of a document, for its preview.
async fn image(Query(q): Query<At>) -> Response {
    let mime = mime_guess::from_path(&q.path).first_or_octet_stream();
    if mime.type_() != "image" {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let Ok(Ok(bytes)) = tokio::task::spawn_blocking(move || files::bytes(&q.root, &q.path)).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // An SVG opened by itself is a page, and could run code as the IDE.
    let head = [(header::CONTENT_TYPE, mime.as_ref()), (header::CACHE_CONTROL, "no-cache"), (header::CONTENT_SECURITY_POLICY, "sandbox; default-src 'none'; style-src 'unsafe-inline'")];
    (head, bytes).into_response()
}

#[derive(Deserialize)]
struct Write {
    root: PathBuf,
    path: String,
    content: String,
    version: Option<String>,
}

async fn write(Json(w): Json<Write>) -> Reply {
    blocking(move || files::write(&w.root, &w.path, &w.content, w.version.as_deref())).await
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Change {
    CreateFile { root: PathBuf, path: String },
    CreateDir { root: PathBuf, path: String },
    Rename { root: PathBuf, path: String, to: String },
    Copy { from: PathBuf, path: String, root: PathBuf, to: String },
    Delete { root: PathBuf, path: String },
}

async fn change(Json(c): Json<Change>) -> Reply {
    if let Change::Copy { from, path, root, to } = c {
        return blocking(move || files::copy(&from, &path, &root, &to)).await;
    }
    blocking(move || match c {
        Change::Copy { .. } => Ok(()),
        Change::CreateFile { root, path } => files::create(&root, &path, false),
        Change::CreateDir { root, path } => files::create(&root, &path, true),
        Change::Rename { root, path, to } => files::rename(&root, &path, &to),
        Change::Delete { root, path } => files::delete(&root, &path),
    })
    .await
}

#[derive(Deserialize)]
struct Upload {
    root: PathBuf,
    path: String,
    #[serde(default)]
    replace: bool,
}

/// A file from the machine of whoever is in front of the browser, of any size.
async fn upload(Query(q): Query<Upload>, body: axum::body::Body) -> Reply {
    let q = std::sync::Arc::new(q);
    let own = q.clone();
    let tmp = tokio::task::spawn_blocking(move || files::incoming(&own.root, &own.path, own.replace)).await.map_err(|e| Error::Invalid(e.to_string()))??;
    // Also when the browser goes away halfway, which drops all this.
    struct Clean(PathBuf);
    impl Drop for Clean {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let tmp = Clean(tmp);
    let mut file = tokio::fs::File::create_new(&tmp.0).await.map_err(Error::from)?;
    let mut parts = body.into_data_stream();
    while let Some(part) = parts.next().await {
        let part = part.map_err(|e| Error::Invalid(format!("No ha llegado entero: {e}")))?;
        file.write_all(&part).await.map_err(Error::from)?;
    }
    file.flush().await.map_err(Error::from)?;
    drop(file);
    blocking(move || files::receive(&q.root, &q.path, &tmp.0, q.replace)).await
}

#[derive(Deserialize)]
struct Find {
    root: PathBuf,
    #[serde(flatten)]
    query: search::Query,
}

async fn find(Json(f): Json<Find>) -> Reply {
    blocking(move || search::text(&f.root, &f.query)).await
}

async fn runnable(State(app): State<Shared>, Query(q): Query<At>) -> Reply {
    blocking(move || {
        let file = if q.path.is_empty() { None } else { run::for_file(&app.config, &q.root, &q.path)? };
        Ok(json!({ "file": file, "project": run::for_project(&app.config, &q.root)? }))
    })
    .await
}

#[derive(Deserialize)]
struct SaveRun {
    root: PathBuf,
    configs: Vec<run::RunConfig>,
}

async fn save_run(Json(s): Json<SaveRun>) -> Reply {
    blocking(move || run::save_custom(&s.root, s.configs)).await
}

async fn run_kinds(Query(q): Query<At>) -> Reply {
    blocking(move || Ok(json!({ "types": run_types::all(), "detected": run_types::detected(&q.root) }))).await
}

#[derive(Deserialize)]
struct Suggest {
    root: PathBuf,
    cwd: String,
    kind: String,
}

async fn run_suggest(Query(s): Query<Suggest>) -> Reply {
    blocking(move || Ok(run_types::suggest(&aide_core::resolve(&s.root, &s.cwd)?, &s.kind))).await
}

#[derive(Deserialize)]
struct Resolve {
    root: PathBuf,
    config: run::RunConfig,
    #[serde(default)]
    debug: bool,
    /// Also how to start it under a debugger.
    #[serde(default)]
    plan: bool,
}

async fn run_resolve(State(app): State<Shared>, Json(r): Json<Resolve>) -> Reply {
    blocking(move || {
        let config = run_types::fill(&app.config, &r.root, r.config, r.debug)?;
        let plan = if r.plan && config.problem.is_none() { Some(debug::for_config(&r.root, &config)?) } else { None };
        Ok(json!({ "config": config, "plan": plan }))
    })
    .await
}

#[derive(Deserialize)]
struct Port {
    port: u16,
}

/// Whether a server on this machine is ready.
async fn run_listening(Query(p): Query<Port>) -> Reply {
    blocking(move || Ok(aide_core::browser::listening(p.port))).await
}

async fn git_status(Query(q): Query<At>) -> Reply {
    blocking(move || git::status(&q.root)).await
}

async fn git_original(Query(q): Query<At>) -> Reply {
    blocking(move || git::original(&q.root, &q.path)).await
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum GitAction {
    Init { root: PathBuf },
    Commit { root: PathBuf, paths: Vec<String>, message: String, #[serde(default)] amend: bool },
    Rollback { root: PathBuf, paths: Vec<String>, #[serde(default)] erase: bool },
    Branches { root: PathBuf },
    Blame { root: PathBuf, path: String, line: u32, #[serde(default)] text: Option<String> },
    Fetch { root: PathBuf, minutes: u64 },
    Run { root: PathBuf, args: Vec<String> },
    Switch { root: PathBuf, branch: String, #[serde(default)] create: bool },
}

async fn git_action(Json(a): Json<GitAction>) -> Reply {
    blocking(move || {
        Ok(match a {
            GitAction::Init { root } => json!(git::init(&root)?),
            GitAction::Commit { root, paths, message, amend } => json!(git::commit(&root, &paths, &message, amend)?),
            GitAction::Rollback { root, paths, erase } => json!(git::rollback(&root, &paths, erase)?),
            GitAction::Blame { root, path, line, text } => json!(git::blame(&root, &path, line, text.as_deref())?),
            GitAction::Fetch { root, minutes } => json!(git::fetch(&root, minutes)?),
            GitAction::Branches { root } => json!(git::branches(&root)?),
            GitAction::Run { root, args } => json!(git::run(&root, &args)?),
            GitAction::Switch { root, branch, create } => json!(git::switch(&root, &branch, create)?),
        })
    })
    .await
}

#[derive(Deserialize)]
struct Lang {
    language: String,
    root: PathBuf,
}

#[derive(Deserialize)]
struct Replace {
    root: PathBuf,
    with: String,
    paths: Vec<String>,
    #[serde(flatten)]
    query: search::Query,
}

async fn replace(Json(r): Json<Replace>) -> Reply {
    blocking(move || search::replace(&r.root, &r.query, &r.with, &r.paths)).await
}

async fn versions(Query(q): Query<At>) -> Reply {
    blocking(move || history::list(&q.root, &q.path)).await
}

#[derive(Deserialize)]
struct AtTime {
    root: PathBuf,
    path: String,
    time: u64,
}

async fn version(Query(q): Query<AtTime>) -> Reply {
    blocking(move || history::read(&q.root, &q.path, q.time)).await
}

async fn project_settings(Query(q): Query<At>) -> Reply {
    blocking(move || {
        Ok(project::settings(&q.root))
    })
    .await
}

#[derive(Deserialize)]
struct Named {
    root: PathBuf,
    path: String,
    name: String,
}

#[derive(Deserialize)]
struct Import {
    root: PathBuf,
    path: String,
    name: String,
    text: String,
}

/// The ways to import a name in a file, in any language but Python.
async fn imports_for(Json(q): Json<Import>) -> Reply {
    blocking(move || autoimport::find(&q.root, &q.path, &q.name, &q.text)).await
}

/// Where a name in a Python file can be imported from.
async fn python_imports(Query(q): Query<Named>) -> Reply {
    blocking(move || imports::find(&q.root, &q.path, &q.name)).await
}

/// The Python that a file or folder uses.
async fn python_current(Query(q): Query<At>) -> Reply {
    blocking(move || {
        let path = aide_core::resolve(&q.root, &q.path)?;
        let dir = if path.is_dir() { path.as_path() } else { path.parent().unwrap_or(&q.root) };
        Ok(json!({ "folder": python::owner(&q.root, dir), "env": python::current(&q.root, dir) }))
    })
    .await
}

/// All that the project could use, and the folders that can have their own.
async fn python_all(Query(q): Query<At>) -> Reply {
    blocking(move || {
        let folders = std::iter::once(String::new()).chain(python::subprojects(&q.root));
        let folders: Vec<_> = folders.map(|path| json!({ "requirements": python::requirements(&q.root.join(&path)), "path": path })).collect();
        Ok(json!({ "settings": project::settings(&q.root), "envs": python::available(&q.root), "folders": folders }))
    })
    .await
}

#[derive(Deserialize)]
struct NewEnv {
    root: PathBuf,
    folder: String,
    name: String,
    base: String,
    install: bool,
}

async fn python_create(Json(n): Json<NewEnv>) -> Reply {
    blocking(move || python::create(&n.root, &n.folder, &n.name, &n.base, n.install)).await
}

#[derive(Deserialize)]
struct SaveProject {
    root: PathBuf,
    settings: project::ProjectSettings,
}

async fn save_project_settings(Json(s): Json<SaveProject>) -> Reply {
    blocking(move || project::save(&s.root, &s.settings)).await
}

/// Replaces the user's own languages; the built-in ones are not stored.
async fn save_languages(State(app): State<Shared>, Json(l): Json<Vec<run::Language>>) -> Reply {
    blocking(move || {
        let json = serde_json::to_vec_pretty(&l).map_err(std::io::Error::from)?;
        Ok(std::fs::write(app.config.dir().join("languages.json"), json)?)
    })
    .await
}

async fn all_libraries(Query(q): Query<At>) -> Reply {
    blocking(move || Ok(libraries::of_project(&q.root))).await
}

async fn sources(Json(jars): Json<Vec<PathBuf>>) -> Reply {
    blocking(move || Ok(jars.iter().map(|j| libraries::with_sources(j)).collect::<Vec<_>>())).await
}

async fn archive_list(Query(q): Query<At>) -> Reply {
    blocking(move || libraries::archive_list(&q.root, &q.path)).await
}

async fn archive_read(Query(q): Query<At>) -> Reply {
    blocking(move || libraries::archive_read(&q.root, &q.path)).await
}

async fn all_tools() -> Reply {
    blocking(|| Ok(tools::list())).await
}

pub fn own_program() -> aide_core::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    // On Linux, a program replaced while running gets this suffix.
    Ok(exe.to_str().and_then(|e| e.strip_suffix(" (deleted)")).map_or(exe.clone(), PathBuf::from))
}

/// Runs this program in a terminal of the project, where the user can watch and cancel it.
fn run_self(app: &Shared, root: &std::path::Path, title: &str, args: Vec<String>) -> aide_core::Result<term::Info> {
    let argv = [vec![own_program()?.to_string_lossy().into_owned()], args].concat();
    let spawn: term::Spawn = serde_json::from_value(json!({ "root": root, "title": title, "argv": argv })).map_err(std::io::Error::from)?;
    Ok(app.terminals.spawn(spawn)?.info())
}

async fn install_tool(State(app): State<Shared>, Path(id): Path<String>, Json(at): Json<At>) -> Reply {
    blocking(move || run_self(&app, &at.root, &format!("Instalar {id}"), vec!["install".into(), id])).await
}

async fn remove_tool(Path(id): Path<String>) -> Reply {
    blocking(move || tools::remove(&id)).await
}

#[derive(Deserialize)]
struct DebugWhat {
    root: PathBuf,
    path: Option<String>,
    command: Option<String>,
    #[serde(default)]
    cwd: String,
}

async fn debug_plan(Query(d): Query<DebugWhat>) -> Reply {
    blocking(move || match (d.path, d.command) {
        (Some(path), _) => debug::for_file(&d.root, &path),
        (_, Some(command)) => debug::for_command(&d.root, &command, &d.cwd),
        _ => Err(Error::Invalid("Falta qué depurar".into())),
    })
    .await
}

#[derive(Deserialize)]
struct CargoBuild {
    root: PathBuf,
    cwd: String,
    args: Vec<String>,
}

async fn debug_cargo(Json(c): Json<CargoBuild>) -> Reply {
    blocking(move || debug::cargo_binary(&c.root, &c.cwd, &c.args)).await
}

async fn lsp_info(Query(l): Query<Lang>) -> Reply {
    blocking(move || Ok(lsp::find(&l.language, &l.root))).await
}

async fn databases(State(app): State<Shared>) -> Reply {
    blocking(move || Ok(json!({ "connections": app.databases.list()?, "drivers": db::drivers() }))).await
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum DbAction {
    Save { connection: db::Connection, #[serde(default)] forget: bool },
    Remove { id: String },
    /// Whether the driver has been downloaded.
    Ready { connection: db::Connection },
    Install { root: PathBuf, connection: db::Connection },
    Test { connection: db::Connection },
    Connect { id: String, password: Option<String> },
    Disconnect { id: String },
    Console { id: String },
    SaveConsole { id: String, text: String },
    /// Anything the bridge does with an open connection.
    Ask { request: Value },
}

async fn database(State(app): State<Shared>, Json(a): Json<DbAction>) -> Reply {
    blocking(move || {
        let d = &app.databases;
        Ok(match a {
            DbAction::Save { connection, forget } => d.save(connection, forget)?,
            DbAction::Remove { id } => json!(d.remove(&id)?),
            DbAction::Ready { connection } => json!(db::ready(&connection)?),
            DbAction::Install { root, connection: c } => {
                json!(run_self(&app, &root, "Instalar el conector", vec!["install-driver".into(), c.driver, c.artifacts])?)
            }
            DbAction::Test { connection } => d.test(connection)?,
            DbAction::Connect { id, password } => d.connect(&id, password)?,
            DbAction::Disconnect { id } => d.disconnect(&id)?,
            DbAction::Console { id } => json!(d.console(&id)?),
            DbAction::SaveConsole { id, text } => json!(d.save_console(&id, &text)?),
            DbAction::Ask { request } => {
                let _doing = request["op"].as_str().is_some_and(|o| ["query", "script"].contains(&o)).then(|| Doing::one(&app.desktop.queries));
                d.ask(request)?
            }
        })
    })
    .await
}

async fn terms(State(app): State<Shared>, Query(q): Query<At>) -> Reply {
    blocking(move || Ok(app.terminals.list(&q.root))).await
}

async fn new_term(State(app): State<Shared>, Json(s): Json<term::Spawn>) -> Reply {
    blocking(move || Ok(app.terminals.spawn(s)?.info())).await
}

async fn close_term(State(app): State<Shared>, Path(id): Path<u64>) -> Reply {
    blocking(move || {
        app.terminals.close(id);
        Ok(())
    })
    .await
}

async fn stop_term(State(app): State<Shared>, Path(id): Path<u64>) -> Reply {
    blocking(move || {
        if let Some(s) = app.terminals.get(id) {
            s.kill();
        }
        Ok(())
    })
    .await
}
