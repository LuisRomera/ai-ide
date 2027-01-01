/** OpenAPI and Swagger documents: what is wrong in them, what can be written at each place and where their references lead. */
import * as monaco from 'monaco-editor';
import { api, basename, dirname, project } from '../api';
import { absolute, getDoc, loadDoc, onDocLoaded } from '../docs';
import { ask, debounce, toast } from '../dom';
import { openFile, openUri } from '../tabs';
import Worker from './check.worker?worker';
import { at, type Checked, home, isObj, type Obj, type Problem, shapesOf, typeAt, type Value, versionOf } from './spec';

type Model = monaco.editor.ITextModel;
const LANGUAGES = ['yaml', 'json'];

const kinds = new WeakMap<Model, { version: number; is: boolean }>();
export function isOpenApi(m: Model): boolean {
  if (m.isDisposed() || !LANGUAGES.includes(m.getLanguageId())) return false;
  const version = m.getVersionId();
  const old = kinds.get(m);
  if (old?.version === version) return old.is;
  const head = m.getValueInRange(new monaco.Range(1, 1, Math.min(200, m.getLineCount()), 2000));
  const is = m.getLanguageId() === 'json' ? /^\s*\{?\s*"(openapi|swagger)"\s*:\s*"\d/m.test(head) : /^["']?(openapi|swagger)["']?\s*:\s*["']?\d/m.test(head);
  kinds.set(m, { version, is });
  return is;
}

// ---------- The checker, apart so that it does not slow down the writing ----------

let worker: Worker | null = null;
let count = 0;
const waiting = new Map<number, { resolve: (c: Checked) => void; reject: (e: Error) => void }>();
const results = new WeakMap<Model, { version: number; made: Promise<Checked> }>();
export function checked(m: Model): Promise<Checked> {
  const version = m.getVersionId();
  const old = results.get(m);
  if (old?.version === version) return old.made;
  if (!worker) {
    worker = new Worker();
    worker.onmessage = (e: MessageEvent<{ id: number; made?: Checked; error?: string }>) => { const w = waiting.get(e.data.id); waiting.delete(e.data.id); if (e.data.made) w?.resolve(e.data.made); else w?.reject(new Error(e.data.error)); };
  }
  const id = ++count;
  const made = new Promise<Checked>((resolve, reject) => { waiting.set(id, { resolve, reject }); });
  worker.postMessage({ id, text: m.getValue() });
  results.set(m, { version, made });
  return made;
}

/** The document and the place that a reference leads to. */
export async function follow(uri: string, ref: string): Promise<{ uri: string; model: Model; made: Checked; pointer: string } | null> {
  const [file, pointer = ''] = ref.split('#');
  if (/^[a-z][a-z\d+.-]*:/i.test(file)) return null;
  const to = file ? monaco.Uri.file(new URL(file, `file://${dirname(monaco.Uri.parse(uri).path)}/`).pathname.replace(/%[0-9a-f]{2}/gi, (x) => decodeURIComponent(x))).toString() : uri;
  const model = (await loadDoc(to)).model;
  return { uri: to, model, made: await checked(model), pointer };
}

const TYPES: Record<string, string> = { string: 'un texto', number: 'un número', boolean: 'true o false', list: 'una lista', object: 'un objeto' };
function tell({ code, args: [a, b] }: Problem): string {
  switch (code) {
    case 'syntax': return a;
    case 'unknown': return b ? `«${a}» no existe aquí. ¿Querías decir «${b}»?` : `«${a}» no existe aquí`;
    case 'missing': return `Falta «${a}», que es obligatorio`;
    case 'type': return `Aquí tiene que haber ${TYPES[a] ?? a}`;
    case 'enum': return `«${a}» no vale. Puede ser: ${b}`;
    case 'ref': return `La referencia no lleva a ninguna parte: ${a}`;
    case 'slash': return `La ruta tiene que empezar por /: ${a}`;
    case 'param': return `El parámetro {${a}} de la ruta no está descrito en ${b}`;
    case 'param-extra': return `El parámetro «${a}» no está en la ruta ${b}`;
    case 'param-required': return `El parámetro «${a}» está en la ruta: tiene que llevar required: true`;
    case 'status': return `«${a}» no es un código de respuesta. Usa uno como 200, 4XX o default`;
    case 'operation-id': return `El operationId «${a}» está repetido`;
    case 'security': return `El esquema de seguridad «${a}» no está definido`;
    case 'items': return 'Una lista tiene que decir qué contiene, con items';
    case 'required': return `«${a}» es obligatorio, pero no está en properties`;
    case 'body': return 'GET y HEAD no deberían llevar requestBody';
  }
}

async function mark(m: Model) {
  if (!isOpenApi(m)) return monaco.editor.setModelMarkers(m, 'openapi', []);
  const made = await checked(m);
  const version = m.getVersionId();
  const marker = (from: number, to: number, message: string, severity: number): monaco.editor.IMarkerData => {
    const [a, b] = [m.getPositionAt(from), m.getPositionAt(to)];
    // Of something long, only its first line.
    return { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: a.lineNumber, endColumn: b.lineNumber === a.lineNumber ? b.column : m.getLineMaxColumn(a.lineNumber), message, severity, source: 'OpenAPI' };
  };
  // The service of JSON already tells how it is written wrong.
  const all = made.problems.filter((p) => p.code !== 'syntax' || m.getLanguageId() !== 'json').map((p) => marker(p.from, p.to, tell(p), p.weak ? 4 : 8));
  const lost = await Promise.all(made.files.slice(0, 200).map(async (f) => {
    try { const t = await follow(m.uri.toString(), f.ref); return !t || !t.pointer || at(t.made.value, t.pointer) !== undefined ? null : f; } catch { return f; }
  }));
  if (m.isDisposed() || m.getVersionId() !== version) return;
  for (const f of lost) if (f) all.push(marker(f.from, f.to, tell({ code: 'ref', args: [f.ref], from: 0, to: 0 }), 8));
  monaco.editor.setModelMarkers(m, 'openapi', all);
}
/** Called when it begins, or stops, being one of these. */
export const onKind: ((uri: string) => void)[] = [];
function watch(m: Model) {
  let was = isOpenApi(m);
  const soon = debounce(300, () => {
    if (m.isDisposed()) return;
    const is = isOpenApi(m);
    if (is !== was) { was = is; onKind.forEach((f) => f(m.uri.toString())); if (!is) void mark(m); }
    if (is) void mark(m).catch(() => {});
  });
  if (LANGUAGES.includes(m.getLanguageId())) { m.onDidChangeContent(soon); soon(); }
}
onDocLoaded.push((d) => watch(d.model));

// ---------- Where the cursor is ----------

interface Place { path: string[]; /** Written after the key, or the key itself. */ key: string | null; /** The others of the same object. */ others: string[]; word: string; from: number }
const KEY = /^(\s*)((?:- +)*)(?:"([^"]*)"|'([^']*)'|([^\s#'"][^#]*?))\s*:(?=\s|$)/;
/** By how the lines are indented: while something is being written, the document is rarely right. */
function inYaml(m: Model, p: monaco.Position): Place {
  const head = m.getLineContent(p.lineNumber).slice(0, p.column - 1);
  const k = KEY.exec(head);
  const [, space, dashes, rest] = /^(\s*)((?:- +)*)(.*)$/.exec(head)!;
  const mine = space.length + dashes.length;
  const path: string[] = [];
  const others: string[] = [];
  let need = mine;
  const cross = (dash: number) => { path.unshift('0'); need = dash + 1; };
  let same = true;
  if (dashes) { cross(space.length); same = false; }
  for (let n = p.lineNumber - 1; n > 0 && need > 0; n--) {
    const line = m.getLineContent(n);
    const x = KEY.exec(line);
    if (!x) { const only = /^(\s*)- /.exec(line); if (same && only && only[1].length < need && only[1].length + 2 === need) { cross(only[1].length); same = false; } continue; }
    const indent = x[1].length + x[2].length;
    const name = x[3] ?? x[4] ?? x[5];
    if (same && indent === mine) { others.push(name); if (x[2]) { cross(x[1].length); same = false; } } else if (indent < need) { same = false; path.unshift(name); need = indent; if (x[2]) cross(x[1].length); }
  }
  for (let n = p.lineNumber + 1; n <= m.getLineCount(); n++) {
    const line = m.getLineContent(n);
    if (!line.trim()) continue;
    const indent = /^\s*/.exec(line)![0].length;
    if (indent < mine || (indent === mine && /^\s*- /.test(line))) break;
    const x = KEY.exec(line);
    if (x && indent === mine) others.push(x[3] ?? x[4] ?? x[5]);
  }
  const word = k ? head.slice(k[0].length).trimStart() : rest;
  return { path, key: k ? k[3] ?? k[4] ?? k[5] : null, others, word, from: p.column - word.length };
}
function inJson(m: Model, p: monaco.Position): Place & { inKey: boolean } {
  const text = m.getValueInRange(new monaco.Range(1, 1, p.lineNumber, p.column));
  const stack: { list: boolean; key: string; n: number; keys: string[]; value: boolean }[] = [];
  let word = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const top = stack.at(-1);
    word = '';
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      const s = text.slice(start + 1, i);
      if (i >= text.length) { word = `"${s}`; break; }
      if (top && !top.list && !top.value) { top.key = s; top.keys.push(s); }
    } else if (c === '{' || c === '[') stack.push({ list: c === '[', key: '', n: 0, keys: [], value: false });
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ':' && top) top.value = true;
    else if (c === ',' && top) { top.value = false; top.n++; } else if (/[\w]/.test(c)) { const w = /\w*$/.exec(text)![0]; if (i >= text.length - w.length) { word = w; break; } }
  }
  const top = stack.at(-1);
  const path = stack.slice(0, -1).map((s) => (s.list ? String(s.n) : s.key));
  const inKey = !!top && !top.list && !top.value;
  if (top?.list) path.push(String(top.n));
  return { path, key: top && !top.list && top.value ? top.key : null, others: top?.keys ?? [], word, from: p.column - word.length, inKey };
}

