import * as monaco from 'monaco-editor';
import { basename, dirname } from './api';
import { getDoc, loadDoc, normal, pathOf, rawUri } from './docs';
import { attempt, closeMenu, fileIcon, h, icon, menu, toast } from './dom';
import { Client, clientFor, hooks, list, Range, states, toRange } from './lsp';
import { activeDoc, activeEditor, extendEditors, openUri } from './tabs';
// @ts-expect-error it has no types
import { SymbolNavigationAction } from 'monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const title = h('h3', {}, 'Usos');
const body = h('div', { class: 'usages-body' });
export const usagesPanel = h('div', { class: 'usages' }, title, body);
export const usagesHooks = { show: () => {} };

async function client(): Promise<Client> {
  const doc = activeDoc();
  const c = doc && (await clientFor(doc.model.getLanguageId()));
  if (!c) throw new Error('El soporte de este lenguaje no está en marcha. Mira la barra de estado');
  return c;
}
const wordAt = (uri: string, p: monaco.IPosition) => getDoc(uri)?.model.getWordAtPosition(p)?.word ?? '';

/** Lists every use; a single one opens directly. */
async function show(uri: string, position: monaco.IPosition, alwaysPanel = false) {
  const doc = getDoc(uri);
  const c = doc && (await clientFor(doc.model.getLanguageId()));
  if (!c) throw new Error('El soporte de este lenguaje no está en marcha. Mira la barra de estado');
  const name = wordAt(uri, position);
  const found = list(await c.usages(uri, position));
  if (!found.length) return toast(`No se han encontrado usos de ${name}.`);
  if (found.length === 1 && !alwaysPanel) return openUri(found[0].uri, toRange(found[0].range));
  usagesHooks.show();
  title.textContent = `${found.length} usos de ${name}`;
  await drawLocations(found);
}
hooks.usages = (uri, at) => show(uri, at);

