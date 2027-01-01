//! The window: the files on the left, what is open in the middle and the terminals below.

use crate::{
    code::{edits_of, Document},
    terminal::Terminal,
};
use aide_client::{
    lsp::{Event, Lsp},
    paths, Entry, Project, Server,
};
use anyhow::Result;
use gpui_kit::{
    component::{
        button::{Button, ButtonVariants as _},
        diff::{Diff, DiffFile, DiffMode, DiffState},
        h_flex,
        input::{Input, InputState},
        list::ListItem,
        resizable::{h_resizable, resizable_panel, v_resizable},
        tab::{Tab, TabBar},
        tree::{tree, TreeEvent, TreeItem, TreeState},
        v_flex, ActiveTheme as _, Icon, IconName, Selectable as _, Sizable as _,
    },
    prelude::*,
    *,
};
use lsp_types::{Diagnostic, DiagnosticSeverity, Position, TextEdit};
use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
};
use tokio::runtime::Handle;

actions!(ide, [Save, CloseTab, NextTab, PreviousTab, NewTerminal, ToggleTerminal, Compare, OpenFolder, ToggleBreakpoint]);

/// With the key each system uses for its commands.
macro_rules! command {
    ($key:literal) => {
        if cfg!(target_os = "macos") { concat!("cmd-", $key) } else { concat!("ctrl-", $key) }
    };
}

pub fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new(command!("s"), Save, Some("Workspace")),
        KeyBinding::new(command!("w"), CloseTab, Some("Workspace")),
        KeyBinding::new("ctrl-tab", NextTab, Some("Workspace")),
        KeyBinding::new("ctrl-shift-tab", PreviousTab, Some("Workspace")),
        KeyBinding::new("alt-f12", ToggleTerminal, Some("Workspace")),
        KeyBinding::new(command!("shift-t"), NewTerminal, Some("Workspace")),
        KeyBinding::new(command!("d"), Compare, Some("Workspace")),
        KeyBinding::new(command!("o"), OpenFolder, Some("Workspace")),
        KeyBinding::new(command!("f8"), ToggleBreakpoint, Some("Workspace")),
        // As in IntelliJ.
        KeyBinding::new("shift-f6", gpui_kit::component::input::Rename, Some("Input")),
        KeyBinding::new("alt-enter", gpui_kit::component::input::ToggleCodeActions, Some("Input")),
        KeyBinding::new("ctrl-space", gpui_kit::component::input::ShowCompletions, Some("Input")),
        KeyBinding::new(command!("b"), gpui_kit::component::input::GoToDefinition, Some("Input")),
    ]);
}

enum Page {
    Code(Entity<Document>),
    Changes { title: String, state: Entity<DiffState> },
}

enum Language {
    Starting,
    Ready { server: Arc<Lsp>, busy: Option<String> },
    /// How to install it, if it is known.
    Missing(Option<String>),
    Failed(String),
}

pub struct Workspace {
    runtime: Handle,
    /// The one inside the app.
    own: Server,
    project: Option<Project>,
    folders: HashMap<String, Vec<Entry>>,
    expanded: BTreeSet<String>,
    files: Entity<TreeState>,
    pages: Vec<Page>,
    active: usize,
    terminals: Vec<Entity<Terminal>>,
    terminal: usize,
    terminals_shown: bool,
    languages: HashMap<String, Language>,
    problems: HashMap<String, Vec<Diagnostic>>,
    /// The last thing that went wrong.
    said: Option<String>,
    address: Entity<InputState>,
    token: Entity<InputState>,
    focus: FocusHandle,
    _watching: Vec<Subscription>,
}