// ---------- What can be written ----------

const STATUS: [string, string][] = [['200', 'OK'], ['201', 'Created'], ['202', 'Accepted'], ['204', 'No Content'], ['301', 'Moved Permanently'], ['304', 'Not Modified'], ['400', 'Bad Request'], ['401', 'Unauthorized'], ['403', 'Forbidden'], ['404', 'Not Found'], ['409', 'Conflict'], ['422', 'Unprocessable Content'], ['429', 'Too Many Requests'], ['500', 'Internal Server Error'], ['503', 'Service Unavailable'], ['default', '']];
const MEDIA = ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/xml', 'text/plain', 'text/html', 'text/event-stream', 'application/octet-stream', 'application/problem+json', 'image/png'];
const FORMATS = ['date', 'date-time', 'time', 'duration', 'email', 'uuid', 'uri', 'hostname', 'ipv4', 'ipv6', 'byte', 'binary', 'password', 'int32', 'int64', 'float', 'double'];
const K = monaco.languages.CompletionItemKind;
const SNIPPET = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
const bare = (t: string) => t.replace(/[!&]+$/, '');

monaco.languages.registerCompletionItemProvider(LANGUAGES, {
  triggerCharacters: [' ', '"', "'", '/', '#'],
  async provideCompletionItems(m, p) {
    if (!isOpenApi(m)) return null;
    const json = m.getLanguageId() === 'json';
    const place = json ? inJson(m, p) : inYaml(m, p);
    const version = versionOf(m.getValueInRange(new monaco.Range(1, 1, 200, 1)));
    const { value } = (await checked(m)) ?? {};
    const raw = typeAt(place.path, version);
    const type = bare(raw);
    const shape = shapesOf(version)[type];
    const line = m.getLineContent(p.lineNumber);
    const after = json ? /^\w*"?/.exec(line.slice(p.column - 1))![0].length : /^[\w$/.#'"-]*/.exec(line.slice(p.column - 1))![0].length;
    const range = new monaco.Range(p.lineNumber, place.from, p.lineNumber, p.column + after);
    const suggestions: monaco.languages.CompletionItem[] = [];
    const hasValue = json ? /^\w*"?\s*:/.test(line.slice(p.column - 1)) : /^[^\s:]*:(\s|$)/.test(line.slice(p.column - 1));
    const quoted = (s: string) => (json ? `"${s}"` : /^[\w/][\w /.{}+-]*$/.test(s) && !/^\d|^(true|false|null|yes|no|on|off)$/i.test(s) ? s : `'${s}'`);
    const again = { id: 'editor.action.triggerSuggest', title: '' };
    const add = (label: string, kind: number, text: string, detail = '', order = '', snippet = false, more = false) => suggestions.push({ label, kind, insertText: text, detail, range, filterText: json || /^['"]/.test(place.word) ? quoted(label).replace(/^["']?/, place.word[0] ?? '"') : label, sortText: `${order}${label}`, insertTextRules: snippet ? SNIPPET : undefined, command: more ? again : undefined });
    const val = (s: string, detail = '') => add(s, K.Value, quoted(s), detail);

    if (place.key === null && (!json || (place as { inKey?: boolean }).inKey)) {
      const key = (name: string, t: string, detail: string, order: string) => {
        const b = bare(t);
        const end = json && !hasValue ? '' : '';
        if (hasValue) return add(name, K.Property, quoted(name), detail, order);
        const list = b.startsWith('[');
        const object = !list && !b.startsWith('=') && !['string', 'number', 'boolean', 'any'].includes(b);
        if (json) return add(name, K.Property, `"${name.replaceAll('$', '\\$')}": ${list ? '[$0]' : object ? '{$0}' : b === 'string' || b.startsWith('=') || name === '$ref' ? '"$0"' : '$0'}${end}`, detail, order, true, true);
        const k = quoted(name).replaceAll('$', '\\$');
        if (b === 'Operation') return add(name, K.Property, `${k}:\n  summary: $1\n  responses:\n    '200':\n      description: \${2:OK}$0`, detail, order, true);
        if (b === 'Response') return add(name, K.Property, `${k}:\n  description: \${1:${STATUS.find((s) => s[0] === name)?.[1] || 'OK'}}$0`, detail, order, true);
        add(name, K.Property, `${k}:${list ? '\n  - $0' : object ? '\n  $0' : ' $0'}`, detail, order, true, true);
      };
      if (shape) for (const [name, t] of Object.entries(shape.keys)) if (!place.others.includes(name)) key(name, t, t.endsWith('!') ? 'obligatorio' : '', t.endsWith('!') ? '0' : '1');
      if (/&/.test(raw) && !place.others.length) key('$ref', 'string', '', '2');
      if (type.startsWith('{')) {
        const of = type.slice(1, -1);
        if (bare(of) === 'Response' && place.path.at(-1) === 'responses' && !place.path.includes('components')) for (const [s, name] of STATUS) if (!place.others.includes(s)) key(s, of, name, '1');
        if (bare(of) === 'MediaType') for (const s of MEDIA) if (!place.others.includes(s)) key(s, of, '', '1');
      }
      if (type === 'Security') for (const s of Object.keys((at(value, version === 2 ? '/securityDefinitions' : '/components/securitySchemes') as Obj) ?? {})) key(s, '[string]', '', '1');
    }
    if (place.key !== null || !shape) {
      const name = place.key ?? place.path.at(-2) ?? '';
      const t = bare(place.key === null ? raw : typeAt([...place.path, place.key], version));
      const inList = place.key === null;
      if (place.key === '$ref') {
        const dir = home(raw, version);
        for (const d of dir ? [dir] : []) for (const n of Object.keys((at(value, d) as Obj) ?? {})) { const r = `#${d}/${n.replaceAll('~', '~0').replaceAll('/', '~1')}`; add(r, K.Reference, json ? `"${r}"` : `'${r}'`, n); }
      } else if (t.startsWith('=')) t.slice(1).split(',').forEach((v) => val(v));
      else if (t === 'boolean') ['true', 'false'].forEach((v) => add(v, K.Value, v));
      else if (name === 'type' && typeAt(place.path, version).startsWith('Schema')) ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'].forEach((v) => val(v));
      else if (name === 'format') FORMATS.forEach((v) => val(v));
      else if (name === 'openapi') ['3.0.4', '3.1.1', '3.2.0'].forEach((v) => val(v));
      else if (inList && name === 'tags' && Array.isArray(at(value, '/tags'))) for (const x of at(value, '/tags') as Value[]) { if (isObj(x) && typeof x.name === 'string') val(x.name, typeof x.description === 'string' ? x.description : ''); }
      else if (inList && name === 'required') {
        const o = at(value, `/${place.path.slice(0, -2).map((k) => k.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`);
        if (isObj(o) && isObj(o.properties)) Object.keys(o.properties).forEach((v) => val(v));
      }
    }
    return { suggestions };
  },
});

