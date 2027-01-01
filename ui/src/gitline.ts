/** What Git knows about the code, next to it: who wrote the line, and what has changed since the last commit. */
import * as monaco from 'monaco-editor';
// @ts-expect-error it has no types
import { linesDiffComputers } from 'monaco-editor/editor/common/diff/linesDiffComputers.js';
import { api } from './api';
import { Doc, getDoc, onDocSaved } from './docs';
import { attempt, copy, debounce, h, iconButton, menu, toast } from './dom';
import { blame as annotate, git, gitHooks, showCommitOf, showLog } from './git';
import { locale } from './i18n';
import { onPrefs, prefs } from './prefs';
import { activeEditor, extendEditors, openDiff } from './tabs';
import { rollbackItem } from './rollback';

const docOf = (m: monaco.editor.ITextModel) => getDoc(m.uri.toString());
type Editor = monaco.editor.IStandaloneCodeEditor;
type Model = monaco.editor.ITextModel;
interface Blame { hash: string; author: string; time: number; subject: string }
/** Lines of each side: the first, and the one after the last. */
interface Chunk { was: [number, number]; now: [number, number] }

const mine = (m: Model | null): Doc | undefined => { const d = m ? docOf(m) : undefined; return d && !d.external && git.repo ? d : undefined; };
const editors = new Set<Editor>();

// ---------- Who wrote the line ----------

