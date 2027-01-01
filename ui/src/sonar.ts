/** SonarLint: what its engine finds in the open files, as they are written. */
import DOMPurify from 'dompurify';
import * as monaco from 'monaco-editor';
import { api, basename, LspServer, project } from './api';
import { absolute, Doc, isReadOnly, normal, onDocSaved, rawUri } from './docs';
import { attempt, debounce, dialog, h, MenuItem, menu, toast } from './dom';
import { applyLspEdit, clientFor, hooks, onDiagnostics, toRange } from './lsp';
import { git } from './git';
import { applyPrefs, onPrefs, prefs } from './prefs';

/* eslint-disable @typescript-eslint/no-explicit-any -- its messages are validated by use */
type Json = any;
type Model = monaco.editor.ITextModel;
const OWNER = 'sonarlint';
/** Those that start it. Once it runs, it also looks for passwords in any other file. */
const LANGUAGES = new Set(['python', 'javascript', 'typescript', 'java', 'php', 'go', 'html', 'css', 'scss', 'less', 'xml', 'yaml', 'json', 'dockerfile', 'hcl', 'c', 'cpp']);
/** What it has found, by file, also in those that are not open. */
export const findings = new Map<string, monaco.editor.IMarkerData[]>();
const raw = new Map<string, Json[]>();
/** From this impact on, of those of Sonar from 0 (information) to 4 (blocker), a finding is serious. */
const HIGH = 3;
const key = (m: monaco.IRange & { message: string }) => `${m.startLineNumber}:${m.startColumn} ${m.message}`;
const serious = new Map<string, Set<string>>();
export const isSerious = (uri: string, m: monaco.editor.IMarkerData) => m.source === 'SonarLint' && !!serious.get(uri)?.has(key(m));
/** The editor has one colour for all the warnings; over those that are serious goes another. */
const painted = new WeakMap<Model, string[]>();
function paint(model: Model, markers: monaco.editor.IMarkerData[]) {
  const uri = model.uri.toString();
  painted.set(model, model.deltaDecorations(painted.get(model) ?? [], markers.filter((m) => isSerious(uri, m)).map((range) => ({ range, options: {
    className: 'serious-warning', zIndex: 25, showIfCollapsed: true, stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
    overviewRuler: { color: { id: 'ide.seriousWarning' }, position: monaco.editor.OverviewRulerLane.Right },
  } }))));
}

let info: Promise<LspServer> | null = null;
let missing: string | null = null;
let engine: Engine | null = null;
let failed = false;
let busy = '';
const seen = new Set<Doc>();

// ---------- The engine ----------

class Engine {
  private socket: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private opened = new Map<string, monaco.IDisposable[]>();
  private running = new Map<string | number, string>();
  readonly ready: Promise<void>;
  closed = false;