impl Workspace {
    pub fn new(runtime: Handle, own: Server, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let files = cx.new(|cx| TreeState::new(cx));
        let watching = vec![cx.subscribe_in(&files, window, |this, _, event: &TreeEvent, window, cx| match event {
            TreeEvent::Expanded(path) => {
                this.expanded.insert(path.to_string());
                this.load(path.to_string(), window, cx);
            }
            TreeEvent::Collapsed(path) => {
                this.expanded.remove(path.as_ref());
            }
        })];
        window.on_window_should_close(cx, {
            let this = cx.weak_entity();
            move |window, cx| this.update(cx, |w, cx| w.leave(window, cx)).unwrap_or(true)
        });
        Self {
            runtime,
            own,
            project: None,
            folders: HashMap::new(),
            expanded: BTreeSet::new(),
            files,
            pages: vec![],
            active: 0,
            terminals: vec![],
            terminal: 0,
            terminals_shown: false,
            languages: HashMap::new(),
            problems: HashMap::new(),
            said: None,
            address: cx.new(|cx| InputState::new(window, cx).placeholder("http://192.168.1.10:7117")),
            token: cx.new(|cx| InputState::new(window, cx).placeholder("Token").masked(true)),
            focus: cx.focus_handle(),
            _watching: watching,
        }
    }

