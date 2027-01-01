// What can be done where the cursor or the mouse is: above all, importing what is missing.
import * as monaco from 'monaco-editor';
import { api, type Offer, type PythonImport } from './api';
import { getDoc, isReadOnly } from './docs';
import { attempt, menu, MenuItem } from './dom';
import { clientFor, isImport } from './lsp';
import { functionAt, options } from './pyimports';
import { sonarActions } from './sonar';

type Model = monaco.editor.ITextModel;
type Marker = monaco.editor.IMarkerData;
interface Fix { label: string; run: () => unknown }
interface Found { imports: Fix[]; /** Only for the function; Python. */ local: Fix[]; others: Fix[] }

const markersIn = (m: Model) => monaco.editor.getModelMarkers({ resource: m.uri });
/** What is wrong at a place, or else the closest in its line. */
function wrongAt(m: Model, r: monaco.IRange): Marker[] {
  const all = markersIn(m);
  const here = all.filter((k) => monaco.Range.areIntersectingOrTouching(k, r));
  if (here.length || !monaco.Range.isEmpty(r)) return here;
  const far = (k: Marker) => Math.min(Math.abs(k.startColumn - r.startColumn), Math.abs(k.endColumn - r.startColumn));
  return all.filter((k) => k.startLineNumber === r.startLineNumber && k.endLineNumber === r.startLineNumber && k.severity >= 4).sort((a, b) => far(a) - far(b)).slice(0, 1);
}

const isUndefined = (k: Marker) => /reportUndefinedVariable/.test(typeof k.code === 'string' ? k.code : k.code?.value ?? '');
const recent = new Map<string, { time: number; found: Promise<PythonImport[]> }>();
/** The mouse asks for the same more than once. */
function candidates(path: string, name: string) {
  const key = `${path}\n${name}`;
  const old = recent.get(key);
  if (old && Date.now() - old.time < 15_000) return old.found;
  const found = api.pythonImports(path, name);
  found.catch(() => recent.delete(key));
  if (recent.size > 200) recent.clear();
  recent.set(key, { time: Date.now(), found });
  return found;
}

export const forgetImports = () => { recent.clear(); offers.clear(); };

// ---------- Any other language ----------

/** Those whose imports the IDE can write, by the end of the name of the file. */
const KNOWN = /\.(java|kts?|scala|sc|groovy|cs|fsx?|php|go|c|h|cc|cpp|cxx|hh|hpp|hxx|mm?|[jt]sx?|m[jt]s|vue|svelte|rb|dart|exs?|hs|lua|zig|rs|swift|p[lm]|proto)$/i;
const offers = new Map<string, { version: number; time: number; found: Promise<Offer[]> }>();
function offered(m: Model, path: string, name: string) {
  const key = `${path}\n${name}`;
  const old = offers.get(key);
  if (old && old.version === m.getVersionId() && Date.now() - old.time < 15_000) return old.found;
  const found = api.imports(path, name, m.getValue(monaco.editor.EndOfLinePreference.LF));
  found.catch(() => offers.delete(key));
  if (offers.size > 100) offers.clear();
  offers.set(key, { version: m.getVersionId(), time: Date.now(), found });
  return found;
}

/** The name to import at a place: of `a.b.c`, `a`. */
function nameAt(m: Model, at: monaco.IPosition): string | null {
  const word = m.getWordAtPosition(at);
  if (!word) return null;
  const line = m.getLineContent(at.lineNumber);
  // C++: without any include, what is unknown is `std` itself.
  const inside = word.word === 'std' && /^::(\w+)/.exec(line.slice(word.endColumn - 1))?.[1];
  if (inside) return inside;
  const before = line.slice(0, word.startColumn - 1);
  const chain = /([\p{L}_][\p{L}\p{N}_]*)(?:(?:\.|::|->)[\p{L}_][\p{L}\p{N}_]*)*(?:\.|::|->)$/u.exec(before);
  if (/(\.|::|->)\s*$/.test(before)) return chain && !/^(std|self|this|super|crate)$/.test(chain[1]) ? chain[1] : /\bstd::$/.test(before) ? word.word : null;
  // Not within a text or a note.
  const tokens = monaco.editor.tokenize(line, m.getLanguageId())[0] ?? [];
  const kind = tokens.filter((t) => t.offset < word.startColumn).at(-1)?.type ?? '';
  return /^(string|comment|keyword)/.test(kind) ? null : word.word;
}