const ago = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
function since(time: number): string {
  const s = time - Date.now() / 1000;
  for (const [unit, n] of [['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3600], ['minute', 60]] as const) if (Math.abs(s) >= n) return ago.format(Math.round(s / n), unit);
  return ago.format(0, 'minute');
}

const known = new Map<string, Blame | null>();
let shown: Blame | null = null;
function signLines(editor: Editor) {
  const note = editor.createDecorationsCollection();
  let asked = 0;
  const draw = async () => {
    const n = ++asked;
    const model = editor.getModel();
    const doc = mine(model);
    const line = editor.getPosition()?.lineNumber;
    if (!prefs.gitBlame || !doc || !model || !line || editor !== activeEditor() || model.getLineCount() > 50_000) return note.clear();
    // After the last end of line there is no line for Git.
    if (line === model.getLineCount() && !model.getLineLength(line)) return note.clear();
    const key = `${doc.uri}\n${model.getVersionId()}\n${line}`;
    let b = known.get(key);
    if (b === undefined) {
      b = await api.gitDo<Blame>('blame', { path: doc.path, line, text: doc.dirty ? model.getValue() : undefined }).catch(() => null);
      if (known.size > 500) known.clear();
      known.set(key, b);
    }
    if (n !== asked || editor.getModel() !== model) return;
    shown = b;
    if (!b) return note.clear();
    const text = b.hash ? `${b.author}, ${since(b.time)} · ${b.subject.length > 80 ? `${b.subject.slice(0, 80)}…` : b.subject}` : 'Sin commit todavía';
    const end = model.getLineMaxColumn(line);
    note.set([{ range: new monaco.Range(line, end, line, end), options: { showIfCollapsed: true, after: { content: `\u00a0\u00a0\u00a0\u00a0${text.replaceAll(' ', '\u00a0')}`, inlineClassName: 'blame-note', cursorStops: monaco.editor.InjectedTextCursorStops.None } } }]);
  };
  const soon = debounce(180, () => { void draw(); });
  const move = () => { const at = note.getRange(0); if (at && at.startLineNumber !== editor.getPosition()?.lineNumber) note.clear(); soon(); };
  editor.onDidChangeCursorPosition(move);
  editor.onDidChangeModel(() => { note.clear(); soon(); });
  editor.onDidChangeModelContent(() => { note.clear(); soon(); });
  editor.onDidFocusEditorText(soon);
  editor.onDidBlurEditorText(() => { if (editor !== activeEditor()) note.clear(); });
  editor.onMouseDown((e) => {
    if (!e.event.leftButton || !e.target.element?.classList.contains('blame-note') || !shown?.hash) return;
    const [b, path] = [shown, mine(editor.getModel())?.path ?? ''];
    e.event.preventDefault();
    const { posx, posy } = e.event;
    setTimeout(() => menu(posx, posy, [
      { label: `${b.hash.slice(0, 8)} · ${b.author} · ${new Date(b.time * 1000).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}`, disabled: true }, null,
      { label: 'Ver el commit', run: () => showCommitOf(b.hash) }, { label: 'Historial del archivo', run: () => showLog(path) },
      { label: 'Ver quién cambió cada línea', run: annotate }, ...rollbackItem(path), { label: 'Copiar identificador', run: () => copy(b.hash) },
    ]));
  });
  redraws.add(soon);
}
const redraws = new Set<() => void>();

// ---------- What has changed ----------

const bases = new WeakMap<Model, string[] | null>();
const chunks = new WeakMap<Model, Chunk[]>();
const marks = new Map<Editor, monaco.editor.IEditorDecorationsCollection>();
const color = (kind: string) => getComputedStyle(document.documentElement).getPropertyValue(`--git-${kind === 'changed' ? 'modified' : kind}`).trim();

function compare(model: Model) {
  const base = bases.get(model);
  let found: Chunk[] = [];
  if (base && prefs.gitMarks && model.getLineCount() < 50_000) {
    const { changes } = linesDiffComputers.getDefault().computeDiff(base, model.getLinesContent(), { ignoreTrimWhitespace: false, maxComputationTimeMs: 300, computeMoves: false });
    found = (changes as { original: { startLineNumber: number; endLineNumberExclusive: number }; modified: { startLineNumber: number; endLineNumberExclusive: number } }[])
      .map((c) => ({ was: [c.original.startLineNumber, c.original.endLineNumberExclusive], now: [c.modified.startLineNumber, c.modified.endLineNumberExclusive] }));
  }
  chunks.set(model, found);
  for (const [editor, set] of marks) if (editor.getModel() === model) set.set(found.map((c) => decoration(c)));
}
function decoration({ was, now }: Chunk): monaco.editor.IModelDeltaDecoration {
  const kind = now[0] === now[1] ? 'deleted' : was[0] === was[1] ? 'added' : 'changed';
  // What is gone is marked at the end of the line before it.
  const line = kind === 'deleted' ? Math.max(1, now[0] - 1) : now[0];
  return { range: new monaco.Range(line, 1, kind === 'deleted' ? line : now[1] - 1, 1), options: {
    isWholeLine: true, linesDecorationsClassName: `git-mark ${kind}${kind === 'deleted' && now[0] === 1 ? ' first' : ''}`, overviewRuler: { color: color(kind), position: monaco.editor.OverviewRulerLane.Left },
  } };
}
async function load(model: Model | null) {
  const doc = mine(model);
  if (!model || !doc) { if (model && bases.has(model)) { bases.delete(model); compare(model); } return; }
  const text = await api.gitOriginal(doc.path).catch(() => '');
  if (model.isDisposed()) return;
  // Without anything there, the whole file is new: there is nothing to compare.
  bases.set(model, text ? text.split(/\r\n|\n/) : null);
  compare(model);
}
function markChanges(editor: Editor) {
  marks.set(editor, editor.createDecorationsCollection());
  const again = debounce(150, () => { const m = editor.getModel(); if (m && bases.has(m)) compare(m); });
  editor.onDidChangeModel(() => { closePeek(); marks.get(editor)?.clear(); const m = editor.getModel(); if (m && bases.has(m)) compare(m); else void load(m); });
  editor.onDidChangeModelContent(() => { closePeek(); again(); });
  editor.onMouseDown((e) => {
    if (e.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS || !e.target.element?.classList.contains('git-mark')) return;
    const line = e.target.position.lineNumber;
    const c = near(editor).find((k) => line >= Math.max(1, k.now[0] - (k.now[0] === k.now[1] ? 1 : 0)) && line < Math.max(k.now[1], k.now[0] + (k.now[0] === 1 ? 1 : 0)));
    if (c) peek(editor, c);
  });
}
const near = (e: Editor) => { const m = e.getModel(); return (m && chunks.get(m)) || []; };

let peeked: { editor: Editor; widget: monaco.editor.IContentWidget; chunk: Chunk } | null = null;
function closePeek() { if (peeked) { peeked.editor.removeContentWidget(peeked.widget); peeked = null; } }
function peek(editor: Editor, chunk: Chunk) {
  const same = peeked?.chunk === chunk;
  closePeek();
  if (same) return;
  const model = editor.getModel()!;
  const before = bases.get(model)!.slice(chunk.was[0] - 1, chunk.was[1] - 1);
  const line = Math.max(1, chunk.now[1] - 1);
  const old = h('div', { class: 'git-was' });
  void monaco.editor.colorize(before.join('\n'), model.getLanguageId(), { tabSize: model.getOptions().tabSize }).then((html) => { old.innerHTML = html; });
  const font = editor.getOption(monaco.editor.EditorOption.fontInfo);
  Object.assign(old.style, { fontFamily: font.fontFamily, fontSize: `${font.fontSize}px`, lineHeight: `${font.lineHeight}px` });
  const el = h('div', { class: 'git-peek', onkeydown: (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); closePeek(); editor.focus(); } } },
    h('div', { class: 'buttons' }, iconButton('undo', 'Deshacer este cambio', () => undo(editor, chunk)), iconButton('up', 'Cambio anterior', () => jump(-1)), iconButton('down', 'Cambio siguiente', () => jump(1)),
      iconButton('copy', 'Copiar lo que había', () => copy(before.join('\n'))), iconButton('diff', 'Ver todos los cambios del archivo', () => attempt(() => { closePeek(); return openDiff(docOf(model)!.path); })),
      h('span', { class: 'muted' }, before.length ? '' : 'Líneas nuevas'), iconButton('close', 'Cerrar', closePeek)), before.length ? old : null);
  const widget: monaco.editor.IContentWidget = { allowEditorOverflow: true, getId: () => 'git-peek', getDomNode: () => el, getPosition: () => ({ position: { lineNumber: line, column: 1 }, preference: [monaco.editor.ContentWidgetPositionPreference.BELOW, monaco.editor.ContentWidgetPositionPreference.ABOVE] }) };
  editor.addContentWidget(widget);
  peeked = { editor, widget, chunk };
}
function undo(editor: Editor, { was, now }: Chunk) {
  const model = editor.getModel()!;
  const text = bases.get(model)!.slice(was[0] - 1, was[1] - 1);
  const last = model.getLineCount();
  closePeek();
  let range: monaco.Range;
  let put = text.join(model.getEOL());
  if (now[0] === now[1]) {
    // Something was deleted: it goes back before the line that took its place, or at the end.
    if (now[0] > last) { range = new monaco.Range(last, model.getLineMaxColumn(last), last, model.getLineMaxColumn(last)); put = model.getEOL() + put; } else { range = new monaco.Range(now[0], 1, now[0], 1); put += model.getEOL(); }
  } else if (text.length) range = new monaco.Range(now[0], 1, now[1] - 1, model.getLineMaxColumn(now[1] - 1));
  else if (now[1] <= last) range = new monaco.Range(now[0], 1, now[1], 1);
  else range = now[0] > 1 ? new monaco.Range(now[0] - 1, model.getLineMaxColumn(now[0] - 1), last, model.getLineMaxColumn(last)) : model.getFullModelRange();
  editor.pushUndoStop();
  editor.executeEdits('git', [{ range, text: put, forceMoveMarkers: true }]);
  editor.pushUndoStop();
  editor.focus();
}

/** To the next change of the file, or the one before. */
export function jump(way: 1 | -1) {
  const editor = activeEditor();
  const all = near(editor);
  if (!all.length) return toast('Este archivo no tiene cambios desde el último commit.');
  const at = peeked?.editor === editor ? peeked.chunk.now[0] : editor.getPosition()?.lineNumber ?? 1;
  const c = way > 0 ? all.find((k) => k.now[0] > at) ?? all[0] : all.findLast((k) => k.now[0] < at) ?? all.at(-1)!;
  const line = Math.min(Math.max(1, c.now[0]), editor.getModel()!.getLineCount());
  editor.setPosition({ lineNumber: line, column: 1 });
  editor.revealLineInCenterIfOutsideViewport(line);
  closePeek();
  peek(editor, c);
  editor.focus();
}
/** Leaves the chunk where the cursor is as it was. */
export function undoHere() {
  const editor = activeEditor();
  const line = editor.getPosition()?.lineNumber ?? 0;
  const c = near(editor).find((k) => line >= k.now[0] && line < Math.max(k.now[1], k.now[0] + 1));
  if (c) undo(editor, c); else toast('En esta línea no hay cambios.');
}

extendEditors((e) => { editors.add(e); signLines(e); markChanges(e); });
const everything = () => { for (const e of editors) { if (e.getModel()) void load(e.getModel()); } redraws.forEach((f) => f()); };
onDocSaved.push(() => redraws.forEach((f) => f()));
/** After each look at the repository: there may be another commit, or another branch. */
let last = '';
gitHooks.changed.push(() => {
  const now = `${git.repo} ${git.branch} ${git.head}`;
  if (now === last) return;
  last = now;
  known.clear();
  everything();
});
let was = `${prefs.gitBlame} ${prefs.gitMarks}`;
onPrefs.push(() => { const now = `${prefs.gitBlame} ${prefs.gitMarks}`; if (now !== was) { was = now; everything(); } });
