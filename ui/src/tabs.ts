import * as monaco from 'monaco-editor';
import { api, basename, project } from './api';
import { closeDoc, Doc, getDoc, loadDoc, normal, onDocChange, reload, save, saveAll, uriOf, isReadOnly } from './docs';
import { TYPE } from './transfer';
import { attempt, confirm, copy, fileIcon, h, icon, iconButton, menu, MenuItem, toast } from './dom';
import { look } from './sonar';
import { isOpenApi, onKind } from './openapi';
import type { ApiPage } from './openapi/page';
import { attach } from './lsp';
import { editorOptions, onPrefs } from './prefs';
import type { Preview } from './preview';
import { fileWindow, solo } from './windows';

type Editor = monaco.editor.IStandaloneCodeEditor;
interface Diff { original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel; own: monaco.editor.ITextModel[] }
/** Something that is not text, in a tab of its own. */
/** `aside`: files open in the other half, so that the page stays on view. */
export interface Page { el: HTMLElement; close?: () => void; aside?: boolean }
interface Tab { id: string; title: string; doc?: Doc; diff?: Diff; page?: Page; sign?: string; el: HTMLElement; view?: monaco.editor.ICodeEditorViewState | null; mode?: Mode; /** Of the page made from it. */ line?: number }
/** How a Markdown file is shown. */
export type Mode = 'code' | 'both' | 'preview';
const MODES: [Mode, string][] = [['code', 'Código'], ['both', 'Código y vista previa'], ['preview', 'Vista previa']];
const isMarkdown = (t: Tab | null) => !!t?.doc && !t.diff && t.doc.model.getLanguageId() === 'markdown';
const isApi = (t: Tab | null) => !!t?.doc && !t.diff && isOpenApi(t.doc.model);
/** Those that can be seen as a page too. */
const hasPage = (t: Tab | null) => isMarkdown(t) || isApi(t);
const modeKey = (t: Tab) => (isApi(t) ? 'ai-ide.openapi' : 'ai-ide.markdown');
const usualMode = (t: Tab) => MODES.find(([m]) => m === localStorage.getItem(modeKey(t)))?.[0] ?? 'both';

export const onActive: (() => void)[] = [];
export const onCursor: (() => void)[] = [];
/** Lets other modules add behaviour to every editor, present and future. */
const extensions: ((e: Editor) => void)[] = [];
export function extendEditors(f: (e: Editor) => void) {
  extensions.push(f);
  panes.forEach((p) => f(p.editor));
}
export const tabMenu: ((doc: Doc) => (MenuItem | null)[])[] = [];

/** Most recent first, for "recent files". */
let recent: string[] = [];
let quiet = false; // while restoring, do not rewrite what is being restored

class Pane {
  tabs: Tab[] = [];
  current: Tab | null = null;
  readonly strip = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Archivos abiertos' });
  readonly banner = h('div', { class: 'banner', hidden: true });
  readonly empty = h('div', { class: 'empty' });
  readonly host = h('div', { class: 'editor-host', hidden: true });
  readonly diffHost = h('div', { class: 'editor-host', hidden: true });
  readonly pages = h('div', { class: 'editor-host', hidden: true });
  private modes = h('div', { class: 'modes', role: 'group', 'aria-label': 'Cómo ver el archivo', hidden: true }, ...MODES.map(([m, name]) => iconButton(`md-${m}`, name, () => this.setMode(m))));
  private stack = h('div', { class: 'editor-stack' }, this.empty, this.host, this.diffHost, this.pages);
  readonly el = h('div', { class: 'pane' }, h('div', { class: 'pane-head' }, this.strip, this.modes), this.banner, this.stack);
  private previews: { md?: Preview; api?: ApiPage } = {};
  /** The one of what is open. */
  private get preview(): Preview | ApiPage | undefined { return isApi(this.current) ? this.previews.api : this.previews.md; }
  readonly editor: Editor;
  diffEditor: monaco.editor.IStandaloneDiffEditor | null = null;