async function anywhere(m: Model, wrong: Marker[], at: monaco.IPosition, served: boolean): Promise<Fix[]> {
  const doc = getDoc(m.uri.toString());
  if (!doc || doc.external || !KNOWN.test(doc.path)) return [];
  // With a server, what it does not complain about is fine.
  const mark = wrong.find((k) => k.severity === 8);
  if (served && !mark) return [];
  const name = nameAt(m, mark && !monaco.Range.containsPosition(mark, at) ? { lineNumber: mark.startLineNumber, column: mark.startColumn } : at);
  if (!name) return [];
  const found = await offered(m, doc.path, name).catch(() => []);
  return found.map((o) => ({
    label: o.label.replace(/;$/, ''),
    run: async () => {
      const now = (await offered(m, doc.path, name)).find((x) => x.label === o.label);
      if (now) change(m, [{ range: new monaco.Range(now.line, now.column, now.line, now.column), text: now.text }]);
    },
  }));
}

function change(m: Model, edits: monaco.languages.TextEdit[]) {
  m.pushStackElement();
  m.pushEditOperations([], edits.map((e) => ({ range: monaco.Range.lift(e.range), text: e.text, forceMoveMarkers: true })), () => null);
  m.pushStackElement();
}

async function python(m: Model, wrong: Marker[]): Promise<Pick<Found, 'imports' | 'local'>> {
  const doc = getDoc(m.uri.toString());
  const mark = wrong.find(isUndefined);
  if (!doc || !mark || doc.external) return { imports: [], local: [] };
  const name = m.getValueInRange(mark);
  const found = await candidates(doc.path, name);
  const line = mark.startLineNumber;
  // Worked out again when chosen: the text may have changed.
  const uses = () => markersIn(m).filter((k) => isUndefined(k) && m.getValueInRange(k) === name);
  const all = (local: boolean) => {
    const list = found.map((c) => options(m, c, uses(), line, local).map((o, i): Fix => ({ label: o.label, run: () => { const now = options(m, c, uses(), line, local)[i]; if (now) change(m, now.edits); } })));
    // First the usual way of each module.
    return [...list.flatMap((l) => l.slice(0, 1)), ...list.flatMap((l) => l.slice(1))];
  };
  return { imports: all(false), local: functionAt(m.getLinesContent(), line) ? all(true) : [] };
}

async function find(m: Model, r: monaco.IRange, only?: string): Promise<Found> {
  const doc = getDoc(m.uri.toString());
  if (!doc || isReadOnly(doc)) return { imports: [], local: [], others: [] };
  const wrong = wrongAt(m, r);
  const client = await clientFor(m.getLanguageId());
  const range = wrong[0] && monaco.Range.isEmpty(r) ? wrong[0] : r;
  const [py, sonar, actions] = await Promise.all([
    m.getLanguageId() === 'python' ? python(m, wrong) : { imports: [], local: [] },
    only ? [] : sonarActions(m, range),
    client?.actions(m, range, wrong, only) ?? [],
  ]);
  const fix = (a: monaco.languages.CodeAction): Fix => ({ label: a.title, run: () => client!.act(a) });
  const order = (a: monaco.languages.CodeAction) => (a.isPreferred ? 0 : a.kind?.startsWith('quickfix') ? 1 : 2);
  // Of two classes with the same name, nearly always the one of everyday use.
  const rank = (t: string) => (/lo que falta$/.test(t) ? 9 : / de (com\.sun|sun|jdk)\./.test(t) ? 8 : / de java\.util(\.|$)/.test(t) ? 0 : / de java\.(awt|rmi|lang\.model)|javax\.swing/.test(t) ? 5 : 1);
  const missing = actions.filter((a, i) => isImport(a) && actions.findIndex((b) => b.title === a.title) === i).sort((a, b) => rank(a.title) - rank(b.title));
  const rest = actions.filter((a) => !isImport(a)).sort((a, b) => order(a) - order(b));
  const own = py.imports.length || missing.length || m.getLanguageId() === 'python' ? [] : await anywhere(m, wrong, monaco.Range.getStartPosition(r), !!client);
  return { ...py, imports: [...py.imports, ...missing.map(fix), ...own], others: [...rest.filter((a) => order(a) < 2).map(fix), ...sonar.filter((a) => a.fix), ...rest.filter((a) => order(a) === 2).map(fix), ...sonar.filter((a) => !a.fix)] };
}

