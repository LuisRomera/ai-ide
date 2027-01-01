//! An open file: its editor, and what its language server says about it.

use crate::{languages, workspace::Workspace};
use aide_client::{lsp::Lsp, paths, FileContent, Project};
use anyhow::{bail, Result};
use gpui_kit::{
    component::{
        input::{
            CodeActionProvider, CompletionProvider, DefinitionProvider, Editor, EditorState, GutterColumn, HoverProvider, InputEditsEvent, InputEvent, InputHitArea, RenameProvider, Rope,
            RopeExt,
        },
        ActiveTheme as _,
    },
    prelude::*,
    *,
};
use lsp_types::{Position, *};
use serde_json::{json, Value};
use std::{collections::BTreeSet, ops::Range, rc::Rc, sync::Arc};
use tokio::sync::Mutex;

/// Language servers read the whole file each time: past this they would only be in the way.
const MAX_ANALYSED: usize = 4 * 1024 * 1024;
const MAX_SUGGESTIONS: usize = 200;

pub struct Document {
    pub path: String,
    pub uri: String,
    /// For the language servers.
    pub language: &'static str,
    pub editor: Entity<EditorState>,
    pub changed: bool,
    pub breakpoints: BTreeSet<usize>,
    /// Outside the project: the code of a library.
    pub foreign: bool,
    project: Project,
    /// On the disk. Whoever saves keeps it meanwhile, so that saving twice is not taken for a change of someone else.
    version: Arc<Mutex<String>>,
    /// Its text there.
    saved: Rope,
    lsp: Option<Arc<Lsp>>,
    asks: Option<Rc<Asks>>,
    /// As the language server has it.
    sent: (i32, Rope),
    _watching: Vec<Subscription>,
}

/// Lines and columns as the protocol counts them, from a place in the text.
fn to_protocol(text: &Rope, offset: usize) -> (u32, u32) {
    let at = text.offset_to_point(offset);
    let line = text.slice_line(at.row);
    let mut left = at.column;
    let units = line.chars().take_while(|c| left >= c.len_utf8() && { left -= c.len_utf8(); true }).map(char::len_utf16).sum::<usize>();
    (at.row as u32, units as u32)
}

/// The editor counts characters where the protocol counts UTF-16 units.
fn from_protocol(text: &Rope, at: Position) -> Position {
    if at.line as usize >= text.lines_len() {
        return at;
    }
    let mut left = at.character as usize;
    let chars = text.slice_line(at.line as usize).chars().take_while(|c| left >= c.len_utf16() && { left -= c.len_utf16(); true }).count();
    Position::new(at.line, chars as u32)
}

pub fn range_from(text: &Rope, r: lsp_types::Range) -> lsp_types::Range {
    lsp_types::Range::new(from_protocol(text, r.start), from_protocol(text, r.end))
}

fn edits_from(text: &Rope, edits: Vec<TextEdit>) -> Vec<TextEdit> {
    edits.into_iter().map(|e| TextEdit { range: range_from(text, e.range), new_text: e.new_text }).collect()
}

/// Each server writes the same address in its way.
fn same_file(a: &str, b: &str) -> bool {
    a == b || paths::from_uri(a).is_some_and(|p| paths::from_uri(b) == Some(p))
}

/// The edits of each file in a change.
pub fn edits_of(change: WorkspaceEdit) -> Vec<(String, Vec<TextEdit>)> {
    let plain = |edits: Vec<OneOf<TextEdit, AnnotatedTextEdit>>| {
        edits.into_iter().map(|e| match e { OneOf::Left(e) => e, OneOf::Right(e) => e.text_edit }).collect()
    };
    match change.document_changes {
        Some(DocumentChanges::Edits(all)) => all.into_iter().map(|d| (d.text_document.uri.to_string(), plain(d.edits))).collect(),
        Some(DocumentChanges::Operations(all)) => all
            .into_iter()
            .filter_map(|d| match d {
                DocumentChangeOperation::Edit(d) => Some((d.text_document.uri.to_string(), plain(d.edits))),
                DocumentChangeOperation::Op(_) => None,
            })
            .collect(),
        None => change.changes.unwrap_or_default().into_iter().map(|(uri, edits)| (uri.to_string(), edits)).collect(),
    }
}