  constructor() {
    this.editor = monaco.editor.create(this.host, {
      model: null, automaticLayout: true, scrollBeyondLastLine: false, renderLineHighlight: 'all', bracketPairColorization: { enabled: false },
      'semanticHighlighting.enabled': true, fixedOverflowWidgets: true, padding: { top: 6 }, glyphMargin: true, folding: true,
      // At a definition, Ctrl+click shows where it is used instead.
      gotoLocation: { alternativeDefinitionCommand: 'editor.action.goToReferences', multipleDefinitions: 'peek', multipleReferences: 'peek' },
      ...editorOptions(),
    });
    this.editor.onDidChangeCursorPosition(() => onCursor.forEach((f) => f()));
    // Side by side needs some width; otherwise one goes above the other.
    new ResizeObserver(([e]) => this.stack.classList.toggle('narrow', e.contentRect.width < 620)).observe(this.stack);
    this.el.addEventListener('focusin', () => focusPane(this));
    this.el.addEventListener('pointerdown', () => focusPane(this), true);
    // Files of the tree are opened where they are left.
    this.el.addEventListener('dragover', (e) => { if (e.dataTransfer!.types.includes(TYPE)) { e.preventDefault(); e.stopPropagation(); e.dataTransfer!.dropEffect = 'copy'; } }, true);
    this.el.addEventListener('drop', (e) => {
      const data = e.dataTransfer!.getData(TYPE);
      if (!data) return;
      e.preventDefault();
      e.stopPropagation();
      focusPane(this);
      attempt(async () => { for (const p of (JSON.parse(data) as { paths: string[] }).paths) await openFile(p); });
    }, true);
    extensions.forEach((f) => f(this.editor));
  }