// ---------- Where references lead ----------

function refAt(m: Model, p: monaco.Position): { ref: string; range: monaco.Range } | null {
  const line = m.getLineContent(p.lineNumber);
  const x = /(\$ref["']?\s*:\s*["']?)([^"'\s,}]+)/.exec(line);
  if (!x) return null;
  const from = x.index + x[1].length + 1;
  return p.column >= from && p.column <= from + x[2].length ? { ref: x[2], range: new monaco.Range(p.lineNumber, from, p.lineNumber, from + x[2].length) } : null;
}
/** Where a pointer is, or the closest thing around it that is known. */
function lineOf(m: Model, made: Checked, pointer: string): number {
  for (let p = pointer; p; p = p.slice(0, p.lastIndexOf('/'))) if (p in made.places) return m.getPositionAt(made.places[p]).lineNumber;
  return 1;
}
const clean = (pointer: string) => pointer.split('/').map((k) => { try { return decodeURIComponent(k); } catch { return k; } }).join('/');
export async function goTo(uri: string, ref: string) {
  const t = await follow(uri, ref);
  if (!t) return void window.open(ref, '_blank', 'noopener');
  const line = lineOf(t.model, t.made, clean(t.pointer));
  await openUri(t.uri, new monaco.Range(line, 1, line, 1));
}
// The parts of a document may be in files that do not say that they are of one.
monaco.languages.registerDefinitionProvider(LANGUAGES, { async provideDefinition(m, p) {
  const r = refAt(m, p);
  const t = r && (await follow(m.uri.toString(), r.ref).catch(() => null));
  if (!t) return null;
  const line = lineOf(t.model, t.made, clean(t.pointer));
  return [{ originSelectionRange: r.range, uri: t.model.uri, range: new monaco.Range(line, 1, line, t.model.getLineMaxColumn(line)) }];
} });
monaco.languages.registerHoverProvider(LANGUAGES, { async provideHover(m, p) {
  const r = refAt(m, p);
  const t = r && (await follow(m.uri.toString(), r.ref).catch(() => null));
  if (!t) return null;
  const first = lineOf(t.model, t.made, clean(t.pointer));
  const indent = (n: number) => /^\s*/.exec(t.model.getLineContent(n))![0].length;
  let last = first;
  while (last < t.model.getLineCount() && last - first < 30 && (!t.model.getLineContent(last + 1).trim() || indent(last + 1) > indent(first))) last++;
  const lines = Array.from({ length: last - first + 1 }, (_, i) => t.model.getLineContent(first + i).slice(indent(first)));
  return { range: r.range, contents: [{ value: `\`\`\`${t.model.getLanguageId()}\n${lines.join('\n')}\n\`\`\`` }] };
} });
monaco.languages.registerReferenceProvider(LANGUAGES, { async provideReferences(m, p) {
  if (!isOpenApi(m)) return [];
  const { places } = await checked(m);
  const start = m.getOffsetAt({ lineNumber: p.lineNumber, column: 1 });
  const end = m.getOffsetAt({ lineNumber: p.lineNumber, column: m.getLineMaxColumn(p.lineNumber) });
  const pointer = refAt(m, p)?.ref.slice(1) ?? Object.keys(places).find((k) => places[k] >= start && places[k] <= end);
  return pointer ? m.findMatches(`#${pointer}`, false, false, true, null, false).filter((x) => !/[\w~.-]/.test(m.getLineContent(x.range.endLineNumber)[x.range.endColumn - 1] ?? '')).map((x) => ({ uri: m.uri, range: x.range })) : [];
} });