  constructor(private server: LspServer) {
    this.socket = api.socket('/ws/lsp', { root: project.root, language: OWNER });
    this.socket.onmessage = (e) => this.receive(JSON.parse(e.data));
    this.socket.onclose = () => { if (!this.closed) { this.close(); engine = null; failed = true; draw(); } };
    this.ready = new Promise<void>((resolve, reject) => { this.socket.onopen = () => resolve(); this.socket.onerror = () => reject(new Error('No se ha podido iniciar SonarLint')); }).then(() => this.start());
    this.ready.catch(() => {});
  }
  request<T = Json>(method: string, params?: Json): Promise<T> {
    if (this.closed) return Promise.reject(new Error('SonarLint no está en marcha'));
    const id = this.nextId++;
    this.send({ id, method, params });
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  notify(method: string, params?: Json) { this.send({ method, params }); }
  private send(m: Json) { if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ jsonrpc: '2.0', ...m })); }
  private receive(m: Json) {
    if (m.method && m.id === undefined) return this.told(m.method, m.params);
    if (m.method) return void this.asked(m.method, m.params).then((result) => this.send({ id: m.id, result: result ?? null }), (e: Error) => this.send({ id: m.id, error: { code: -32603, message: e.message } }));
    const p = this.pending.get(m.id);
    this.pending.delete(m.id);
    if (m.error) p?.reject(new Error(m.error.message)); else p?.resolve(m.result);
  }
  private root = monaco.Uri.file(project.root).toString();
  private async start() {
    await this.request('initialize', {
      processId: null, clientInfo: { name: 'AI IDE' }, rootUri: this.root, workspaceFolders: [{ uri: this.root, name: project.name }],
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true, applyEdit: true, didChangeConfiguration: {} }, window: { workDoneProgress: true },
        textDocument: { publishDiagnostics: {}, synchronization: { didSave: true }, codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } } } },
      },
      initializationOptions: { ...this.server.init, rules: prefs.sonarRules },
    });
    this.notify('initialized', {});
  }
  private async asked(method: string, p: Json): Promise<Json> {
    switch (method) {
      case 'workspace/configuration': return p.items.map((i: Json) => (i.section === OWNER ? { ...(this.server.settings.sonarlint as object), rules: prefs.sonarRules } : null));
      case 'workspace/workspaceFolders': return [{ uri: this.root, name: project.name }];
      case 'workspace/applyEdit': await applyLspEdit(p.edit); return { applied: true };
      case 'sonarlint/shouldAnalyseFile': return { shouldBeAnalysed: true };
      case 'sonarlint/filterOutExcludedFiles': return { fileUris: p.fileUris };
      case 'sonarlint/isOpenInEditor': return this.opened.has(normal(Array.isArray(p) ? p[0] : p));
      case 'sonarlint/listFilesInFolder': return { foundFiles: (await api.files()).slice(0, 30_000).map((f) => ({ fileName: basename(f), filePath: absolute(f), content: null })) };
      case 'sonarlint/canShowMissingRequirementsNotification': return 'never_again';
      case 'sonarlint/isIgnoredByScm':
      case 'sonarlint/hasJoinedIdeLabs': return false;
      case 'sonarlint/getJavaConfig': return this.java(Array.isArray(p) ? p[0] : p);
      default: return null;
    }
  }
  private waitingJava = false;
  /** How the project is compiled, which the server of Java knows; without it some rules cannot be checked. */
  private async java(uri: string): Promise<Json> {
    const found = clientFor('java');
    const c = await Promise.race([found, new Promise<null>((r) => setTimeout(r, 800, null))]);
    if (!c) {
      // It is still reading the project: look at the files again when it ends.
      if (!this.waitingJava) void found.then((ready) => { if (ready) this.notify('sonarlint/didClasspathUpdate', { projectUri: this.root }); });
      this.waitingJava = true;
      return null;
    }
    const [level, vm] = ['org.eclipse.jdt.core.compiler.compliance', 'org.eclipse.jdt.ls.core.vm.location'];
    try {
      const isTest = await c.run<boolean>('java.project.isTestFile', uri);
      const [settings, paths] = await Promise.all([c.run<Json>('java.project.getSettings', uri, [level, vm]), c.run<Json>('java.project.getClasspaths', uri, JSON.stringify({ scope: isTest ? 'test' : 'runtime' }))]);
      return { projectRoot: paths.projectRoot, sourceLevel: settings[level], classpath: paths.classpaths, isTest, vmLocation: settings[vm] };
    } catch { return null; }
  }
  private told(method: string, p: Json) {
    if (method === 'textDocument/publishDiagnostics') {
      const uri = normal(p.uri);
      const markers = p.diagnostics.map((d: Json): monaco.editor.IMarkerData => ({ ...toRange(d.range), message: d.message, severity: 4, source: 'SonarLint', code: String(d.code) }));
      raw.set(uri, p.diagnostics);
      if (markers.length) findings.set(uri, markers); else findings.delete(uri);
      const model = monaco.editor.getModel(monaco.Uri.parse(uri));
      serious.set(uri, new Set(markers.filter((_: unknown, i: number) => p.diagnostics[i].data?.impactSeverity >= HIGH).map(key)));
      if (model) { monaco.editor.setModelMarkers(model, OWNER, markers); paint(model, markers); }
      onDiagnostics.forEach((f) => f());
      draw();
    } else if (method === '$/progress') {
      if (p.value.kind === 'end') this.running.delete(p.token); else this.running.set(p.token, '');
      busy = this.running.size ? 'analizando' : '';
      draw();
    } else if (method === 'sonarlint/didChangePluginStatuses') {
      const some = p.pluginStatuses?.some((s: Json) => s.state === 'DOWNLOADING');
      if (some) this.running.set('download', ''); else this.running.delete('download');
      busy = some ? 'descargando analizadores' : this.running.size ? 'analizando' : '';
      draw();
    } else if (method === 'sonarlint/showRuleDescription') showRule(p);
  }
  open(doc: Doc) {
    const { model, uri } = doc;
    if (this.opened.has(uri) || this.closed || model.isDisposed()) return;
    const id = model.getLanguageId();
    const languageId = doc.path.endsWith('.tsx') ? 'typescriptreact' : doc.path.endsWith('.jsx') ? 'javascriptreact' : id === 'hcl' ? 'terraform' : id;
    this.notify('textDocument/didOpen', { textDocument: { uri: rawUri(uri), languageId, version: model.getVersionId(), text: model.getValue() } });
    // It wants the whole text, so not at every key.
    const changed = debounce(250, () => { if (!model.isDisposed() && this.opened.has(uri)) this.notify('textDocument/didChange', { textDocument: { uri: rawUri(uri), version: model.getVersionId() }, contentChanges: [{ text: model.getValue() }] }); });
    this.opened.set(uri, [model.onDidChangeContent(changed), model.onWillDispose(() => {
      this.notify('textDocument/didClose', { textDocument: { uri: rawUri(uri) } });
      this.opened.get(uri)?.forEach((d) => d.dispose());
      this.opened.delete(uri);
    })]);
  }
  saved(doc: Doc) { if (this.opened.has(doc.uri)) this.notify('textDocument/didSave', { textDocument: { uri: rawUri(doc.uri) }, text: doc.model.getValue() }); }
  rulesChanged() { this.notify('workspace/didChangeConfiguration', { settings: { sonarlint: { ...(this.server.settings.sonarlint as object), rules: prefs.sonarRules } } }); }
  /** Files that others made, changed or deleted: whether each still exists. */
  changedOutside(files: Record<string, boolean>) { this.notify('workspace/didChangeWatchedFiles', { changes: Object.entries(files).map(([path, there]) => ({ uri: monaco.Uri.file(path).toString(), type: there ? 1 : 3 })) }); }
  changedFiles() { this.notify('sonarlint/analyzeVCSChangedFiles', { configScopeIds: [this.root] }); }
  close() {
    this.closed = true;
    this.opened.forEach((ds) => ds.forEach((d) => d.dispose()));
    this.pending.forEach((p) => p.reject(new Error('SonarLint se ha detenido')));
    this.socket.close();
    for (const m of monaco.editor.getModels()) { monaco.editor.setModelMarkers(m, OWNER, []); paint(m, []); }
    serious.clear();
    findings.clear();
    raw.clear();
    busy = '';
    onDiagnostics.forEach((f) => f());
  }
}