impl Document {
    pub fn new(project: &Project, path: &str, foreign: bool, file: FileContent, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (language, grammar) = languages::of(path);
        let editor = cx.new(|cx| {
            EditorState::new(window, cx).language(grammar).folding(true).soft_wrap(false).default_value(file.content)
        });
        let watching = vec![
            cx.subscribe(&editor, |this, editor, event: &InputEditsEvent, cx| {
                this.compare_with_saved(cx);
                this.tell(event, &editor, cx);
                cx.notify();
            }),
            cx.subscribe(&editor, |_, _, _: &InputEvent, cx| cx.notify()),
            cx.observe(&editor, |_, _, cx| cx.notify()),
        ];
        let text = editor.read(cx).text().clone();
        Self {
            path: path.into(),
            uri: paths::uri(&project.absolute(path)),
            language,
            editor,
            changed: false,
            breakpoints: BTreeSet::new(),
            foreign,
            project: project.clone(),
            version: Arc::new(Mutex::new(file.version)),
            saved: text.clone(),
            lsp: None,
            asks: None,
            sent: (1, text),
            _watching: watching,
        }
    }

    fn compare_with_saved(&mut self, cx: &App) {
        let text = self.editor.read(cx).text();
        self.changed = text.len() != self.saved.len() || *text != self.saved;
    }

    /// Tells the language server what has changed.
    fn tell(&mut self, event: &InputEditsEvent, editor: &Entity<EditorState>, cx: &App) {
        let Some(lsp) = &self.lsp else { return };
        let (version, before) = &mut self.sent;
        *version += 1;
        let mut changes = Vec::new();
        if lsp.incremental() {
            for (edit, after) in event.edits() {
                let place = |offset| { let (line, character) = to_protocol(before, offset); Position::new(line, character) };
                changes.push(TextDocumentContentChangeEvent {
                    range: Some(lsp_types::Range::new(place(edit.start_byte), place(edit.old_end_byte))),
                    range_length: None,
                    text: after.slice(edit.start_byte..edit.new_end_byte).to_string(),
                });
                *before = after.clone();
            }
        } else {
            *before = editor.read(cx).text().clone();
            changes.push(TextDocumentContentChangeEvent { range: None, range_length: None, text: before.to_string() });
        }
        lsp.changed(&self.uri, *version, &changes);
    }

    /// Whether a language server should look at it.
    pub fn analysable(&self, cx: &App) -> bool {
        self.lsp.is_none() && self.language != "plaintext" && self.editor.read(cx).text().len() <= MAX_ANALYSED
    }

    pub fn attach(&mut self, lsp: &Arc<Lsp>, workspace: WeakEntity<Workspace>, cx: &mut Context<Self>) {
        let text = self.editor.read(cx).text().clone();
        let language = match (self.language, self.path.rsplit('.').next()) {
            ("typescript", Some("tsx")) => "typescriptreact",
            ("javascript", Some("jsx")) => "javascriptreact",
            ("shell", _) => "shellscript",
            (l, _) => l,
        };
        lsp.opened(&self.uri, language, &text.to_string());
        self.sent = (1, text);
        self.lsp = Some(lsp.clone());
        let asks = Rc::new(Asks { lsp: lsp.clone(), uri: self.uri.clone(), triggers: lsp.triggers(), workspace: workspace.clone() });
        self.asks = lsp.can("definitionProvider").then(|| asks.clone());
        self.editor.update(cx, |editor, _| {
            let to = editor.lsp_mut();
            to.completion_provider = lsp.can("completionProvider").then(|| asks.clone() as _);
            to.hover_provider = lsp.can("hoverProvider").then(|| asks.clone() as _);
            to.definition_provider = lsp.can("definitionProvider").then(|| asks.clone() as _);
            to.rename_provider = lsp.can("renameProvider").then(|| asks.clone() as _);
            to.code_action_providers = if lsp.can("codeActionProvider") { vec![asks as _] } else { vec![] };
            to.show_document = Some(Rc::new(move |show, window, cx| {
                let at = show.selection.map(|s| s.start).unwrap_or_default();
                let uri = show.uri.to_string();
                workspace.update(cx, |w, cx| w.open_uri(&uri, at, window, cx)).unwrap_or(false)
            }));
        });
    }

