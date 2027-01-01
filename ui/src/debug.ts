import * as monaco from 'monaco-editor';
import { api, basename, DebugPlan, project, RunConfig } from './api';
import { Breakpoint, breakpoints, clearVerdicts, muted, onBreakpoints, setVerdicts, setVerified } from './breakpoints';
import { Dap, Json } from './dap';
import { getDoc, normal, rawUri, saveAll, schemes } from './docs';
import { toast } from './dom';
import { clientFor, hooks } from './lsp';
import { activeDoc, activeEditor, codeEditors, openUri } from './tabs';
import { runAndWait, startProgram } from './terminal';
import { language } from './i18n';

export interface Frame { id: number; name: string; line: number; column: number; uri: string | null; place: string }
export interface Thread { id: number; name: string; stopped: boolean; dap: Dap }

/** The whole debugging state; the panel draws it. */
export const state = {
  title: '', running: false, dap: null as Dap | null, threads: [] as Thread[], thread: null as Thread | null,
  frames: [] as Frame[], frame: null as Frame | null, reason: '',
};
export const onState: (() => void)[] = [];
export const onOutput: ((text: string, kind: string, dap?: Dap, ref?: number) => void)[] = [];
export const onStart: (() => void)[] = [];
const notify = () => onState.forEach((f) => f());
const print = (text: string, kind = 'console', dap?: Dap, ref = 0) => onOutput.forEach((f) => f(text, kind, dap, ref));

let daps: Dap[] = [];
const titles = { program: '', browser: '' };
let again: { run: () => Promise<void>; browser: boolean } | null = null;
/** For "run to cursor": a breakpoint that goes away at the next stop. */
let temporary: Breakpoint | null = null;
export const watches: string[] = [];
export let exceptionFilters: { filter: string; label: string; default?: boolean }[] = [];
export const chosenFilters = (): string[] | null => JSON.parse(localStorage.getItem('ai-ide.exceptions') ?? 'null');

export const paused = () => !!state.frame;
export const active = () => state.running;

schemes['debug-source'] = async (raw) => {
  const u = monaco.Uri.parse(raw);
  if (!state.dap) throw new Error('Este código solo se puede ver mientras se depura');
  const ref = Number(u.query);
  const { content } = await state.dap.request('source', { sourceReference: ref, source: { sourceReference: ref, path: u.path.slice(1) } });
  return { content, name: u.path.slice(1), language: /\.[mc]?[jt]s$|node_internals/.test(u.path) ? 'javascript' : undefined };
};

const sourceUri = (s: Json): string | null => {
  if (!s) return null;
  if (s.sourceReference) return normal(monaco.Uri.from({ scheme: 'debug-source', path: `/${s.path ?? s.name}`, query: String(s.sourceReference) }).toString());
  if (!s.path) return null;
  return normal(/^\w{2,}:/.test(s.path) ? s.path : monaco.Uri.file(s.path).toString());
};
const sourceOf = (uri: string) => {
  const u = monaco.Uri.parse(uri);
  return { name: basename(u.path), path: u.scheme === 'file' ? u.fsPath : rawUri(uri) };
};

// ---------- Starting ----------

export async function debugFile(path: string) {
  await start(basename(path), () => api.debugFile(path));
}
export async function debugConfig(c: RunConfig) {
  await start(c.name, async () => (await api.runResolve(c, true, true)).plan!);
}
export const restartDebug = async () => { const a = again; if (a) { await stop(a.browser); await a.run(); } };

/** A program and a web page can be debugged at once; starting one leaves the other alone. */
function starting(title: string, browser: boolean, run: () => Promise<void>) {
  again = { run, browser };
  titles[browser ? 'browser' : 'program'] = title;
  const first = !daps.length;
  if (first) Object.assign(state, { threads: [], thread: null, frames: [], frame: null, reason: '' });
  state.running = true;
  retitle();
  if (first) onStart.forEach((f) => f());
  notify();
}
const retitle = () => { state.title = [titles.program, titles.browser].filter(Boolean).join(' + '); };
/** Nothing is left of one of the two. */
function over(browser: boolean) {
  titles[browser ? 'browser' : 'program'] = '';
  retitle();
  if (daps.length) notify(); else ended();
}
function failed(browser: boolean) {
  daps.filter((d) => d.browser === browser).forEach((d) => d.close());
  daps = daps.filter((d) => d.browser !== browser);
  over(browser);
}