/** Looks at a file that has been opened. The engine starts with the first one that it understands. */
export async function look(doc: Doc) {
  if (doc.external || isReadOnly(doc)) return;
  if (!seen.has(doc)) doc.model.onWillDispose(() => { seen.delete(doc); draw(); });
  seen.add(doc);
  draw();
  if (!prefs.sonar || failed || (!engine && !LANGUAGES.has(doc.model.getLanguageId()))) return;
  info ??= api.lsp(OWNER);
  const server = await info.catch(() => { info = null; return null; });
  if (!server || !prefs.sonar) return;
  missing = server.command ? null : server.tool;
  if (missing) return draw();
  if (!engine) { engine = new Engine(server); draw(); }
  const mine = engine;
  await mine.ready.catch(() => {});
  for (const d of seen) mine.open(d);
  draw();
}
export const sonarFilesChanged = (files: Record<string, boolean>) => engine?.changedOutside(files);
/** Starts again, as when it has just been installed. */
export function restartSonar() {
  engine?.close();
  engine = info = missing = null;
  failed = false;
  draw();
  for (const d of [...seen]) void look(d);
}
onDocSaved.push((d) => engine?.saved(d));
let [was, rules] = [prefs.sonar, JSON.stringify(prefs.sonarRules)];
onPrefs.push(() => {
  if (was !== prefs.sonar) { was = prefs.sonar; restartSonar(); }
  const now = JSON.stringify(prefs.sonarRules);
  if (now !== rules) { rules = now; engine?.rulesChanged(); }
});