  add(id: string, title: string, doc?: Doc, diff?: Diff, page?: Page, sign?: string): Tab {
    const tab: Tab = { id, title, doc, diff, page, sign, el: h('div', {
      class: `tab${doc?.dirty ? ' dirty' : ''}`, role: 'tab', tabindex: '0', title: doc?.path ?? title,
      onclick: () => this.activate(tab),
      onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') this.activate(tab); },
      onauxclick: (e: MouseEvent) => { if (e.button === 1) this.close(tab); },
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        this.activate(tab);
        menu(e.clientX, e.clientY, [
          { label: 'Cerrar', run: () => this.close(tab) },
          { label: 'Cerrar las demás', run: () => this.closeMany((t) => t !== tab) },
          { label: 'Cerrar las de la derecha', run: () => this.closeMany((t) => this.tabs.indexOf(t) > this.tabs.indexOf(tab)) },
          { label: 'Cerrar todas', run: () => this.closeMany(() => true) },
          ...(page ? [] : [null, { label: 'Dividir a la derecha', run: () => split('row') }, { label: 'Dividir abajo', run: () => split('column') }]),
          ...(doc && !solo ? [null, { label: 'Abrir en una ventana nueva', run: () => { fileWindow(doc.uri, this.editor.getPosition()?.lineNumber ?? 1); void saveAll().catch(() => {}); } }] : []),
          ...(doc ? [null, { label: 'Copiar ruta', run: () => copy(doc.path) }, ...tabMenu.flatMap((f) => f(doc))] : []),
        ]);
      },
    }, sign ? icon(sign) : fileIcon(title), h('span', { class: 'name' }, title),
      iconButton('close', `Cerrar ${title}`, (e) => { e.stopPropagation(); this.close(tab); })) };
    this.tabs.push(tab);
    if (page) this.pages.append(page.el);
    this.strip.append(tab.el);
    return tab;
  }

  activate(tab: Tab) {
    if (this.current && !this.current.diff && !this.current.page) this.current.view = this.editor.saveViewState();
    if (this.current?.mode === 'preview') this.current.line = this.preview?.line();
    this.current = tab;
    for (const t of this.tabs) {
      t.el.classList.toggle('active', t === tab);
      t.el.setAttribute('aria-selected', String(t === tab));
    }
    tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.empty.hidden = true;
    this.host.hidden = !!tab.diff || !!tab.page;
    this.diffHost.hidden = !tab.diff;
    this.pages.hidden = !tab.page;
    for (const t of this.tabs) if (t.page) t.page.el.hidden = t !== tab;
    if (tab.page) this.editor.setModel(null);
    if (tab.diff) {
      this.diffEditor ??= monaco.editor.createDiffEditor(this.diffHost, {
        automaticLayout: true, originalEditable: false, scrollBeyondLastLine: false, ...editorOptions(), codeLens: false,
      });
      this.diffEditor.setModel(tab.diff);
      this.diffEditor.updateOptions({ readOnly: !tab.doc || isReadOnly(tab.doc) });
    } else if (tab.doc) {
      this.editor.setModel(tab.doc.model);
      this.editor.updateOptions({ readOnly: isReadOnly(tab.doc) });
      if (tab.view) this.editor.restoreViewState(tab.view);
      const path = tab.doc.path;
      if (!tab.doc.external) recent = [path, ...recent.filter((p) => p !== path)];
      void attach(tab.doc);
      void look(tab.doc);
    }
    this.showMode(tab.line);
    focusPane(this, true);
    if (!tab.diff && !tab.page) this.focus();
    this.showBanner();
    remember();
  }

  focus() { if (this.current?.mode === 'preview') this.preview?.el.focus(); else this.editor.focus(); }

  setMode(mode: Mode) {
    const tab = this.current;
    if (!tab || !hasPage(tab)) return;
    const line = tab.mode === 'preview' ? this.preview?.line() : undefined;
    tab.mode = mode;
    localStorage.setItem(modeKey(tab), mode); // for the next ones
    this.showMode(line);
    if (mode !== 'preview' && line !== undefined) void import('./preview').then((m) => m.toLine(this.editor, line));
    this.focus();
    onActive.forEach((f) => f());
  }

  /** `line`: what to have at the top of the page; without it, the same as the text. */
  private showMode(line?: number) {
    const tab = this.current;
    const mode = hasPage(tab) ? (tab!.mode ??= usualMode(tab!)) : 'code';
    this.modes.hidden = !hasPage(tab);
    [...this.modes.children].forEach((b, i) => b.setAttribute('aria-pressed', String(MODES[i][0] === mode)));
    const api = isApi(tab);
    if (mode === 'code' || api) this.previews.md?.show(null);
    if (mode === 'code' || !api) this.previews.api?.show(null);
    if (mode !== 'code') {
      void Promise.all([import('./preview'), api ? import('./openapi/page') : null]).then(([m, a]) => {
        if (this.current !== tab || tab!.mode !== mode) return;
        let preview = this.preview;
        if (!preview) {
          preview = a ? (this.previews.api = new a.ApiPage(this.editor)) : (this.previews.md = new m.Preview(this.editor));
          this.stack.append(preview.el);
        }
        for (const p of [this.previews.md, this.previews.api]) if (p) p.el.hidden = p !== preview;
        const at = line ?? (mode === 'preview' ? m.topLine(this.editor) : undefined);
        this.stack.dataset.mode = mode;
        this.host.hidden = mode === 'preview';
        this.editor.layout();
        preview.show(tab!.doc!, mode === 'both', at);
        if (mode === 'preview' && focused === this && (document.activeElement === document.body || this.host.contains(document.activeElement))) preview.el.focus();
      }).catch((e: Error) => toast(e.message, 'error'));
      return;
    }
    this.stack.dataset.mode = mode;
    if (tab?.doc && !tab.diff) this.host.hidden = false;
  }

  /** Something written in it makes it another kind of document. */
  kind(uri: string) { if (this.current?.doc?.uri === uri) { this.showMode(); onActive.forEach((f) => f()); } }

  /** Takes a page without its text to a line. */
  goTo(line: number) {
    if (this.current?.mode !== 'preview') return;
    this.current.line = line;
    this.showMode(line);
  }

  drop(tab: Tab) {
    const at = this.tabs.indexOf(tab);
    if (at < 0) return;
    this.tabs.splice(at, 1);
    tab.el.remove();
    if (tab.page?.el.parentElement === this.pages) { tab.page.el.remove(); tab.page.close?.(); }
    if (tab === this.current) {
      this.current = null;
      const next = this.tabs[at] ?? this.tabs[at - 1];
      if (next) this.activate(next);
      else {
        this.editor.setModel(null);
        this.host.hidden = this.diffHost.hidden = this.pages.hidden = true;
        this.empty.hidden = false;
        this.showMode();
        this.showBanner();
        onActive.forEach((f) => f());
      }
    }
    if (tab.diff) {
      if (this.diffEditor?.getModel()?.original === tab.diff.original) this.diffEditor.setModel(null);
      tab.diff.own.forEach((m) => m.dispose());
    }
    if (tab.doc && !allTabs().some((t) => t.doc === tab.doc)) closeDoc(tab.doc);
    if (!this.tabs.length && panes.length > 1) {
      panes.splice(panes.indexOf(this), 1);
      this.el.remove();
      this.editor.dispose();
      this.diffEditor?.dispose();
      focusPane(panes[0], true);
    }
    remember();
  }

  close(tab: Tab) {
    attempt(async () => {
      const d = tab.doc;
      if (d?.dirty && allTabs().filter((t) => t.doc === d).length === 1) {
        if (!d.conflict) await save(d);
        if (d.dirty && !(await confirm('Hay cambios sin guardar', `Si cierras ${d.name} se perderán.`, 'Descartar cambios'))) return;
      }
      this.drop(tab);
    });
  }
  closeMany(which: (t: Tab) => boolean) { this.tabs.filter(which).forEach((t) => this.close(t)); }

  showBanner() {
    const d = this.current?.doc;
    this.banner.hidden = !d || (!d.conflict && !d.external && !d.banner);
    if (!d || this.banner.hidden) return;
    if (d.banner && (d.external || !d.conflict)) return this.banner.replaceChildren(...d.banner());
    if (d.external) return this.banner.replaceChildren('Código de una librería, solo lectura');
    const gone = d.conflict === 'deleted';
    this.banner.replaceChildren(
      gone ? 'Este archivo se ha borrado del disco.' : 'Otro programa ha cambiado este archivo y tienes cambios sin guardar.',
      h('button', { onclick: () => attempt(() => save(d, true)) }, gone ? 'Volver a crearlo' : 'Conservar los míos'),
      h('button', { onclick: () => attempt(() => (gone ? this.current && this.drop(this.current) : reload(d))) }, gone ? 'Cerrar' : 'Cargar los del disco'));
  }
}