/** Alt+Enter: a menu next to the cursor. The first is chosen with Enter. */
export async function showFixes(editor: monaco.editor.ICodeEditor) {
  const model = editor.getModel();
  const at = editor.getSelection();
  if (!model || !at) return;
  const { imports, local, others } = await find(model, at);
  if (editor.getModel() !== model || !editor.getSelection()?.equalsSelection(at)) return;
  // It may be about something else in the line.
  const [first] = wrongAt(model, at);
  const position = first && at.isEmpty() && !monaco.Range.containsPosition(first, at.getPosition()) ? new monaco.Position(first.startLineNumber, first.startColumn) : at.getPosition();
  editor.revealPositionInCenterIfOutsideViewport(position);
  const items: (MenuItem | null)[] = [...imports, ...(local.length ? [{ label: 'Importar solo en esta función', sub: () => local }] : [])];
  if (items.length && others.length) items.push(null);
  items.push(...others);
  if (!items.length) {
    (editor.getContribution('editor.contrib.messageController') as unknown as { showMessage(text: string, at: monaco.IPosition): void } | null)?.showMessage('No hay nada que importar ni arreglar aquí', position);
    return;
  }
  const place = editor.getScrolledVisiblePosition(position);
  const box = editor.getDomNode()!.getBoundingClientRect();
  editor.focus();
  menu(box.left + (place?.left ?? 0), box.top + (place ? place.top + place.height : 0) + 2, items);
}

// ---------- With the mouse ----------

// The light bulb and the fixes of the editor itself, for Python; other servers give theirs.
const RUN = 'ai-ide.fix.run';
monaco.editor.registerCommand(RUN, (_, f: Fix) => attempt(f.run));
monaco.languages.registerCodeActionProvider('python', {
  provideCodeActions: async (model, _, context) => {
    const wrong = context.markers.filter(isUndefined);
    if (!wrong.length || (context.only && !'quickfix'.startsWith(context.only))) return { actions: [], dispose() {} };
    const { imports } = await python(model, wrong).catch(() => ({ imports: [] as Fix[] }));
    return { actions: imports.map((f) => ({ title: f.label, kind: 'quickfix', diagnostics: wrong, command: { id: RUN, title: f.label, arguments: [f] } })), dispose() {} };
  },
});

const FIX = 'ai-ide.fix';
let shown: Fix[] = [];
monaco.editor.registerCommand(FIX, (_, at: number) => { const f = shown[at]; if (f) attempt(f.run); });

const escape = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, '\\$&');
monaco.languages.registerHoverProvider('*', {
  async provideHover(model, position, token) {
    const at = monaco.Range.fromPositions(position);
    const wrong = markersIn(model).filter((k) => k.severity >= 4 && monaco.Range.containsPosition(k, position));
    // Without a server nobody says what is missing.
    const word = model.getWordAtPosition(position);
    if (!wrong.length && (model.getLanguageId() === 'python' || !word || (await clientFor(model.getLanguageId())))) return null;
    const { imports, local } = await find(model, at, model.getLanguageId() === 'python' ? undefined : 'quickfix').catch(() => ({ imports: [], local: [] }));
    if (token.isCancellationRequested || !imports.length) return null;
    const usual = imports.slice(0, 4);
    shown = [...usual, ...local.slice(0, 2)];
    const link = (f: Fix, i: number) => `[${escape(f.label)}](command:${FIX}?${encodeURIComponent(JSON.stringify([i]))})`;
    const value = ['**Importar**', ...shown.map((f, i) => (i < usual.length ? link(f, i) : `${link(f, i)} (solo en esta función)`)), ...(imports.length > 4 ? ['Alt+Intro: ver todas'] : [])].join('  \n');
    return { range: wrong[0] ? monaco.Range.lift(wrong[0]) : new monaco.Range(position.lineNumber, word!.startColumn, position.lineNumber, word!.endColumn), contents: [{ value, isTrusted: { enabledCommands: [FIX] } as unknown as boolean }] };
  },
});