    pub fn show_problems(&mut self, found: &[Diagnostic], cx: &mut Context<Self>) {
        self.editor.update(cx, |editor, cx| {
            let text = editor.text().clone();
            let Some(set) = editor.diagnostics_mut() else { return };
            set.reset(&text);
            set.extend(found.iter().map(|d| Diagnostic { range: range_from(&text, d.range), ..d.clone() }));
            cx.notify();
        });
    }

    /// `line` and `character` as the protocol counts them.
    pub fn go_to(&mut self, at: Position, window: &mut Window, cx: &mut Context<Self>) {
        self.editor.update(cx, |editor, cx| {
            let at = from_protocol(editor.text(), at);
            editor.set_cursor_position(at, window, cx);
            editor.focus(window, cx);
        });
    }

    /// The editor only goes if the mouse was already still over the word.
    fn go_to_definition(&mut self, offset: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(asks) = self.asks.clone() else { return };
        let text = self.editor.read(cx).text().clone();
        let found = asks.definitions(&text, offset, window, cx);
        cx.spawn_in(window, async move |_, cx| {
            let Some(to) = found.await?.into_iter().next() else { return Ok(()) };
            asks.workspace.update_in(cx, |w, window, cx| w.open_uri(&to.target_uri.to_string(), to.target_selection_range.start, window, cx))?;
            anyhow::Ok(())
        })
        .detach_and_log_err(cx);
    }

    pub fn apply(&mut self, edits: Vec<TextEdit>, window: &mut Window, cx: &mut Context<Self>) {
        self.editor.update(cx, |editor, cx| {
            let text = editor.text().clone();
            let edits = edits_from(&text, edits).into_iter().map(|e| (text.position_to_offset(&e.range.start)..text.position_to_offset(&e.range.end), e.new_text));
            editor.replace_ranges(edits, window, cx);
        });
    }

    pub fn save(&mut self, cx: &mut Context<Self>) -> Task<Result<()>> {
        let saving = self.editor.read(cx).text().clone();
        let text = saving.to_string();
        let (project, path, version) = (self.project.clone(), self.path.clone(), self.version.clone());
        cx.spawn(async move |this, cx| {
            let mut version = version.lock().await;
            let saved = project.write(&path, &text, Some(&version)).await;
            this.update(cx, |this, cx| {
                cx.notify();
                match saved {
                    Ok(new) => {
                        *version = new;
                        this.saved = saving;
                        // It may have been written in meanwhile.
                        this.compare_with_saved(cx);
                        if let Some(lsp) = &this.lsp {
                            lsp.saved(&this.uri);
                        }
                        Ok(())
                    }
                    Err(e) => Err(e),
                }
            })?
        })
    }

    pub fn closed(&self) {
        if let Some(lsp) = &self.lsp {
            lsp.closed(&self.uri);
        }
    }

    pub fn toggle_breakpoint(&mut self, line: usize, cx: &mut Context<Self>) {
        if !self.breakpoints.remove(&line) {
            self.breakpoints.insert(line);
        }
        cx.notify();
    }

    /// Line and column from 1, as they are shown.
    pub fn cursor(&self, cx: &App) -> (u32, u32) {
        let p = self.editor.read(cx).cursor_position();
        (p.line + 1, p.character + 1)
    }
}