// ---------- What is done with what it finds ----------

const at = (m: Model, r: monaco.IRange) => (findings.get(m.uri.toString()) ?? []).filter((k) => monaco.Range.areIntersectingOrTouching(k, r));
interface Action { label: string; fix: boolean; run: () => unknown }
/** The fixes for a place and what can be done with its rules. */
export async function sonarActions(m: Model, r: monaco.IRange): Promise<Action[]> {
  const uri = m.uri.toString();
  const here = at(m, r);
  if (!engine || !here.length) return [];
  const own = (raw.get(uri) ?? []).filter((d) => here.some((k) => k.message === d.message && monaco.Range.equalsRange(toRange(d.range), k)));
  const fixes: Json[] = (await Promise.all(own.filter((d) => d.data?.hasQuickFix).map((d) => engine!.request<Json[]>('textDocument/codeAction', { textDocument: { uri: rawUri(uri) }, range: d.range, context: { diagnostics: [d] } }).catch(() => [])))).flat();
  return [
    ...fixes.filter((a) => a?.edit).map((a) => ({ label: a.title.replace(/^[^:]+: /, ''), fix: true, run: () => applyLspEdit(a.edit) })),
    ...[...new Set(here.map((k) => String(k.code)))].flatMap((code) => ruleActions(code)),
  ];
}
const ruleActions = (code: string): Action[] => [
  { label: `Ver por qué: regla ${code}`, fix: false, run: () => openRule(code) },
  { label: `Desactivar la regla ${code}`, fix: false, run: () => setRule(code, false) },
];
/** For the list of problems. */
export const sonarMenu = (code: string): MenuItem[] => ruleActions(code);

async function setRule(code: string, on: boolean, byDefault = true) {
  const next = { ...prefs.sonarRules };
  if (on === byDefault) delete next[code]; else next[code] = { level: on ? 'on' : 'off' };
  applyPrefs({ sonarRules: next });
  if (!on) toast(`Regla ${code} desactivada en todos los proyectos.`, 'info', { label: 'Deshacer', run: () => setRule(code, true, byDefault) });
}
const openRule = async (code: string) => { if (engine) await engine.request('workspace/executeCommand', { command: 'SonarLint.OpenStandaloneRuleDesc', arguments: [code] }); };

function showRule(r: Json) {
  const html = (text: string) => { const el = h('div', { class: 'rule-text' }); el.innerHTML = DOMPurify.sanitize(text, { FORBID_TAGS: ['style', 'form', 'input', 'button'], FORBID_ATTR: ['style'] }); el.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; }); return el; };
  const tabs = (r.htmlDescriptionTabs ?? []).map((t: Json) => ({ title: t.title as string, text: t.ruleDescriptionTabNonContextual?.htmlContent ?? t.ruleDescriptionTabContextual?.map((c: Json) => `<h3>${c.displayName ?? ''}</h3>${c.htmlContent}`).join('') ?? '' }));
  void dialog({ title: r.name, ok: 'Cerrar', cancel: '', wide: true, body: [h('p', { class: 'muted mono' }, r.key), ...(r.htmlDescription ? [html(r.htmlDescription)] : []), ...tabs.flatMap((t: { title: string; text: string }) => [h('h3', {}, t.title), html(t.text)])] });
}