const panes: Pane[] = [];
let focused: Pane;
export const redrawBanners = () => panes.forEach((p) => p.showBanner());
onKind.push((uri) => panes.forEach((p) => p.kind(uri)));
export const editorArea = h('main', { class: 'editor-area' });

function focusPane(p: Pane, force = false) {
  if (focused === p && !force) return;
  focused = p;
  panes.forEach((x) => x.el.classList.toggle('focused', x === p && panes.length > 1));
  onActive.forEach((f) => f());
}
const other = () => panes.find((p) => p !== focused) ?? addPane();
function addPane() {
  const p = new Pane();
  panes.push(p);
  editorArea.append(p.el);
  return p;
}
focused = addPane();

const allTabs = () => panes.flatMap((p) => p.tabs);
/** Only for Markdown files; null for the rest. */
export const activeMode = () => (hasPage(focused.current) ? focused.current!.mode ?? null : null);
export const setMode = (m: Mode) => focused.setMode(m);
export const activeEditor = () => (focused.current?.diff && focused.diffEditor ? focused.diffEditor.getModifiedEditor() as Editor : focused.editor);
export const codeEditors = () => panes.map((p) => p.editor);

onPrefs.push(() => {
  for (const p of panes) {
    p.editor.updateOptions(editorOptions());
    p.diffEditor?.updateOptions({ ...editorOptions(), codeLens: false });
  }
});
document.fonts.load("13px 'JetBrains Mono Variable'").then(() => monaco.editor.remeasureFonts());

export function setEmpty(...content: Node[]) { panes[0].empty.replaceChildren(...content); }
export const activeDoc = () => focused.current?.doc ?? null;
export const activePath = () => (focused.current?.doc && !focused.current.doc.external ? focused.current.doc.path : null);
export const recentPaths = () => recent;
const pathsIn = (p: Pane) => p.tabs.filter((t) => !t.diff && t.doc && !t.doc.external).map((t) => t.doc!.path);
export const openPaths = () => panes.flatMap(pathsIn);

const storage = () => `ai-ide.tabs:${project.root}`;
function remember() {
  if (quiet) return;
  localStorage.setItem(storage(), JSON.stringify({
    panes: panes.map((p) => ({ open: pathsIn(p), active: p.current?.doc?.path })),
    column: editorArea.classList.contains('column'), recent: recent.slice(0, 50),
  }));
}

/** A window for one file leaves alone those of the project. */
export const forgetTabs = () => { quiet = true; };
export async function restoreTabs() {
  let saved: { panes?: { open: string[]; active?: string }[]; column?: boolean; open?: string[]; active?: string; recent?: string[] } | null;
  try { saved = JSON.parse(localStorage.getItem(storage()) ?? 'null'); } catch { return; }
  if (!saved) return;
  quiet = true;
  editorArea.classList.toggle('column', !!saved.column);
  for (const [i, s] of (saved.panes ?? [{ open: saved.open ?? [], active: saved.active }]).entries()) {
    // Files deleted since then are skipped quietly.
    const docs = (await Promise.all(s.open.map((p) => loadDoc(uriOf(p)).catch(() => null)))).filter((d) => d !== null);
    if (!docs.length) continue;
    const pane = i ? addPane() : panes[0];
    docs.forEach((d) => pane.add(d.uri, d.name, d));
    pane.activate(pane.tabs.find((t) => t.doc!.path === s.active) ?? pane.tabs[0]);
  }
  recent = saved.recent ?? recent;
  quiet = false;
}