async function start(title: string, getPlan: () => Promise<DebugPlan>) {
  const plan = await getPlan();
  if (plan.install) {
    const tool = plan.install;
    toast('Para depurar este lenguaje falta una herramienta.', 'info', { label: 'Instalar', run: () => hooks.install(tool) });
    return;
  }
  await stop(false);
  await saveAll();
  if (plan.build && (await runAndWait(`Compilar ${title}`, plan.build, plan.cwd)) !== 0) throw new Error('No se ha podido compilar. Mira los errores en el terminal');
  if (plan.cargo) plan.launch.program = await api.debugCargo(plan.cwd, plan.cargo);
  starting(title, false, () => start(title, getPlan));
  try {
    if (plan.adapter === 'java') {
      const { port, launch } = await javaLaunch(plan.launch);
      await begin({ port }, 'java', 'launch', launch);
    } else await begin({ adapter: plan.adapter }, plan.adapter, 'launch', plan.launch);
  } catch (e) {
    failed(false);
    throw e;
  }
}

interface JavaMain { mainClass: string; projectName?: string; filePath?: string }

/** Class path and main class, as the language server understands the project. */
export async function javaMain(file: string) {
  const java = await clientFor('java');
  if (!java) throw new Error('El servidor de Java aún no está en marcha. Abre el archivo y espera a que cargue');
  await java.request('java/buildWorkspace', false).catch(() => {});
  const mains = await java.run<JavaMain[]>('vscode.java.resolveMainClass', monaco.Uri.file(project.root).toString());
  const fsPath = monaco.Uri.file(file).fsPath;
  const main = mains.find((m) => m.filePath && monaco.Uri.file(m.filePath).fsPath === fsPath) ?? mains[0];
  if (!main) throw new Error('No se encuentra ninguna clase con un método main');
  const [modulePaths, classPaths] = await java.run<[string[], string[]]>('vscode.java.resolveClasspath', main.mainClass, main.projectName ?? '');
  return { java, main, modulePaths, classPaths };
}

async function javaLaunch({ file, ...given }: Json) {
  const { java, main, modulePaths, classPaths } = await javaMain(file);
  const port = Number(await java.run('vscode.java.startDebugSession'));
  return { port, launch: { type: 'java', name: main.mainClass, request: 'launch', mainClass: main.mainClass, projectName: main.projectName, modulePaths, classPaths, cwd: project.root, console: 'integratedTerminal', ...given } };
}

export async function attach(kind: 'python' | 'node' | 'java', host: string, port: number) {
  await stop(false);
  starting(`${host}:${port}`, false, () => attach(kind, host, port));
  try {
    if (kind === 'java') {
      const java = await clientFor('java');
      if (!java) throw new Error('Abre antes un archivo Java y espera a que cargue el servidor de lenguaje');
      await begin({ port: Number(await java.run('vscode.java.startDebugSession')) }, 'java', 'attach', { type: 'java', request: 'attach', hostName: host, port });
    } else if (kind === 'python') await begin({ host, port }, 'python', 'attach', { justMyCode: false }); // debugpy already listens there
    else await begin({ adapter: 'node' }, 'node', 'attach', { type: 'pwa-node', request: 'attach', name: 'Node', address: host, port, cwd: project.root, skipFiles: ['<node_internals>/**'] });
  } catch (e) {
    failed(false);
    throw e;
  }
}

/** Debugs the pages of a site open in the browser of the IDE. `folder` is where their code is. */
export async function attachBrowser(port: number, folder: string, url: string) {
  const site = new URL(url);
  const title = site.host || 'página';
  await stop(true);
  await saveAll();
  starting(title, true, () => attachBrowser(port, folder, url));
  try {
    await begin({ adapter: 'node' }, 'chrome', 'attach', {
      type: 'pwa-chrome', request: 'attach', name: title, address: '127.0.0.1', port, webRoot: folder, cwd: folder, sourceMaps: true, smartStep: true,
      // Other windows of the IDE may have pages of other projects in the same browser.
      urlFilter: `${site.protocol}//${site.host}/*`,
      skipFiles: ['**/node_modules/**', '**/@vite/**', '**/@react-refresh', 'chrome-extension:**'],
    });
    notify();
  } catch (e) {
    failed(true);
    throw e;
  }
}
export const browserAttached = () => daps.some((d) => d.browser);
export const detachBrowser = () => stop(true);