/** All the rules, to choose which ones are checked. */
export async function chooseRules() {
  if (!engine) return toast('SonarLint no está en marcha. Abre antes un archivo de código.');
  interface Rule { key: string; name: string; activeByDefault: boolean }
  await engine.ready;
  const all = await engine.request<Record<string, Rule[]>>('sonarlint/listAllRules');
  const next = { ...prefs.sonarRules };
  const isOn = (r: Rule) => (next[r.key] ? next[r.key].level === 'on' : r.activeByDefault);
  const filter = h('input', { type: 'search', placeholder: 'Buscar una regla', 'aria-label': 'Buscar una regla', oninput: () => show() });
  const only = h('input', { type: 'checkbox', onchange: () => show() });
  const rows = h('div', { class: 'rules' });
  const show = () => {
    const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    rows.replaceChildren(...Object.entries(all).sort(([a], [b]) => a.localeCompare(b)).map(([language, list]) => {
      const found = list.filter((r) => (!only.checked || next[r.key]) && words.every((w) => `${r.key} ${r.name}`.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));
      const group = h('details', { hidden: !found.length, open: !!words.length || only.checked }, h('summary', {}, language, h('span', { class: 'count' }, `${list.filter(isOn).length} de ${list.length}`)));
      // There are thousands: each list is made when it is opened.
      const fill = () => { if (group.open && group.children.length === 1) group.append(...found.slice(0, 400).map(row)); };
      group.addEventListener('toggle', fill);
      fill();
      return group;
    }));
  };
  const row = (r: Rule) => {
    const box = h('input', { type: 'checkbox', checked: isOn(r), 'aria-label': r.name, onchange: () => { if (box.checked === r.activeByDefault) delete next[r.key]; else next[r.key] = { level: box.checked ? 'on' : 'off' }; } });
    return h('div', { class: 'rule' }, box, h('button', { type: 'button', class: 'link', onclick: () => attempt(() => openRule(r.key)) }, r.name), h('span', { class: 'muted mono' }, r.key));
  };
  show();
  await dialog({ title: 'Reglas de SonarLint', ok: 'Guardar', wide: true, body: [h('div', { class: 'rules-bar' }, filter, h('label', { class: 'check' }, only, 'Solo las que he cambiado')), rows], submit: () => applyPrefs({ sonarRules: next }) });
}

export function checkChanged() {
  if (!engine) return toast('SonarLint no está en marcha. Abre antes un archivo de código.');
  engine.changedOutside(Object.fromEntries(git.changes.filter((c) => c.status !== 'D').map((c) => [absolute(c.path), true])));
  engine.changedFiles();
  toast('Se analizan los archivos con cambios. Lo que se encuentre sale en el panel Problemas.');
}

// ---------- In the editor ----------

const RUN = 'ai-ide.sonar.run';
let offered: Action[] = [];
monaco.editor.registerCommand(RUN, (_, n: number) => { const a = offered[n]; if (a) attempt(a.run); });
monaco.languages.registerCodeActionProvider('*', {
  provideCodeActions: async (m, r, context) => {
    if (context.only && !'quickfix'.startsWith(context.only)) return { actions: [], dispose() {} };
    offered = await sonarActions(m, r);
    return { dispose() {}, actions: offered.map((a, i) => ({ title: a.label, kind: 'quickfix', command: { id: RUN, title: a.label, arguments: [i] } })) };
  },
});

// ---------- The status bar ----------

export const sonarStatus = h('button', { hidden: true, onclick: () => menu(...above(), statusMenu()) });
const above = (): [number, number] => { const r = sonarStatus.getBoundingClientRect(); return [r.left, r.top - 4]; };
const install = async () => { await hooks.install(missing!); restartSonar(); };
function statusMenu(): (MenuItem | null)[] {
  if (missing && prefs.sonar) return [{ label: missing === 'jdk' ? 'Instalar Java, que SonarLint necesita' : 'Instalar SonarLint', run: install }, null, { label: 'No usar SonarLint', run: () => applyPrefs({ sonar: false }) }];
  return [
    { label: 'Analizar mientras escribo', checked: prefs.sonar, run: () => applyPrefs({ sonar: !prefs.sonar }) },
    { label: 'Analizar los archivos con cambios de Git', disabled: !engine, run: checkChanged }, { label: 'Reglas…', disabled: !engine, run: chooseRules },
    null, { label: 'Volver a iniciar', disabled: !prefs.sonar, run: restartSonar },
  ];
}
function draw() {
  const some = [...seen].some((d) => LANGUAGES.has(d.model.getLanguageId()));
  sonarStatus.hidden = !project.root || (!some && !engine);
  sonarStatus.classList.toggle('offer', prefs.sonar && !!missing);
  const total = [...findings.values()].reduce((n, l) => n + l.length, 0);
  sonarStatus.textContent = !prefs.sonar ? 'SonarLint: apagado' : missing ? 'Instalar SonarLint' : failed ? 'SonarLint: detenido' : busy ? `SonarLint: ${busy}` : engine ? `SonarLint: ${total}` : 'SonarLint';
  sonarStatus.title = total ? `${total} avisos de SonarLint` : 'SonarLint busca errores y código confuso mientras escribes';
}
