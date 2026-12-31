import * as monaco from 'monaco-editor';
import { basename, dirname } from './api';
import { getDoc, loadDoc, normal, pathOf, rawUri } from './docs';
import { attempt, fileIcon, h, icon, toast } from './dom';
import { Client, clientFor, hooks, list, Range, toRange } from './lsp';
import { activeDoc, activeEditor, openUri } from './tabs';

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