async function begin(where: { adapter: string } | { port: number; host?: string }, type: string, request: string, args: Json, parent?: Dap) {
  const dap = await Dap.open(where);
  dap.port ||= parent?.port ?? 0;
  dap.browser = type === 'chrome';
  dap.attached = parent?.attached ?? request === 'attach';
  daps.push(dap);
  dap.onClose = () => {
    daps = daps.filter((d) => d !== dap);
    state.threads = state.threads.filter((t) => t.dap !== dap);
    if (state.dap === dap) resumed(dap);
    if (!daps.some((d) => d.browser === dap.browser)) over(dap.browser);
  };
  dap.onRequest = async (command, a) => {
    if (command === 'runInTerminal') {
      await startProgram(titles.program, a.args, a.cwd, a.env ?? {});
      return {};
    }
    if (command === 'startDebugging') {
      // Node: each process or worker is debugged over its own connection.
      begin({ port: dap.port }, type, a.request, a.configuration, dap).catch((e: Error) => print(`${e.message}\n`, 'stderr'));
      return {};
    }
    throw new Error(`Unsupported: ${command}`);
  };
  const ready = new Promise<void>((resolve) => {
    dap.onEvent = (event, body) => { if (event === 'initialized') resolve(); else onEvent(dap, event, body); };
  });
  dap.caps = await dap.request('initialize', {
    clientID: 'ai-ide', clientName: 'AI IDE', adapterID: type, locale: language, linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path',
    supportsRunInTerminalRequest: true, supportsStartDebuggingRequest: true, supportsVariableType: true, supportsMemoryReferences: false,
  });
  // Some adapters only answer the launch once the configuration is done.
  const launched = dap.request(request, args);
  const failed = launched.then(() => new Promise<never>(() => {}));
  await Promise.race([ready, failed]);
  await Promise.all([...new Set(breakpoints().map((b) => b.uri))].map((uri) => sendBreakpoints(dap, uri)));
  await sendFilters(dap);
  if (dap.caps.supportsConfigurationDoneRequest) await dap.request('configurationDone');
  await launched;
}

const answers = new WeakMap<Breakpoint, Map<Dap, Json>>();
async function sendBreakpoints(dap: Dap, uri: string) {
  const sent = muted ? [] : breakpoints().filter((b) => b.uri === uri && b.enabled);
  const all = temporary?.uri === uri ? [...sent, temporary] : sent;
  try {
    const r = await dap.request('setBreakpoints', {
      source: sourceOf(uri), lines: all.map((b) => b.line), sourceModified: false,
      breakpoints: all.map((b) => ({ line: b.line, condition: b.condition, hitCondition: b.hits, logMessage: b.log })),
    });
    // With two debuggers, the one that does not know this file must not make it look wrong.
    setVerdicts(uri, sent, sent.map((b, i) => {
      const said = answers.get(b) ?? new Map<Dap, Json>();
      answers.set(b, said.set(dap, r.breakpoints[i] ?? {}));
      return [...said].find(([d, a]) => a.verified && daps.includes(d))?.[1] ?? r.breakpoints[i];
    }));
  } catch { /* adapters reject files of other languages */ }
}
onBreakpoints.push((uris) => { for (const d of daps) for (const u of uris) void sendBreakpoints(d, u); });

async function sendFilters(dap: Dap) {
  const offered = dap.caps.exceptionBreakpointFilters ?? [];
  if (!offered.length) return;
  exceptionFilters = offered;
  const chosen = chosenFilters();
  const filters = exceptionFilters.filter((f) => (chosen ? chosen.includes(f.filter) : f.default)).map((f) => f.filter);
  await dap.request('setExceptionBreakpoints', { filters }).catch(() => {});
}
export function chooseFilters(filters: string[]) {
  localStorage.setItem('ai-ide.exceptions', JSON.stringify(filters));
  daps.forEach((d) => void sendFilters(d));
}