// ---------- Opening, with back and forward ----------

interface Place { uri: string; line: number; column: number }
const past: Place[] = [];
const future: Place[] = [];

function here(): Place | null {
  const doc = activeDoc();
  const p = focused.editor.getPosition();
  return doc && p && !focused.current!.diff ? { uri: doc.uri, line: p.lineNumber, column: p.column } : null;
}
function note() {
  const p = here();
  const last = past.at(-1);
  if (!p || (last?.uri === p.uri && last.line === p.line)) return;
  past.push(p);
  if (past.length > 100) past.shift();
  future.length = 0;
}
async function travel(from: Place[], to: Place[]) {
  const now = here();
  let p = from.pop();
  if (p && now && p.uri === now.uri && p.line === now.line) p = from.pop();
  if (!p) return;
  if (now) to.push(now);
  await show(p.uri, new monaco.Range(p.line, p.column, p.line, p.column));
}
export const back = () => travel(past, future);
export const forward = () => travel(future, past);
export const canGoBack = () => past.length > 0;
export const canGoForward = () => future.length > 0;

export async function openFile(path: string, at?: monaco.IRange) { return openUri(uriOf(path), at); }
export async function openUri(uri: string, at?: monaco.IRange) {
  note();
  await show(uri, at);
}

/** Opens a file in the other half, dividing the editor if it is whole. */
export async function openBeside(uri: string, direction: 'row' | 'column') {
  if (!focused.current) return openUri(uri);
  await loadDoc(uri); // a file that cannot be opened must not leave an empty half
  note();
  editorArea.classList.toggle('column', direction === 'column');
  focusPane(other(), true);
  await show(uri);
}

async function show(uri: string, at?: monaco.IRange) {
  const doc = await loadDoc(uri);
  if (focused.current?.page?.aside) focusPane(other());
  const pane = focused;
  const tab = pane.tabs.find((t) => t.id === doc.uri) ?? pane.add(doc.uri, doc.name, doc);
  if (tab !== pane.current) pane.activate(tab);
  if (at) {
    pane.editor.setSelection(at);
    pane.editor.revealRangeInCenterIfOutsideViewport(at);
    pane.goTo(at.startLineNumber);
  }
  pane.focus();
}

/** Shows a page, making it unless it is open already. */
export function openPage<T extends Page>(id: string, title: string, sign: string, make: () => T): T {
  for (const p of panes) {
    const t = p.tabs.find((x) => x.id === id);
    if (t) { p.activate(t); return t.page as T; }
  }
  const page = make();
  focused.activate(focused.add(id, title, undefined, undefined, page, sign));
  return page;
}
/** Like `openPage`, but next to the file being edited. */
export function openPageBeside<T extends Page>(id: string, title: string, sign: string, make: () => T): T {
  if (focused.current && !focused.current.page?.aside) {
    if (!isSplit()) editorArea.classList.remove('column');
    focusPane(other(), true);
  }
  return openPage(id, title, sign, make);
}
const pageTab = (page: Page) => { for (const p of panes) { const t = p.tabs.find((x) => x.page === page); if (t) return { p, t }; } return null; };
export function renamePage(page: Page, title: string) {
  const at = pageTab(page);
  if (!at) return;
  at.t.title = at.t.el.title = title;
  at.t.el.querySelector('.name')!.textContent = title;
}
export function closePage(page: Page) { const at = pageTab(page); at?.p.drop(at.t); }
export function showPage(page: Page) { const at = pageTab(page); at?.p.activate(at.t); }
/** Closes the pages whose identifier starts like this. */
export function dropPages(prefix: string) { for (const p of [...panes]) p.tabs.filter((t) => t.page && t.id.startsWith(prefix)).forEach((t) => p.drop(t)); }

function showDiff(id: string, title: string, make: () => { doc?: Doc; diff: Diff }) {
  const old = focused.tabs.find((t) => t.id === id);
  if (old) focused.drop(old);
  const { doc, diff } = make();
  focused.activate(focused.add(id, title, doc, diff));
}