// ---------- Bringing one that a server gives ----------

export interface Answer { status: number; reason: string; url: string; headers: [string, string][]; body: string; cut: boolean; time: number }
export const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
/** FastAPI, Spring, NestJS and others tell their own document at some address. */
export const bring = () => ask('Traer el OpenAPI de un servidor', 'Dirección, por ejemplo http://localhost:8000/openapi.json', 'http://localhost:8000/openapi.json', async (url) => {
  const a = await api.http<Answer>({ method: 'GET', url, headers: [['accept', 'application/json, application/yaml, */*']] });
  let text = new TextDecoder().decode(bytes(a.body));
  if (a.status >= 400 || !/["']?(openapi|swagger)["']?\s*:/.test(text)) throw new Error(`En esa dirección no hay un documento de OpenAPI (${a.status} ${a.reason})`);
  const isJson = text.trimStart().startsWith('{');
  if (isJson) text = `${JSON.stringify(JSON.parse(text), null, 2)}\n`;
  const there = new Set(await api.files());
  let name = `openapi.${isJson ? 'json' : 'yaml'}`;
  for (let n = 2; there.has(name) || getDoc(monaco.Uri.file(absolute(name)).toString()); n++) name = `openapi-${n}.${isJson ? 'json' : 'yaml'}`;
  await api.write(name, text, null);
  await openFile(name);
  toast(`Guardado en ${project.name}/${basename(name)}`);
}, 'Abrir');