// ---------- Events ----------

function onEvent(dap: Dap, event: string, b: Json) {
  switch (event) {
    case 'output':
      if (b.category !== 'telemetry') print(b.output ?? '', b.category ?? 'console', dap, b.variablesReference);
      break;
    case 'stopped': stopped(dap, b).catch(() => { /* it ended meanwhile */ }); break;
    case 'continued':
      // js-debug can step for ever through Node's own code when no code of the user is left to return to.
      if (++lostSteps > 20) dap.request('continue', { threadId: b.threadId }).catch(() => {});
      resumed(dap);
      break;
    case 'breakpoint':
      if (b.breakpoint?.verified && b.breakpoint.source) {
        const found = setVerified(sourceUri(b.breakpoint.source), b.breakpoint.line);
        if (found) answers.get(found)?.set(dap, b.breakpoint);
      }
      break;
    case 'thread':
      if (b.reason === 'exited') { state.threads = state.threads.filter((t) => t.dap !== dap || t.id !== b.threadId); notify(); }
      break;
    case 'exited': print(`Proceso terminado con código ${b.exitCode}\n`, b.exitCode ? 'stderr' : 'console'); break;
    case 'terminated': dap.request('disconnect', {}).catch(() => {}).finally(() => dap.close()); break;
  }
}

const REASONS: Record<string, string> = {
  breakpoint: 'Punto de interrupción', step: 'Paso', pause: 'En pausa', exception: 'Excepción', entry: 'Inicio', 'function breakpoint': 'Punto de interrupción', goto: 'Salto',
};

async function stopped(dap: Dap, b: Json) {
  lostSteps = 0;
  if (temporary) {
    const { uri } = temporary;
    temporary = null;
    void sendBreakpoints(dap, uri);
  }
  const { threads } = await dap.request('threads');
  state.threads = [
    ...state.threads.filter((t) => t.dap !== dap),
    ...threads.map((t: Json) => ({ id: t.id, name: t.name, dap, stopped: b.allThreadsStopped || t.id === b.threadId || !!state.threads.find((x) => x.dap === dap && x.id === t.id)?.stopped })),
  ];
  state.reason = REASONS[b.reason] ?? b.description ?? b.reason;
  if (b.reason === 'exception') {
    const info = dap.caps.supportsExceptionInfoRequest ? await dap.request('exceptionInfo', { threadId: b.threadId }).catch(() => null) : null;
    const text = [info?.exceptionId, info?.description ?? b.text].filter(Boolean).join(': ');
    state.reason = text || state.reason;
    print(`${state.reason}\n`, 'stderr');
  }
  const thread = state.threads.find((t) => t.dap === dap && t.id === b.threadId) ?? state.threads.find((t) => t.dap === dap);
  if (thread) await selectThread(thread);
}

export async function selectThread(t: Thread) {
  state.thread = t;
  state.dap = t.dap;
  const { stackFrames } = t.stopped ? await t.dap.request('stackTrace', { threadId: t.id, startFrame: 0, levels: 100 }) : { stackFrames: [] };
  state.frames = stackFrames.map((f: Json) => ({ id: f.id, name: f.name, line: f.line, column: f.column, uri: sourceUri(f.source), place: f.source ? `${basename(f.source.name ?? f.source.path ?? '')}:${f.line}` : '' }));
  // Prefer the user's code to the library that happened to stop.
  const own = state.frames.find((f) => f.uri?.startsWith(monaco.Uri.file(project.root).toString()));
  await selectFrame(state.reason === REASONS.pause || state.threads.length > 1 ? own ?? state.frames[0] : state.frames[0]);
}

export async function selectFrame(f: Frame | undefined) {
  state.frame = f ?? null;
  notify();
  if (f?.uri) await openUri(f.uri, new monaco.Range(f.line, f.column || 1, f.line, f.column || 1)).catch((e: Error) => print(`${e.message}\n`, 'stderr'));
  drawLine();
}