const IMPORT = /^\s*(import|from|using|use|pub use|#include|export .* from|(const|let|var) .*\brequire\()\b/;
/** Ctrl+click on the name of something where it is declared: goes to where it is called or created, or lets choose. */
async function goToUses(editor: monaco.editor.ICodeEditor) {
  const uri = editor.getModel()?.uri.toString();
  const at = editor.getPosition();
  const c = uri && (await clientFor(editor.getModel()!.getLanguageId()));
  if (!uri || !at || !c) return;
  const name = wordAt(uri, at);
  const spot = editor.getScrolledVisiblePosition(at);
  const box = editor.getDomNode()!.getBoundingClientRect();
  const [x, y] = [box.left + (spot?.left ?? 0), box.top + (spot?.top ?? 0) + (spot?.height ?? 0) + 2];
  // The first time, the server may have to read the whole project.
  const slow = setTimeout(() => menu(x, y, [{ label: `Buscando usos de ${name}…`, disabled: true }]), 350);
  let found: { uri: string; range: Range }[];
  try { found = list(await c.usages(uri, at)); } finally { clearTimeout(slow); closeMenu(); }
  if (!found.length) return toast(`No se han encontrado usos de ${name}.`);
  const texts = new Map(await Promise.all([...new Set(found.map((f) => f.uri))].slice(0, 60).map(async (u) => [u, await loadDoc(u).catch(() => null)] as const)));
  const all = found.map((f) => ({ ...f, text: texts.get(f.uri)?.model.getLineContent(f.range.start.line + 1).trim() ?? '' }));
  // Who uses it matters more than who imports it.
  const lines = new Set<string>();
  const uses = all.filter((f) => !IMPORT.test(f.text) && !lines.has(`${f.uri}:${f.range.start.line}`) && lines.add(`${f.uri}:${f.range.start.line}`));
  const first = uses.length ? uses : all;
  if (first.length === 1) return openUri(first[0].uri, toRange(first[0].range));
  const shown = first.slice(0, 30);
  menu(x, y, [
    ...shown.map((f) => ({ label: f.text || basename(f.uri), key: `${basename(pathOf(f.uri) ?? monaco.Uri.parse(f.uri).path)}:${f.range.start.line + 1}`, run: () => openUri(f.uri, toRange(f.range)) })),
    null, { label: `Ver los ${found.length} usos en el panel`, run: () => show(uri, at, true) },
  ]);
}
// When the definition is where the cursor already is, Monaco does this other thing.
const instead = [...SymbolNavigationAction.all()].find((a: Json) => a.desc.id === 'editor.action.goToReferences');
const peek = instead.runEditorCommand;
instead.runEditorCommand = function (this: Json, accessor: Json, editor: Json, ...rest: Json[]) {
  // Asked for by name, it is the view inside the editor.
  if (!SymbolNavigationAction._activeAlternativeCommands.size) return peek.call(this, accessor, editor, ...rest);
  attempt(() => goToUses(editor));
  return Promise.resolve();
};

// A click that cannot lead anywhere says why.
const mac = /Mac/.test(navigator.platform);
extendEditors((editor) => editor.onMouseUp((e) => {
  const on = e.target.position && editor.getModel()?.getWordAtPosition(e.target.position);
  if (!on || e.target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT || !e.event.leftButton || e.event.altKey || !(mac ? e.event.metaKey : e.event.ctrlKey)) return;
  const s = states.get(editor.getModel()!.getLanguageId());
  if (s?.tool) toast('Para tener autocompletado y navegar por el código de este lenguaje falta una herramienta.', 'info', { label: 'Instalar', run: () => hooks.install(s.tool!) });
  else if (s?.hint) toast(`Para navegar por el código de este lenguaje: ${s.hint}`);
  else if (s?.text.includes(': ')) toast(`Todavía se está preparando: ${s.text}`);
}));

export async function showUsages() {
  const doc = activeDoc();
  const p = activeEditor().getPosition();
  if (doc && p) await show(doc.uri, p, true);
}

async function drawLocations(found: { uri: string; range: Range }[]) {
  const groups = Map.groupBy(found, (f) => normal(f.uri));
  // Loading the files gives the text of each line; a limit keeps huge results quick.
  const docs = new Map(await Promise.all([...groups.keys()].slice(0, 80).map(async (u) => [u, await loadDoc(u).catch(() => null)] as const)));
  body.replaceChildren(...[...groups].map(([uri, uses]) => {
    const path = pathOf(uri) ?? docs.get(uri)?.path ?? uri;
    return h('details', { open: true },
      h('summary', {}, fileIcon(path), h('span', { class: 'name' }, basename(path)), h('span', { class: 'dir' }, dirname(path)), h('span', { class: 'count' }, String(uses.length))),
      ...uses.map((u) => {
        const line = docs.get(uri)?.model.getLineContent(u.range.start.line + 1) ?? '';
        const lead = line.length - line.trimStart().length;
        const [a, b] = [u.range.start.character, u.range.end.line === u.range.start.line ? u.range.end.character : line.length];
        return h('button', { class: 'hit', onclick: () => attempt(() => openUri(uri, toRange(u.range))) },
          h('span', { class: 'line' }, String(u.range.start.line + 1)), h('span', { class: 'text' }, line.slice(lead, a), h('mark', {}, line.slice(a, b)), line.slice(b)));
      }));
  }));
}

type Direction = { prepare: string; next: string; capability: string; title: string; pick: (r: Json) => { item: Json; at?: Range } };
const DIRECTIONS: Record<string, Direction> = {
  callers: { prepare: 'textDocument/prepareCallHierarchy', next: 'callHierarchy/incomingCalls', capability: 'callHierarchyProvider', title: 'Quién llama a', pick: (r) => ({ item: r.from, at: r.fromRanges[0] }) },
  callees: { prepare: 'textDocument/prepareCallHierarchy', next: 'callHierarchy/outgoingCalls', capability: 'callHierarchyProvider', title: 'A quién llama', pick: (r) => ({ item: r.to }) },
  subtypes: { prepare: 'textDocument/prepareTypeHierarchy', next: 'typeHierarchy/subtypes', capability: 'typeHierarchyProvider', title: 'Clases que heredan de', pick: (item) => ({ item }) },
  supertypes: { prepare: 'textDocument/prepareTypeHierarchy', next: 'typeHierarchy/supertypes', capability: 'typeHierarchyProvider', title: 'Clases de las que hereda', pick: (item) => ({ item }) },
};

export async function hierarchy(kind: keyof typeof DIRECTIONS) {
  const d = DIRECTIONS[kind];
  const doc = activeDoc();
  const p = activeEditor().getPosition();
  if (!doc || !p) return;
  const c = await client();
  if (!c.can(d.capability)) throw new Error('El servidor de este lenguaje no ofrece esta jerarquía');
  const roots = list<Json>(await c.request(d.prepare, { textDocument: { uri: rawUri(doc.uri) }, position: { line: p.lineNumber - 1, character: p.column - 1 } }));
  if (!roots.length) return toast('Coloca el cursor sobre el nombre de una función o de una clase.');
  usagesHooks.show();
  title.textContent = `${d.title} ${roots[0].name}`;
  const node = (item: Json, at: Range | undefined, depth: number): HTMLElement => {
    const kids = h('div', { hidden: true });
    let loaded = false;
    const twist = h('button', { class: 'twist', 'aria-label': 'Desplegar', onclick: () => attempt(toggle) }, icon('chevron'));
    const toggle = async () => {
      if (!loaded) {
        const next = list<Json>(await c.request(d.next, { item })).map(d.pick);
        kids.replaceChildren(...(next.length ? next.map((n) => node(n.item, n.at, depth + 1)) : [h('div', { class: 'hint', style: `padding-left:${30 + depth * 16}px` }, 'Ninguno')]));
        loaded = true;
      }
      kids.hidden = !kids.hidden;
      twist.classList.toggle('open', !kids.hidden);
    };
    if (depth === 0) attempt(toggle);
    return h('div', {}, h('div', { class: 'row', style: `padding-left:${8 + depth * 16}px` }, twist,
      h('button', { class: 'link', onclick: () => attempt(() => openUri(item.uri, toRange(at ?? item.selectionRange))) },
        h('span', { class: 'name' }, item.name), h('span', { class: 'dir' }, item.detail || basename(monaco.Uri.parse(item.uri).path)))), kids);
  };
  body.replaceChildren(...roots.map((r) => node(r, undefined, 0)));
}

/** Classes, functions and variables of the whole project, for the search box. */
export async function symbols(query: string): Promise<{ name: string; place: string; open: () => unknown }[]> {
  const doc = activeDoc();
  const c = doc && (await clientFor(doc.model.getLanguageId()));
  if (!c?.can('workspaceSymbolProvider')) return [];
  return list<Json>(await c.request('workspace/symbol', { query })).slice(0, 40).map((s) => ({
    name: s.name, place: [s.containerName, basename(monaco.Uri.parse(s.location.uri).path)].filter(Boolean).join(' · '),
    open: () => openUri(s.location.uri, s.location.range && toRange(s.location.range)),
  }));
}