    /// Runs something that can fail, and says so.
    fn attempt<T: 'static>(&mut self, work: impl std::future::Future<Output = Result<T>> + 'static, window: &mut Window, cx: &mut Context<Self>, then: impl FnOnce(&mut Self, T, &mut Window, &mut Context<Self>) + 'static) {
        cx.spawn_in(window, async move |this, cx| {
            let result = work.await;
            this.update_in(cx, |this, window, cx| {
                match result {
                    Ok(v) => {
                        this.said = None;
                        then(this, v, window, cx);
                    }
                    Err(e) => this.said = Some(e.to_string()),
                }
                cx.notify();
            })
        })
        .detach();
    }

    // ---------- Project ----------

    pub fn open_project(&mut self, server: Option<Server>, path: String, window: &mut Window, cx: &mut Context<Self>) {
        let server = server.unwrap_or_else(|| self.own.clone());
        self.attempt(
            async move {
                // Without a folder, the last one of that machine.
                let path = if path.is_empty() { server.info().await.map(|i| i.recent.into_iter().next().unwrap_or(i.home))? } else { path };
                server.open(&path).await
            },
            window,
            cx,
            |this, project, window, cx| {
                window.set_window_title(&format!("{} – AI IDE", project.name));
                for page in this.pages.drain(..) {
                    if let Page::Code(d) = page {
                        d.read(cx).closed();
                    }
                }
                this.project = Some(project);
                this.active = 0;
                this.terminals.clear();
                this.languages.clear();
                this.problems.clear();
                this.folders.clear();
                this.expanded.clear();
                this.load(String::new(), window, cx);
                window.focus(&this.focus, cx);
            },
        );
    }

    fn connect(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (address, token) = (self.address.read(cx).value(), self.token.read(cx).value());
        let token = Some(token.as_ref()).filter(|t| !t.trim().is_empty());
        match Server::new(&address, token, self.runtime.clone()) {
            Ok(server) => self.open_project(Some(server), String::new(), window, cx),
            Err(e) => {
                self.said = Some(e.to_string());
                cx.notify();
            }
        }
    }

    fn choose_folder(&mut self, _: &OpenFolder, window: &mut Window, cx: &mut Context<Self>) {
        let chosen = cx.prompt_for_paths(PathPromptOptions { files: false, directories: true, multiple: false, prompt: Some("Abrir".into()) });
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(paths))) = chosen.await else { return };
            let Some(path) = paths.into_iter().next() else { return };
            let _ = this.update_in(cx, |this, window, cx| this.open_project(None, path.to_string_lossy().into_owned(), window, cx));
        })
        .detach();
    }

    fn load(&mut self, folder: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(project) = self.project.clone() else { return };
        let path = folder.clone();
        self.attempt(async move { project.tree(&path).await }, window, cx, move |this, entries, _, cx| {
            this.folders.insert(folder, entries);
            let items = this.items("");
            this.files.update(cx, |t, cx| {
                let selected = t.selected_index();
                t.set_items(items, cx);
                t.set_selected_index(selected, cx);
            });
        });
    }

    fn items(&self, folder: &str) -> Vec<TreeItem> {
        let entries = self.folders.get(folder).map(Vec::as_slice).unwrap_or_default();
        entries
            .iter()
            .map(|e| {
                let item = TreeItem::new(e.path.clone(), e.name.clone());
                if !e.dir {
                    return item;
                }
                let open = self.expanded.contains(&e.path);
                item.folder(true).expanded(open).children(if open { self.items(&e.path) } else { vec![] })
            })
            .collect()
    }

    // ---------- Files ----------

    fn document(&self) -> Option<&Entity<Document>> {
        match self.pages.get(self.active) {
            Some(Page::Code(d)) => Some(d),
            _ => None,
        }
    }

    fn documents(&self) -> impl Iterator<Item = &Entity<Document>> {
        self.pages.iter().filter_map(|p| match p {
            Page::Code(d) => Some(d),
            _ => None,
        })
    }

    fn show(&mut self, page: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.active = page.min(self.pages.len().saturating_sub(1));
        match self.document().cloned() {
            Some(d) => {
                let editor = d.read(cx).editor.clone();
                editor.update(cx, |e, cx| e.focus(window, cx));
            }
            None => window.focus(&self.focus, cx),
        }
        cx.notify();
    }

    /// Opens a file by its whole path. The task ends when it is open.
    fn open_whole(&mut self, path: &str, in_front: bool, window: &mut Window, cx: &mut Context<Self>) -> Task<Result<Entity<Document>>> {
        let uri = paths::uri(path);
        if let Some(i) = self.pages.iter().position(|p| matches!(p, Page::Code(d) if d.read(cx).uri == uri)) {
            if in_front {
                self.show(i, window, cx);
            }
            let Some(Page::Code(d)) = self.pages.get(i) else { unreachable!() };
            return Task::ready(Ok(d.clone()));
        }
        let Some((project, name)) = self.project.as_ref().and_then(|p| p.beside(path)) else { return Task::ready(Err(anyhow::anyhow!("No hay ningún proyecto abierto"))) };
        let foreign = self.project.as_ref().is_some_and(|p| p.root != project.root);
        cx.spawn_in(window, async move |this, cx| {
            let file = project.read(&name).await?;
            this.update_in(cx, |this, window, cx| {
                // Asked for twice before it arrived.
                if let Some(d) = this.documents().find(|d| d.read(cx).uri == uri) {
                    return d.clone();
                }
                let document = cx.new(|cx| Document::new(&project, &name, foreign, file, window, cx));
                this._watching.push(cx.observe(&document, |_, _, cx| cx.notify()));
                this.pages.push(Page::Code(document.clone()));
                if in_front {
                    this.show(this.pages.len() - 1, window, cx);
                }
                this.analyse(&document, window, cx);
                cx.notify();
                document
            })
        })
    }

    pub fn open_file(&mut self, path: &str, at: Option<Position>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(project) = &self.project else { return };
        let opened = self.open_whole(&project.absolute(path), true, window, cx);
        self.attempt(opened, window, cx, move |_, document, window, cx| {
            if let Some(at) = at {
                document.update(cx, |d, cx| d.go_to(at, window, cx));
            }
        });
    }

    /// Whether it is a file that can be opened.
    pub fn open_uri(&mut self, uri: &str, at: Position, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(path) = paths::from_uri(uri) else { return false };
        let opened = self.open_whole(&path, true, window, cx);
        self.attempt(opened, window, cx, move |_, document, window, cx| document.update(cx, |d, cx| d.go_to(at, window, cx)));
        true
    }

    /// Changes files, open or not, and saves them.
    pub fn apply(&mut self, changes: Vec<(String, Vec<TextEdit>)>, window: &mut Window, cx: &mut Context<Self>) -> Task<Result<()>> {
        cx.spawn_in(window, async move |this, cx| {
            for (uri, edits) in changes {
                let path = paths::from_uri(&uri).ok_or_else(|| anyhow::anyhow!("No se puede cambiar {uri}"))?;
                let inside = this.read_with(cx, |this, _| this.project.as_ref().is_some_and(|p| p.relative(&path).is_some()))?;
                anyhow::ensure!(inside, "El cambio afecta a un archivo fuera del proyecto");
                let document = this.update_in(cx, |this, window, cx| this.open_whole(&path, false, window, cx))?.await?;
                document
                    .update_in(cx, |d, window, cx| {
                        d.apply(edits, window, cx);
                        d.save(cx)
                    })?
                    .await?;
            }
            Ok(())
        })
    }

    fn save(&mut self, _: &Save, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(d) = self.document().cloned().filter(|d| d.read(cx).changed) {
            let saved = d.update(cx, |d, cx| d.save(cx));
            self.attempt(saved, window, cx, |_, _, _, _| {});
        }
    }

    /// Before closing the window: whether there is nothing left to save.
    fn leave(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let left: Vec<_> = self.documents().filter(|d| d.read(cx).changed).cloned().collect();
        if left.is_empty() {
            return true;
        }
        let all: Vec<_> = left.iter().map(|d| d.update(cx, |d, cx| d.save(cx))).collect();
        let saved = async move {
            for s in all {
                s.await?;
            }
            Ok(())
        };
        self.attempt(saved, window, cx, |_, _, window, _| window.remove_window());
        false
    }

    fn close(&mut self, page: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Page::Code(d)) = self.pages.get(page) else {
            return self.remove(page, window, cx);
        };
        let d = d.clone();
        if !d.read(cx).changed {
            return self.remove(page, window, cx);
        }
        let saved = d.update(cx, |d, cx| d.save(cx));
        self.attempt(saved, window, cx, move |this, _, window, cx| {
            if let Some(i) = this.pages.iter().position(|p| matches!(p, Page::Code(other) if *other == d)) {
                this.remove(i, window, cx);
            }
        });
    }

    fn remove(&mut self, page: usize, window: &mut Window, cx: &mut Context<Self>) {
        if page >= self.pages.len() {
            return;
        }
        if let Page::Code(d) = self.pages.remove(page) {
            d.read(cx).closed();
        }
        let next = if page < self.active { self.active - 1 } else { self.active };
        self.show(next, window, cx);
    }

    fn close_tab(&mut self, _: &CloseTab, window: &mut Window, cx: &mut Context<Self>) {
        self.close(self.active, window, cx);
    }
    fn next_tab(&mut self, _: &NextTab, window: &mut Window, cx: &mut Context<Self>) {
        self.show((self.active + 1) % self.pages.len().max(1), window, cx);
    }
    fn previous_tab(&mut self, _: &PreviousTab, window: &mut Window, cx: &mut Context<Self>) {
        let all = self.pages.len().max(1);
        self.show((self.active + all - 1) % all, window, cx);
    }

    fn toggle_breakpoint(&mut self, _: &ToggleBreakpoint, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(d) = self.document().cloned() {
            d.update(cx, |d, cx| d.toggle_breakpoint(d.cursor(cx).0 as usize - 1, cx));
        }
    }

    /// What has changed in the file since the last commit.
    fn compare(&mut self, _: &Compare, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(project), Some(d)) = (self.project.clone(), self.document()) else { return };
        let path = d.read(cx).path.clone();
        let file = path.clone();
        self.attempt(
            async move {
                let patch = project.git(&["diff", "HEAD", "--", &file]).await?;
                anyhow::ensure!(!patch.trim().is_empty(), "No hay cambios que comparar");
                DiffFile::parse(&patch).map_err(|e| anyhow::anyhow!("{e}"))
            },
            window,
            cx,
            move |this, files, window, cx| {
                let state = cx.new(|cx| DiffState::new(files, cx).with_mode(DiffMode::Split));
                let name = path.rsplit('/').next().unwrap_or_default();
                this.pages.push(Page::Changes { title: format!("Cambios: {name}"), state });
                this.show(this.pages.len() - 1, window, cx);
            },
        );
    }

    // ---------- Languages ----------

    pub fn problems_of(&self, uri: &str) -> Vec<Diagnostic> {
        self.problems.get(uri).cloned().unwrap_or_default()
    }

    /// Shows the file to the language server of its language, starting it if it is the first.
    fn analyse(&mut self, document: &Entity<Document>, window: &mut Window, cx: &mut Context<Self>) {
        let (language, wanted) = (document.read(cx).language, document.read(cx).analysable(cx));
        let Some(project) = self.project.clone().filter(|_| wanted) else { return };
        match self.languages.get(language) {
            Some(Language::Ready { server, .. }) => {
                let (server, this) = (server.clone(), cx.weak_entity());
                document.update(cx, |d, cx| {
                    d.attach(&server, this, cx);
                });
                let known = self.problems_of(&document.read(cx).uri);
                document.update(cx, |d, cx| d.show_problems(&known, cx));
                return;
            }
            Some(_) => return,
            None => self.languages.insert(language.into(), Language::Starting),
        };
        let root = project.root.clone();
        cx.spawn_in(window, async move |this, cx| {
            let started = async {
                let found = project.language_server(language).await?;
                if found.command.is_none() {
                    return Ok(Err(found.install));
                }
                Lsp::start(&project, language, found).await.map(Ok)
            }
            .await;
            let mut events = None;
            let alive = this.update_in(cx, |this, window, cx| {
                // Another project was opened meanwhile.
                if this.project.as_ref().is_none_or(|p| p.root != root) {
                    return;
                }
                match started {
                    Ok(Ok((server, from))) => {
                        for l in server.languages.iter().map(String::as_str).chain([language]) {
                            this.languages.insert(l.into(), Language::Ready { server: server.clone(), busy: None });
                        }
                        let all: Vec<_> = this.documents().filter(|d| server.languages.iter().any(|l| l == d.read(cx).language)).cloned().collect();
                        for d in all {
                            this.analyse(&d, window, cx);
                        }
                        events = Some((server, from));
                    }
                    Ok(Err(install)) => {
                        this.languages.insert(language.into(), Language::Missing(install));
                    }
                    Err(e) => {
                        this.languages.insert(language.into(), Language::Failed(e.to_string()));
                    }
                }
                cx.notify();
            });
            let (Ok(()), Some((server, mut events))) = (alive, events) else { return };
            while let Some(event) = events.recv().await {
                let server = server.clone();
                if this.update_in(cx, |this, window, cx| this.hear(&server, event, window, cx)).is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    fn hear(&mut self, server: &Arc<Lsp>, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Event::Diagnostics { uri, found } => {
                if let Some(d) = self.documents().find(|d| d.read(cx).uri == uri).cloned() {
                    d.update(cx, |d, cx| d.show_problems(&found, cx));
                }
                if found.is_empty() {
                    self.problems.remove(&uri);
                } else {
                    self.problems.insert(uri, found);
                }
            }
            Event::Busy(what) => {
                for l in self.languages.values_mut() {
                    match l {
                        Language::Ready { server: s, busy } if Arc::ptr_eq(s, server) => *busy = what.clone(),
                        _ => {}
                    }
                }
            }
            Event::Edit(edit, done) => {
                let applied = self.apply(edits_of(edit), window, cx);
                cx.spawn(async move |_, _| {
                    let _ = done.send(applied.await.is_ok());
                })
                .detach();
            }
            Event::Closed => {
                let text = format!("{} se ha detenido", server.name);
                for l in self.languages.values_mut() {
                    if matches!(l, Language::Ready { server: s, .. } if Arc::ptr_eq(s, server)) {
                        *l = Language::Failed(text.clone());
                    }
                }
            }
        }
        cx.notify();
    }

    // ---------- Terminals ----------

    fn new_terminal(&mut self, _: &NewTerminal, window: &mut Window, cx: &mut Context<Self>) {
        let Some(project) = self.project.clone() else { return };
        self.terminals_shown = true;
        let asked = project.clone();
        self.attempt(async move { asked.start(None, "Terminal", (100, 24)).await }, window, cx, move |this, info, window, cx| {
            let terminal = cx.new(|cx| Terminal::new(&project, info, cx));
            this._watching.push(cx.observe(&terminal, |_, _, cx| cx.notify()));
            window.focus(&terminal.focus_handle(cx), cx);
            this.terminals.push(terminal);
            this.terminal = this.terminals.len() - 1;
        });
    }

    fn toggle_terminal(&mut self, _: &ToggleTerminal, window: &mut Window, cx: &mut Context<Self>) {
        if self.terminals.is_empty() {
            return self.new_terminal(&NewTerminal, window, cx);
        }
        self.terminals_shown = !self.terminals_shown;
        if self.terminals_shown {
            window.focus(&self.terminals[self.terminal].focus_handle(cx), cx);
            cx.notify();
        } else {
            self.show(self.active, window, cx);
        }
    }

    fn close_terminal(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let id = self.terminals.remove(index).read(cx).id;
        self.terminal = self.terminal.min(self.terminals.len().saturating_sub(1));
        self.terminals_shown = !self.terminals.is_empty();
        if let Some(project) = self.project.clone() {
            self.attempt(async move { project.close_terminal(id).await }, window, cx, |_, _, _, _| {});
        }
        cx.notify();
    }

    // ---------- Drawing ----------

    fn welcome(&self, cx: &mut Context<Self>) -> impl IntoElement {
        v_flex().size_full().items_center().justify_center().child(
            v_flex()
                .w(px(420.))
                .gap_3()
                .child(div().text_2xl().font_weight(FontWeight::BOLD).child("AI IDE"))
                .child(Button::new("open").primary().label("Abrir una carpeta de este equipo").on_click(cx.listener(|this, _, window, cx| this.choose_folder(&OpenFolder, window, cx))))
                .child(div().mt_4().text_color(cx.theme().muted_foreground).child("O conectarse a un servidor de AI IDE en otro equipo:"))
                .child(Input::new(&self.address).aria_label("Dirección"))
                .child(Input::new(&self.token).aria_label("Token"))
                .child(Button::new("connect").label("Conectar").on_click(cx.listener(|this, _, window, cx| this.connect(window, cx)))),
        )
    }

    fn file_tree(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let this = cx.weak_entity();
        let muted = cx.theme().muted_foreground;
        v_flex().size_full().bg(cx.theme().sidebar).child(
            tree(&self.files, move |index, entry, selected, _, _| {
                let (item, this) = (entry.item().clone(), this.clone());
                let folder = entry.is_folder();
                let icon = match (folder, entry.is_expanded()) {
                    (true, true) => IconName::FolderOpen,
                    (true, false) => IconName::Folder,
                    _ => IconName::File,
                };
                let path = item.id.clone();
                ListItem::new(index)
                    .selected(selected)
                    .py_0p5()
                    .pl(px(8. + 14. * entry.depth() as f32))
                    .child(h_flex().gap_1p5().text_sm().child(Icon::new(icon).small().text_color(muted)).child(item.label.clone()))
                    .when(!folder, |row| {
                        row.on_click(move |_, window, cx| {
                            let _ = this.update(cx, |w, cx| w.open_file(&path, None, window, cx));
                        })
                    })
            })
            .size_full()
            .p_1(),
        )
    }

    fn page_tabs(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tabs = self.pages.iter().enumerate().map(|(i, page)| {
            let (title, changed) = match page {
                Page::Code(d) => {
                    let d = d.read(cx);
                    (d.path.rsplit('/').next().unwrap_or_default().to_owned(), d.changed)
                }
                Page::Changes { title, .. } => (title.clone(), false),
            };
            let close = Button::new(("close", i)).ghost().xsmall().icon(IconName::Close).tooltip("Cerrar").on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.close(i, window, cx);
            }));
            Tab::new().label(if changed { format!("● {title}") } else { title }).suffix(close)
        });
        TabBar::new("pages").selected_index(self.active).children(tabs).on_click(cx.listener(|this, i: &usize, window, cx| this.show(*i, window, cx)))
    }

    fn terminal_panel(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tabs = self.terminals.iter().enumerate().map(|(i, t)| {
            let t = t.read(cx);
            let close = Button::new(("close-terminal", i)).ghost().xsmall().icon(IconName::Close).tooltip("Cerrar").on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.close_terminal(i, window, cx);
            }));
            Tab::new().label(t.title.clone()).suffix(close)
        });
        v_flex()
            .size_full()
            .child(
                h_flex()
                    .w_full()
                    .child(div().flex_1().child(TabBar::new("terminals").selected_index(self.terminal).children(tabs).on_click(cx.listener(|this, i: &usize, window, cx| {
                        this.terminal = *i;
                        window.focus(&this.terminals[*i].focus_handle(cx), cx);
                        cx.notify();
                    }))))
                    .child(Button::new("new-terminal").ghost().small().icon(IconName::Plus).tooltip("Nuevo terminal").on_click(cx.listener(|this, _, window, cx| this.new_terminal(&NewTerminal, window, cx)))),
            )
            .child(div().flex_1().min_h_0().children(self.terminals.get(self.terminal).cloned()))
    }

    fn status(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let all = self.problems.values().flatten();
        let (mut errors, mut warnings) = (0, 0);
        for d in all {
            match d.severity {
                Some(DiagnosticSeverity::ERROR) | None => errors += 1,
                Some(DiagnosticSeverity::WARNING) => warnings += 1,
                _ => {}
            }
        }
        let document = self.document().map(|d| d.read(cx));
        let language = document.and_then(|d| match self.languages.get(d.language)? {
            Language::Starting => Some("Iniciando el servidor de lenguaje…".into()),
            Language::Ready { server, busy } => Some(busy.as_ref().map_or_else(|| server.name.clone(), |b| format!("{}: {b}", server.name))),
            Language::Missing(install) => Some(install.as_ref().map_or_else(|| "Sin servidor de lenguaje".into(), |i| format!("Falta el servidor de lenguaje: {i}"))),
            Language::Failed(e) => Some(e.clone()),
        });
        let remote = self.project.as_ref().filter(|p| p.server.address() != self.own.address()).map(|p| p.server.address().to_owned());
        h_flex()
            .w_full()
            .px_3()
            .py_1()
            .gap_4()
            .text_xs()
            .text_color(cx.theme().muted_foreground)
            .border_t_1()
            .border_color(cx.theme().border)
            .child(Button::new("terminal").ghost().xsmall().label("Terminal").selected(self.terminals_shown).on_click(cx.listener(|this, _, window, cx| this.toggle_terminal(&ToggleTerminal, window, cx))))
            .child(format!("{errors} errores, {warnings} avisos"))
            .children(self.said.clone().map(|s| div().text_color(cx.theme().danger).child(s)))
            .child(div().flex_1())
            .children(remote)
            .children(language)
            .children(document.map(|d| { let (l, c) = d.cursor(cx); format!("{l}:{c}") }))
    }
}