function resumed(dap: Dap) {
  for (const t of state.threads) if (t.dap === dap) t.stopped = false;
  if (state.dap === dap) Object.assign(state, { frames: [], frame: null, reason: '' });
  drawLine();
  notify();
}

function ended() {
  daps.forEach((d) => d.close());
  daps = [];
  Object.assign(titles, { program: '', browser: '' });
  temporary = null;
  Object.assign(state, { running: false, dap: null, threads: [], thread: null, frames: [], frame: null, reason: '' });
  clearVerdicts();
  drawLine();
  notify();
}

// ---------- Control ----------

/** Times the program went on by itself since the last command or stop. */
let lostSteps = 0;

async function step(command: string) {
  const { dap, thread } = state;
  if (!dap || !thread || !state.frame) return;
  lostSteps = 0;
  resumed(dap);
  await dap.request(command, { threadId: thread.id });
}
export const resume = () => step('continue');
export const stepOver = () => step('next');
export const stepInto = () => step('stepIn');
export const stepOut = () => step('stepOut');

export async function pause() {
  for (const dap of daps) {
    const { threads } = await dap.request('threads').catch(() => ({ threads: [] }));
    if (threads.length) return dap.request('pause', { threadId: threads[0].id });
  }
}

export async function runToCursor() {
  const doc = activeDoc();
  const p = activeEditor().getPosition();
  if (!state.dap || !doc || !p) return;
  temporary = { uri: doc.uri, line: p.lineNumber, enabled: true };
  await sendBreakpoints(state.dap, doc.uri);
  await resume();
}

/** Stops everything, or only the web page, or only what is not. */
export async function stop(browser?: boolean) {
  const all = daps.filter((d) => browser === undefined || d.browser === browser);
  if (!all.length) return;
  const limit = new Promise((r) => setTimeout(r, 1500));
  await Promise.race([limit, Promise.all(all.map((d) => d.request('disconnect', { terminateDebuggee: !d.attached }).catch(() => {})))]);
  if (browser === undefined) ended(); else failed(browser);
}

export async function showCurrent() { if (state.frame) await selectFrame(state.frame); }

// ---------- Values ----------

export interface Value { name: string; value: string; type?: string; ref: number; evaluateName?: string; parent?: number }
const toValue = (parent?: number) => (v: Json): Value => ({ name: v.name, value: v.value, type: v.type, ref: v.variablesReference ?? 0, evaluateName: v.evaluateName, parent });

export async function scopes(): Promise<{ name: string; ref: number; expensive: boolean }[]> {
  if (!state.dap || !state.frame) return [];
  const { scopes } = await state.dap.request('scopes', { frameId: state.frame.id });
  return scopes.map((s: Json) => ({ name: s.name, ref: s.variablesReference, expensive: !!s.expensive }));
}
export async function children(ref: number, dap = state.dap): Promise<Value[]> {
  if (!dap) return [];
  const { variables } = await dap.request('variables', { variablesReference: ref });
  return variables.map(toValue(ref));
}
export async function evaluate(expression: string, context: 'repl' | 'watch' | 'hover' = 'repl'): Promise<Value> {
  if (!state.dap) throw new Error('No hay ningún programa en depuración');
  // For gdb and lldb "repl" means their own commands, where `r + n` would run the program again.
  // As in VS Code, `-exec` in front gives access to them.
  if (context === 'repl' && /^(gdb|lldb)$/.test(state.dap.adapter)) {
    const command = /^-exec\s+(.*)/s.exec(expression)?.[1];
    if (command) expression = command; else context = 'watch';
  }
  const r = await state.dap.request('evaluate', { expression, context, frameId: state.frame?.id });
  return { name: expression, value: r.result, type: r.type, ref: r.variablesReference ?? 0, evaluateName: expression };
}
export const canSet = (v: Value) => v.parent !== undefined && !!state.dap?.caps.supportsSetVariable;
export async function setValue(v: Value, value: string) {
  await state.dap!.request('setVariable', { variablesReference: v.parent, name: v.name, value });
  notify();
}
export interface Suggestion { label: string; text: string; type?: string; detail?: string; sort?: string }
/** What can go at this column (from 1) of a line of code. */
export async function complete(text: string, column: number): Promise<Suggestion[]> {
  if (!state.dap || !state.frame) return [];
  if (state.dap.caps.supportsCompletionsRequest) {
    const { targets } = await state.dap.request('completions', { frameId: state.frame.id, text, column });
    if (targets.length) return targets.map((t: Json) => {
      const [, label, detail] = /^(.*?) : (.+)$/.exec(t.label) ?? ['', t.label, t.detail]; // Java writes `size() : int`
      return { label, text: t.text ?? label, type: t.type, detail, sort: t.sortText };
    });
  }
  // Without help from the debugger: the variables in view, or what is inside the value before the dot.
  const owner = /([\w$][\w$.[\]]*)(?:\.|->)[\w$]*$/.exec(text.slice(0, column - 1))?.[1];
  let refs: number[];
  if (owner) refs = [(await evaluate(owner, 'hover')).ref];
  else refs = (await scopes()).filter((s) => !s.expensive).map((s) => s.ref);
  const found = (await Promise.all(refs.filter(Boolean).map((r) => children(r)))).flat().filter((v) => /^[\w$]+$/.test(v.name));
  return found.map((v) => ({ label: v.name, text: v.name, type: owner ? 'field' : 'variable', detail: v.type }));
}

