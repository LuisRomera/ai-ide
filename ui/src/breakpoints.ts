import * as monaco from 'monaco-editor';
import { project } from './api';
import { Doc, getDoc, onDocLoaded } from './docs';
import { dialog, h, menu } from './dom';
import { activeDoc, activeEditor, extendEditors, openUri } from './tabs';

export interface Breakpoint {
  uri: string; line: number; enabled: boolean;
  condition?: string; hits?: string; log?: string;
  /** The debugger could not place it. Only known while debugging. */
  rejected?: string;
}

let all: Breakpoint[] = [];
export const breakpoints = () => all;
/** Called with the files whose breakpoints changed. */
export const onBreakpoints: ((uris: string[]) => void)[] = [];
export let muted = false;
export function toggleMuted() { muted = !muted; changed([...new Set(all.map((b) => b.uri))]); }

const decorations = new Map<Doc, string[]>();
const storage = () => `ai-ide.breakpoints:${project.root}`;

export function restoreBreakpoints() {
  try { all = JSON.parse(localStorage.getItem(storage()) ?? '[]'); } catch { all = []; }
}

// A file in its own window shares them with the project.
window.addEventListener('storage', (e) => {
  if (e.key !== storage()) return;
  const before = all;
  restoreBreakpoints();
  for (const b of all) b.rejected = before.find((x) => x.uri === b.uri && x.line === b.line)?.rejected;
  const uris = [...new Set([...before, ...all].map((b) => b.uri))].filter((u) => JSON.stringify(before.filter((b) => b.uri === u)) !== JSON.stringify(all.filter((b) => b.uri === u)));
  uris.forEach(draw);
  onBreakpoints.forEach((f) => f(uris));
});

function changed(uris: string[]) {
  localStorage.setItem(storage(), JSON.stringify(all.map(({ rejected: _, ...b }) => b)));
  uris.forEach(draw);
  onBreakpoints.forEach((f) => f(uris));
}

export function draw(uri: string) {
  const doc = getDoc(uri);
  if (!doc) return;
  decorations.set(doc, doc.model.deltaDecorations(decorations.get(doc) ?? [], all.filter((b) => b.uri === uri).map((b) => ({
    range: new monaco.Range(b.line, 1, b.line, 1),
    options: {
      glyphMarginClassName: `bp${b.enabled && !muted ? '' : ' off'}${b.rejected ? ' rejected' : ''}${b.log ? ' log' : b.condition || b.hits ? ' conditional' : ''}`,
      glyphMarginHoverMessage: { value: b.rejected ?? ([b.condition && `Condición: \`${b.condition}\``, b.hits && `Veces: \`${b.hits}\``, b.log && `Mensaje: \`${b.log}\``].filter(Boolean).join('\n\n') || 'Punto de interrupción') },
      stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
    },
  }))));
}

onDocLoaded.push((doc) => {
  draw(doc.uri);
  doc.model.onDidChangeContent(() => {
    // Breakpoints follow their line while the text around them changes.
    const ids = decorations.get(doc) ?? [];
    if (!ids.length) return;
    const mine = all.filter((b) => b.uri === doc.uri);
    let moved = false;
    ids.forEach((id, i) => {
      const line = doc.model.getDecorationRange(id)?.startLineNumber;
      if (line && mine[i] && mine[i].line !== line) { mine[i].line = line; moved = true; }
    });
    if (moved) changed([doc.uri]);
  });
  doc.model.onWillDispose(() => decorations.delete(doc));
});

export function toggle(uri: string, line: number) {
  const at = all.findIndex((b) => b.uri === uri && b.line === line);
  if (at >= 0) all.splice(at, 1);
  else all.push({ uri, line, enabled: true });
  changed([uri]);
}
export function toggleHere() {
  const doc = activeDoc();
  const p = activeEditor().getPosition();
  if (doc && p) toggle(doc.uri, p.lineNumber);
}
export function setEnabled(b: Breakpoint, enabled: boolean) { b.enabled = enabled; changed([b.uri]); }
export function remove(b: Breakpoint) { all = all.filter((x) => x !== b); changed([b.uri]); }
export function removeAll() { const uris = [...new Set(all.map((b) => b.uri))]; all = []; changed(uris); }
/** What the debugger answered about the breakpoints of a file. */
export function setVerdicts(uri: string, sent: Breakpoint[], answers: { verified?: boolean; message?: string }[]) {
  sent.forEach((b, i) => { b.rejected = answers[i]?.verified === false ? answers[i].message || 'Aún no está activo: el código no se ha cargado' : undefined; });
  draw(uri);
}
/** The code of a breakpoint got loaded. Adapters may have moved it to the next line with code. */
export function setVerified(uri: string | null, line?: number): Breakpoint | undefined {
  const near = all.filter((b) => b.uri === uri && b.rejected && (!line || b.line <= line)).at(-1);
  if (!near) return undefined;
  near.rejected = undefined;
  draw(near.uri);
  return near;
}
export function clearVerdicts() { all.forEach((b) => { b.rejected = undefined; }); [...new Set(all.map((b) => b.uri))].forEach(draw); }

export async function edit(b: Breakpoint) {
  const field = (value: string | undefined, placeholder: string) => h('input', { value: value ?? '', placeholder, class: 'mono', spellcheck: 'false' });
  const condition = field(b.condition, 'p. ej. i > 10');
  const hits = field(b.hits, 'p. ej. 5');
  const log = field(b.log, 'p. ej. valor = {x}');
  await dialog({
    title: `Punto de interrupción, línea ${b.line}`, ok: 'Guardar',
    body: [
      h('label', {}, 'Parar solo si se cumple', condition), h('label', {}, 'Parar a partir de la vez número', hits),
      h('label', {}, 'No parar: escribir este mensaje en la consola', log),
    ],
    submit: () => {
      Object.assign(b, { condition: condition.value.trim() || undefined, hits: hits.value.trim() || undefined, log: log.value.trim() || undefined });
      if (!all.includes(b)) all.push(b);
      changed([b.uri]);
    },
  });
}

extendEditors((editor) => {
  const T = monaco.editor.MouseTargetType;
  editor.onMouseDown((e) => {
    if (e.target.type !== T.GUTTER_GLYPH_MARGIN && e.target.type !== T.GUTTER_LINE_NUMBERS) return;
    const uri = editor.getModel()?.uri.toString();
    const line = e.target.position?.lineNumber;
    if (!uri || !line || !getDoc(uri)) return;
    if (e.event.leftButton) return toggle(uri, line);
    e.event.preventDefault();
    const b = all.find((x) => x.uri === uri && x.line === line);
    menu(e.event.browserEvent.clientX, e.event.browserEvent.clientY, b ? [
      { label: 'Condición o mensaje…', run: () => edit(b) },
      { label: b.enabled ? 'Desactivar' : 'Activar', run: () => setEnabled(b, !b.enabled) },
      { label: 'Quitar', run: () => remove(b) },
    ] : [
      { label: 'Punto de interrupción', run: () => toggle(uri, line) },
      { label: 'Punto de interrupción con condición…', run: () => edit({ uri, line, enabled: true }) },
    ]);
  });
});

export const goTo = (b: Breakpoint) => openUri(b.uri, new monaco.Range(b.line, 1, b.line, 1));