impl Render for Document {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (this, editor) = (cx.entity(), self.editor.clone());
        let red = cx.theme().danger;
        // Over the numbers of the lines, where each one is once the editor has been drawn.
        let marks = canvas(|_, _, _| (), move |_, _, window, cx| {
            let editor = editor.read(cx);
            let Some(height) = editor.line_height() else { return };
            let input = editor.input_bounds();
            for &line in &this.read(cx).breakpoints {
                let Some(row) = editor.row_bounds(line) else { continue };
                let side = height * 0.62;
                let corner = point(input.origin.x + px(4.), row.origin.y + (height - side) / 2.);
                if corner.y > input.origin.y - side && corner.y < input.bottom() {
                    window.paint_quad(fill(Bounds::new(corner, size(side, side)), red).corner_radii(side / 2.));
                }
            }
        })
        .absolute()
        .size_full();
        div()
            .size_full()
            .relative()
            .capture_any_mouse_down(cx.listener(|this, event: &MouseDownEvent, window, cx| {
                let Some(hit) = this.editor.read(cx).hit_test(event.position).filter(|h| event.button == MouseButton::Left && !h.spacer) else { return };
                let m = event.modifiers;
                match (hit.area, hit.row) {
                    (InputHitArea::Gutter { column, .. }, Some(line)) if column != Some(GutterColumn::FoldIcons) => this.toggle_breakpoint(line, cx),
                    (InputHitArea::Text { offset, .. }, _) if m.secondary(cx) && !m.alt && !m.shift => this.go_to_definition(offset, window, cx),
                    _ => return,
                }
                cx.stop_propagation();
            }))
            .child(Editor::new(&self.editor).appearance(false).bordered(false).readonly(self.foreign).size_full())
            .child(marks)
    }
}

/// Passes on what the editor asks for to the language server.
///
/// Each thing is asked for in a task, which starts once the changes in the text have been told.
struct Asks {
    lsp: Arc<Lsp>,
    uri: String,
    triggers: Vec<String>,
    workspace: WeakEntity<Workspace>,
}

/// How well a suggestion suits what has been written: less is better, and nothing is that it does not.
fn suits(written: &str, name: &str) -> Option<usize> {
    if written.is_empty() {
        return Some(0);
    }
    let (w, n) = (written.to_lowercase(), name.to_lowercase());
    if name.starts_with(written) {
        return Some(0);
    }
    if n.starts_with(&w) {
        return Some(1);
    }
    let mut left = n.chars();
    let all = w.chars().all(|c| left.any(|l| l == c));
    (all && n.chars().next() == w.chars().next()).then_some(2).or_else(|| n.contains(&w).then_some(3))
}