/** Compares an earlier text with the file as it is now, which can be edited. */
export async function compareWithFile(path: string, label: string, before: string) {
  const doc = await loadDoc(uriOf(path));
  showDiff(`diff:${label}:${path}`, `${doc.name} (${label})`, () => {
    const original = monaco.editor.createModel(before, doc.model.getLanguageId());
    return { doc, diff: { original, modified: doc.model, own: [original] } };
  });
}
export const openDiff = async (path: string) => compareWithFile(path, 'cambios', await api.gitOriginal(path));

export function compareTexts(path: string, label: string, before: string, after: string) {
  showDiff(`diff:${label}:${path}`, `${basename(path)} (${label})`, () => {
    // The scheme keeps language servers away from these texts.
    const make = (text: string, side: string) => {
      const uri = monaco.Uri.from({ scheme: 'compare', path: `/${side}/${path}`, query: `${label}-${Date.now()}` });
      return monaco.editor.createModel(text, undefined, uri);
    };
    const [original, modified] = [make(before, 'a'), make(after, 'b')];
    return { diff: { original, modified, own: [original, modified] } };
  });
}

export function split(direction: 'row' | 'column') {
  const tab = focused.current;
  if (!tab?.doc) return;
  editorArea.classList.toggle('column', direction === 'column');
  const view = focused.editor.saveViewState();
  const pane = panes.find((p) => p !== focused) ?? addPane();
  const same = pane.tabs.find((t) => t.id === tab.doc!.uri) ?? pane.add(tab.doc.uri, tab.doc.name, tab.doc);
  same.view = view;
  pane.activate(same);
}
export const isSplit = () => panes.length > 1;
export function unsplit() {
  const [first, ...rest] = panes;
  const active = activeDoc();
  for (const p of rest) {
    for (const t of [...p.tabs]) {
      // Moving its element first keeps the page alive when its tab is dropped.
      if (t.page) first.add(t.id, t.title, undefined, undefined, t.page, t.sign);
      if (t.doc && !t.diff && !first.tabs.some((x) => x.id === t.id)) first.add(t.id, t.title, t.doc);
      p.drop(t);
    }
  }
  const t = first.tabs.find((x) => x.doc === active);
  if (t) first.activate(t);
}
export const otherPane = () => {
  const p = panes.find((x) => x !== focused);
  if (p?.current) p.activate(p.current);
};

export const closeActive = () => { if (focused.current) focused.close(focused.current); };
export const closeOthers = () => focused.closeMany((t) => t !== focused.current);
export const closeAll = () => panes.forEach((p) => p.closeMany(() => true));

/** After a rename or delete in the tree: drops tabs of files that are gone, reopens moved ones. */
export async function pathsMoved(from: string, to: string | null) {
  const inside = (p: string) => p === from || p.startsWith(`${from}/`);
  const wasActive = activeDoc()?.path;
  const targets: string[] = [];
  for (const p of [...panes]) {
    for (const t of p.tabs.filter((x) => x.doc && !x.doc.external && inside(x.doc.path))) {
      if (!t.diff) targets.push(t.doc!.path);
      p.drop(t);
    }
  }
  if (to === null) return;
  for (const p of [...new Set(targets)].sort((a, b) => Number(a === wasActive) - Number(b === wasActive))) await openFile(to + p.slice(from.length));
}

export function cycle(step: number) {
  const { tabs, current } = focused;
  if (current && tabs.length > 1) focused.activate(tabs[(tabs.indexOf(current) + step + tabs.length) % tabs.length]);
}

onDocChange.push((d) => {
  for (const t of allTabs()) if (t.doc === d) t.el.classList.toggle('dirty', d.dirty);
  for (const p of panes) if (p.current?.doc === d) p.showBanner();
});

monaco.editor.registerEditorOpener({
  openCodeEditor(source, resource, at) {
    const pane = panes.find((p) => p.editor === source);
    if (pane) focusPane(pane);
    const range = at && ('startLineNumber' in at ? at : { startLineNumber: at.lineNumber, startColumn: at.column, endLineNumber: at.lineNumber, endColumn: at.column });
    openUri(resource.toString(), range).catch((e: Error) => toast(e.message, 'error'));
    return true;
  },
});

/** Closes a text that no longer exists, without asking. */
export function dropUri(uri: string) { for (const p of [...panes]) p.tabs.filter((t) => t.id === normal(uri)).forEach((t) => p.drop(t)); }
export const isOpen = (uri: string) => !!getDoc(normal(uri));