impl Render for Workspace {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = if self.project.is_none() {
            self.welcome(cx).into_any_element()
        } else {
            let page = match self.pages.get(self.active) {
                Some(Page::Code(d)) => d.clone().into_any_element(),
                Some(Page::Changes { state, .. }) => Diff::new(state).size_full().into_any_element(),
                None => div().size_full().into_any_element(),
            };
            let middle = v_flex().size_full().child(self.page_tabs(cx)).child(div().flex_1().min_h_0().child(page));
            h_resizable("main")
                .child(resizable_panel().size(px(260.)).child(self.file_tree(cx)))
                .child(resizable_panel().child(
                    v_resizable("center")
                        .child(resizable_panel().child(middle))
                        .child(resizable_panel().size(px(260.)).visible(self.terminals_shown).child(self.terminal_panel(cx))),
                ))
                .into_any_element()
        };
        v_flex()
            .key_context("Workspace")
            .track_focus(&self.focus)
            .size_full()
            .bg(cx.theme().background)
            .text_color(cx.theme().foreground)
            .on_action(cx.listener(Self::save))
            .on_action(cx.listener(Self::close_tab))
            .on_action(cx.listener(Self::next_tab))
            .on_action(cx.listener(Self::previous_tab))
            .on_action(cx.listener(Self::new_terminal))
            .on_action(cx.listener(Self::toggle_terminal))
            .on_action(cx.listener(Self::compare))
            .on_action(cx.listener(Self::choose_folder))
            .on_action(cx.listener(Self::toggle_breakpoint))
            .child(div().flex_1().min_h_0().child(body))
            .child(self.status(cx))
    }
}