/** The language of the code where the program stopped, which is that of what is evaluated there. */
export function frameLanguage(): { id: string; name: string } {
  const uri = state.frame?.uri;
  const known = monaco.languages.getLanguages();
  let id = 'plaintext';
  if (uri) {
    const file = monaco.Uri.parse(uri).path.toLowerCase();
    id = getDoc(uri)?.model.getLanguageId() ?? known.find((l) => l.extensions?.some((e) => file.endsWith(e)))?.id ?? id;
  }
  // The code inside a .vue, .svelte or .html file, or in one with no known extension, is still JavaScript.
  if (state.dap && (state.dap.browser || state.dap.adapter === 'node') && !/^(java|type)script/.test(id)) id = 'typescript';
  return { id, name: id === 'plaintext' ? '' : known.find((l) => l.id === id)?.aliases?.[0] ?? id };
}

// ---------- In the editor ----------

const marks = new Map<monaco.editor.ICodeEditor, monaco.editor.IEditorDecorationsCollection>();
let inline: { uri: string; values: Map<number, string> } | null = null;

export function setInlineValues(values: Map<number, string> | null) {
  inline = values && state.frame?.uri ? { uri: state.frame.uri, values } : null;
  drawLine();
}

function drawLine() {
  const f = state.frame;
  if (!f) inline = null;
  for (const editor of codeEditors()) {
    const uri = editor.getModel()?.uri.toString();
    const list: monaco.editor.IModelDeltaDecoration[] = [];
    if (f && uri === f.uri) {
      list.push({ range: new monaco.Range(f.line, 1, f.line, 1), options: { isWholeLine: true, className: 'exec-line', glyphMarginClassName: 'exec-arrow', zIndex: 10 } });
      if (inline?.uri === uri) {
        for (const [line, content] of inline.values) {
          const end = editor.getModel()!.getLineMaxColumn(line);
          list.push({ range: new monaco.Range(line, end, line, end), options: { after: { content: `   ${content}`, inlineClassName: 'inline-value' }, showIfCollapsed: true } });
        }
      }
    }
    const old = marks.get(editor);
    if (old) old.set(list);
    else marks.set(editor, editor.createDecorationsCollection(list));
  }
}

monaco.languages.registerHoverProvider('*', {
  provideHover: async (model, position) => {
    if (!state.frame || model.uri.toString() !== state.frame.uri) return null;
    const word = model.getWordAtPosition(position);
    if (!word) return null;
    // Include what comes before: `a.b.c` rather than `c`.
    const before = /[\w$.]*$/.exec(model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1))![0];
    try {
      const v = await evaluate(before + word.word, 'hover');
      return { range: new monaco.Range(position.lineNumber, word.startColumn - before.length, position.lineNumber, word.endColumn), contents: [{ value: `\`\`\`${model.getLanguageId()}\n${before + word.word} = ${v.value.slice(0, 2000)}\n\`\`\`` }] };
    } catch { return null; }
  },
});