impl CompletionProvider for Asks {
    fn completions(&self, text: &Rope, offset: usize, trigger: CompletionContext, _: &mut Window, cx: &mut App) -> Task<Result<CompletionResponse>> {
        let (lsp, uri, text, triggers) = (self.lsp.clone(), self.uri.clone(), text.clone(), self.triggers.clone());
        cx.spawn(async move |_| {
            let last = text.slice(..offset).chars_at(offset).reversed().next().map(String::from).unwrap_or_default();
            // Servers give nothing for a character that they did not ask for.
            let context = if trigger.trigger_kind == CompletionTriggerKind::TRIGGER_CHARACTER && triggers.contains(&last) { json!({ "triggerKind": 2, "triggerCharacter": last }) } else { json!({ "triggerKind": 1 }) };
            let extra = json!({ "context": context });
            let got: Option<CompletionResponse> = lsp.at("textDocument/completion", &uri, to_protocol(&text, offset), extra).await?;
            let items = match got {
                Some(CompletionResponse::Array(items)) => items,
                Some(CompletionResponse::List(list)) => list.items,
                None => vec![],
            };
            let at = text.offset_to_point(offset);
            let line = text.slice_line(at.row).to_string();
            let start = line[..at.column].rfind(|c: char| !c.is_alphanumeric() && c != '_' && c != '$').map_or(0, |i| i + line[i..].chars().next().map_or(1, char::len_utf8));
            let written = &line[start..at.column];
            if written.starts_with(|c: char| c.is_ascii_digit()) {
                return Ok(CompletionResponse::Array(vec![]));
            }
            let word = lsp_types::Range::new(text.offset_to_position(offset - written.len()), text.offset_to_position(offset));
            let mut items: Vec<_> = items.into_iter().filter_map(|i| Some((suits(written, i.filter_text.as_deref().unwrap_or(&i.label))?, i))).collect();
            items.sort_by(|(a, x), (b, y)| a.cmp(b).then_with(|| x.sort_text.as_ref().unwrap_or(&x.label).cmp(y.sort_text.as_ref().unwrap_or(&y.label))));
            items.truncate(MAX_SUGGESTIONS);
            Ok(CompletionResponse::Array(
                items
                    .into_iter()
                    .map(|(_, mut i)| {
                        // Always with its place: the editor would take what was written before the word as part of it.
                        i.text_edit = Some(CompletionTextEdit::Edit(match i.text_edit {
                            Some(CompletionTextEdit::Edit(e)) => TextEdit { range: range_from(&text, e.range), new_text: e.new_text },
                            Some(CompletionTextEdit::InsertAndReplace(e)) => TextEdit { range: range_from(&text, e.insert), new_text: e.new_text },
                            None => TextEdit { range: word, new_text: i.insert_text.clone().unwrap_or_else(|| i.label.clone()) },
                        }));
                        i.additional_text_edits = i.additional_text_edits.map(|e| edits_from(&text, e));
                        i
                    })
                    .collect(),
            ))
        })
    }

    fn is_completion_trigger(&self, _: usize, new_text: &str, _: &mut App) -> bool {
        new_text.chars().next_back().is_some_and(|c| c.is_alphanumeric() || c == '_') || self.triggers.iter().any(|t| t == new_text)
    }
}

impl HoverProvider for Asks {
    fn hover(&self, text: &Rope, offset: usize, _: &mut Window, cx: &mut App) -> Task<Result<Option<Hover>>> {
        let (lsp, uri, text) = (self.lsp.clone(), self.uri.clone(), text.clone());
        cx.spawn(async move |_| {
            let hover: Option<Hover> = lsp.at("textDocument/hover", &uri, to_protocol(&text, offset), json!({})).await?;
            Ok(hover.map(|h| Hover { range: h.range.map(|r| range_from(&text, r)), ..h }))
        })
    }
}

impl DefinitionProvider for Asks {
    fn definitions(&self, text: &Rope, offset: usize, _: &mut Window, cx: &mut App) -> Task<Result<Vec<LocationLink>>> {
        let (lsp, uri, text) = (self.lsp.clone(), self.uri.clone(), text.clone());
        cx.spawn(async move |_| {
            let found: Option<GotoDefinitionResponse> = lsp.at("textDocument/definition", &uri, to_protocol(&text, offset), json!({})).await?;
            let link = |l: Location| LocationLink { origin_selection_range: None, target_uri: l.uri, target_range: l.range, target_selection_range: l.range };
            Ok(match found {
                Some(GotoDefinitionResponse::Scalar(l)) => vec![link(l)],
                Some(GotoDefinitionResponse::Array(all)) => all.into_iter().map(link).collect(),
                Some(GotoDefinitionResponse::Link(all)) => all.into_iter().map(|l| LocationLink { origin_selection_range: l.origin_selection_range.map(|r| range_from(&text, r)), ..l }).collect(),
                None => vec![],
            })
        })
    }
}

impl RenameProvider for Asks {
    fn rename(&self, text: &Rope, offset: usize, new_name: &str, window: &mut Window, cx: &mut App) -> Task<Result<Vec<TextEdit>>> {
        let (lsp, uri, text, workspace) = (self.lsp.clone(), self.uri.clone(), text.clone(), self.workspace.clone());
        let extra = json!({ "newName": new_name });
        window.spawn(cx, async move |cx| {
            let edit: Option<WorkspaceEdit> = lsp.at("textDocument/rename", &uri, to_protocol(&text, offset), extra).await?;
            let Some(edit) = edit else { bail!("No se puede renombrar") };
            let (here, others): (Vec<_>, Vec<_>) = edits_of(edit).into_iter().partition(|(u, _)| same_file(u, &uri));
            workspace.update_in(cx, |w, window, cx| w.apply(others, window, cx))?.await?;
            Ok(edits_from(&text, here.into_iter().flat_map(|(_, e)| e).collect()))
        })
    }
}

impl CodeActionProvider for Asks {
    fn id(&self) -> SharedString {
        "language".into()
    }

    fn code_actions(&self, state: Entity<EditorState>, range: Range<usize>, _: &mut Window, cx: &mut App) -> Task<Result<Vec<CodeAction>>> {
        let (lsp, uri, text) = (self.lsp.clone(), self.uri.clone(), state.read(cx).text().clone());
        let about = self.workspace.upgrade().map(|w| w.read(cx).problems_of(&uri)).unwrap_or_default();
        cx.spawn(async move |_| {
            let place = |offset| { let (line, character) = to_protocol(&text, offset); Position::new(line, character) };
            let range = lsp_types::Range::new(place(range.start), place(range.end));
            let about: Vec<_> = about.into_iter().filter(|d| d.range.start <= range.end && range.start <= d.range.end).collect();
            let params = json!({ "textDocument": { "uri": uri }, "range": range, "context": { "diagnostics": about } });
            let got: Option<Vec<CodeActionOrCommand>> = lsp.request("textDocument/codeAction", params).await?;
            Ok(got
                .unwrap_or_default()
                .into_iter()
                .map(|a| match a {
                    CodeActionOrCommand::CodeAction(a) => a,
                    CodeActionOrCommand::Command(c) => CodeAction { title: c.title.clone(), command: Some(c), ..CodeAction::default() },
                })
                .collect())
        })
    }

    fn perform_code_action(&self, _: Entity<EditorState>, action: CodeAction, _: bool, window: &mut Window, cx: &mut App) -> Task<Result<()>> {
        let (lsp, workspace) = (self.lsp.clone(), self.workspace.clone());
        window.spawn(cx, async move |cx| {
            let action = if action.edit.is_none() && action.data.is_some() { lsp.request("codeAction/resolve", json!(action)).await? } else { action };
            if let Some(edit) = action.edit {
                workspace.update_in(cx, |w, window, cx| w.apply(edits_of(edit), window, cx))?.await?;
            }
            if let Some(c) = action.command {
                let _: Value = lsp.request("workspace/executeCommand", json!({ "command": c.command, "arguments": c.arguments })).await?;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Not the one of the toolkit.
    use core::prelude::v1::test;

    #[test]
    fn counts_as_the_protocol() {
        let text = Rope::from_str("uno\n😀ñx = 1\n");
        let offset = 4 + "😀ñ".len();
        assert_eq!(to_protocol(&text, offset), (1, 3));
        assert_eq!(from_protocol(&text, Position::new(1, 3)), Position::new(1, 2));
        assert_eq!(text.position_to_offset(&Position::new(1, 2)), offset);
        // Past the end of the line or of the text.
        assert_eq!(from_protocol(&text, Position::new(0, 90)), Position::new(0, 3));
        assert_eq!(from_protocol(&text, Position::new(90, 0)), Position::new(90, 0));
    }

    #[test]
    fn suggestions_in_order() {
        assert_eq!(suits("pr", "print"), Some(0));
        assert_eq!(suits("pr", "Print"), Some(1));
        assert_eq!(suits("gn", "get_name"), Some(2));
        assert_eq!(suits("name", "get_name"), Some(3));
        assert_eq!(suits("zz", "get_name"), None);
    }
}
