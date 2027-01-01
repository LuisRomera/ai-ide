import { isSqlFile, runSqlFile } from './database';
import { api, basename, dirname, joinPath, RunConfig } from './api';
import { commandButton } from './commands';
import { openBrowser } from './browser';
import { absolute, saveAll } from './docs';
import { attach, debugConfig, debugFile, javaMain } from './debug';
import { ask, attempt, h, icon, menuUnder, toast } from './dom';
import { hooks } from './lsp';
import { editRuns, runType } from './runconfig';
import { activePath, onActive } from './tabs';
import { closeRun, isRunning, onRunning, printed, runAndWait, runCommand, stopCommand } from './terminal';
import { $s } from './i18n';

const CURRENT = 'Archivo actual';
let configs: RunConfig[] = [];
let chosen = CURRENT;
let storage = '';

const label = h('span', { class: 'name' }, CURRENT);
const picker = h('button', { class: 'picker', title: 'Qué ejecutar', onclick: () => attempt(choose) }, label, icon('down'));
const runButton = commandButton('run', 'Ejecutar', 'run', () => attempt(run));
const debugButton = commandButton('debug', 'Depurar', 'debug', () => attempt(debug));
const stopButton = commandButton('stop', 'Detener', 'stop', () => attempt(stopCommand));
runButton.classList.add('run');
stopButton.classList.add('stop');
export const runBar = h('div', { class: 'run-bar' }, picker, runButton, debugButton, stopButton);

function refresh() {
  label.textContent = chosen;
  runButton.disabled = debugButton.disabled = chosen === CURRENT && !activePath();
  stopButton.disabled = !isRunning();
}
onActive.push(refresh);
onRunning.push(refresh);

export async function loadRun(root: string) {
  storage = `ai-ide.run:${root}`;
  configs = (await api.runnable('')).project;
  const saved = localStorage.getItem(storage);
  chosen = configs.some((c) => c.name === saved) ? saved! : CURRENT;
  refresh();
}

function pick(name: string) {
  chosen = name;
  localStorage.setItem(storage, name);
  refresh();
}

export const canRun = () => chosen !== CURRENT || !!activePath();

async function choose() {
  configs = (await api.runnable('')).project;
  const item = (c: RunConfig) => ({ label: c.name, key: c.missing ? `falta ${c.missing}` : undefined, run: () => pick(c.name) });
  const custom = configs.filter((c) => c.kind === 'custom');
  const detected = configs.filter((c) => c.kind === 'project');
  menuUnder(picker, [
    { label: CURRENT, run: () => pick(CURRENT) },
    ...(custom.length ? [null, ...custom.map(item)] : []),
    ...(detected.length ? [null, ...detected.map(item)] : []),
    null,
    { label: 'Editar configuraciones…', run: () => edit() }, { label: 'Configurar el proyecto con IA…', run: editWithAi },
  ]);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts a configuration, with the debugger or without it. */
async function start(given: RunConfig, debugging = false): Promise<void> {
  const type = await runType(given.type);
  const { config: c } = await api.runResolve(given, debugging);
  if (c.problem) return toast(`«${c.name}»: ${$s(c.problem)}.`, 'error', c.kind === 'custom' ? { label: 'Editar', run: () => edit() } : undefined);
  if (c.missing) {
    const tool = { java: 'jdk' }[c.missing];
    return toast(`Para ejecutar «${c.name}» hace falta ${c.missing}, que no está instalado en la máquina donde se ejecuta el IDE.`, 'error', tool ? { label: 'Instalar', run: () => hooks.install(tool) } : undefined);
  }
  if (debugging && type?.debug === 'none') return toast(`${type.name} no se puede depurar desde el IDE. Puedes ejecutarlo.`, 'error');
  if (type?.debug === 'each') return startAll(c, debugging);
  await saveAll();
  if (c.type === 'web') return page(c.url!, debugging);
  if (c.before && (await runAndWait(`Antes de ${c.name}`, c.before, c.cwd)) !== 0) throw new Error('No se ha ejecutado, porque el comando previo ha fallado. Mira el terminal');

  // The page is opened when the program is ready, so an earlier run must not be taken for it.
  const web = debugging && (type?.debug === 'browser' || type?.debug === 'both');
  const url = c.url && (c.open || web) ? new URL(c.url) : null;
  let taken = false;
  if (url) {
    const again = closeRun(c.name);
    const port = Number(url.port || 80);
    taken = await api.listening(port);
    for (let i = 0; again && taken && i < 15; i++) { await wait(200); taken = await api.listening(port); }
  }

  const file = c.values.script ? joinPath(c.cwd, c.values.script) : '';
  if (!debugging || type?.debug === 'browser') {
    if (file.endsWith('.java') && ['java', 'file'].includes(c.type) && (await usesJavaBuild())) await runJava(c.name, file, c.values.args, c.values.vm, c.cwd, c.vars);
    else await runCommand(c.name, c.command, c.cwd, c.vars);
  } else if (type?.debug === 'java') {
    await runCommand(c.name, c.command, c.cwd, c.vars);
    const port = await until(c.name, async (text) => Number(/Listening for transport dt_socket at address: (?:\S+:)?(\d+)/.exec(text)?.[1]));
    if (!port) return;
    await attach('java', '127.0.0.1', port);
  } else await debugConfig(given);

  if (!url) return;
  const ready = await until(c.name, async (text) => {
    // These servers take another port when theirs is busy, and say which.
    const said = type?.group === 'Frontend' ? /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)/.exec(text) : null;
    if (said) { url.port = said[1]; url.protocol = said[0].split('//')[0]; }
    else if (taken) return false;
    return api.listening(Number(url.port || 80));
  });
  if (ready) await page(url.href, web);
}

/** Waits for a program to get to some point; gives nothing if it ends before or never does. */
async function until<T>(title: string, test: (text: string) => Promise<T>): Promise<T | null> {
  for (let i = 0; i < 1500; i++) {
    const out = printed(title);
    const found = out && (await test(out.text));
    if (found) return found;
    // Under a debugger, the terminal takes a moment to appear.
    if (out ? !out.running : i > 100) return null;
    await wait(200);
  }
  return null;
}

async function page(url: string, debugging: boolean) {
  const view = await openBrowser(url);
  if (view && debugging) await view.debugAt(url);
}

/** Only one program can have the debugger, besides a page. */
async function startAll(c: RunConfig, debugging: boolean) {
  const all = (await api.runnable('')).project;
  const names = c.values.list.split('\n');
  const gone = names.filter((n) => !all.some((x) => x.name === n));
  if (gone.length) toast(`«${c.name}» incluye configuraciones que ya no existen: ${gone.join(', ')}.`, 'error');
  let program = false, web = false;
  for (const x of all.filter((x) => names.includes(x.name) && x.type !== 'compound')) {
    const how = (await runType(x.type))?.debug;
    const page = how === 'browser' || how === 'both';
    const debug = debugging && how !== 'none' && (page ? !web : !program) && !(how === 'both' && program);
    if (debug) { web ||= page; program ||= how !== 'browser'; }
    // Each goes on its own, but in order: the terminals would mix otherwise.
    const started = start(x, debug).catch((e: Error) => toast(`«${x.name}»: ${e.message}`, 'error'));
    await Promise.race([started, wait(1500)]);
  }
}

export async function runFile(path: string) {
  if (isSqlFile(path)) return runSqlFile(path);
  const { file } = await api.runnable(path);
  if (!file) {
    toast('No sé cómo ejecutar este tipo de archivo. Crea una configuración con el comando.', 'error');
    return;
  }
  await start(path.endsWith('.java') && (await usesJavaBuild()) ? { ...file, type: 'java', values: { script: path }, cwd: '' } : file);
}

/** A Java class of a Maven or Gradle project needs its dependencies. */
async function runJava(title: string, path: string, args = '', vm = '', cwd = '', env: Record<string, string> = {}) {
  const { main, classPaths, modulePaths } = await javaMain(absolute(path));
  const all = [...modulePaths, ...classPaths];
  const classes = all.join(all.some((p) => p.includes('\\')) ? ';' : ':');
  // In a variable: it may be longer than a command can be on Windows.
  await runCommand(title, `java ${vm} ${main.mainClass.split('/').pop()} ${args}`.replace(/ +/g, ' ').trim(), cwd, { ...env, CLASSPATH: classes });
}
const usesJavaBuild = async () => configs.some((c) => /^(mvn|gradle|sh \.\/(mvnw|gradlew)|mvnw|gradlew)/.test(c.command));

/** Runs the current file with arguments, and keeps it as a configuration. */
export async function runWithArguments() {
  const path = activePath();
  if (!path) return;
  const { file } = await api.runnable(path);
  if (!file) return runFile(path);
  await ask(`Ejecutar ${file.name} con argumentos`, 'Argumentos', '', async (args) => {
    const c: RunConfig = { ...file, name: `${file.name} ${args}`, type: 'file', values: { script: basename(path), args }, cwd: dirname(path), kind: 'custom' };
    const saved = (await api.runnable('')).project.filter((x) => x.kind === 'custom' && x.name !== c.name);
    await api.saveRun([c, ...saved]);
    configs = (await api.runnable('')).project;
    pick(c.name);
    void start(c);
  }, 'Ejecutar');
}

export async function debug() {
  if (chosen === CURRENT) {
    const path = activePath();
    if (path) await (isSqlFile(path) ? runFile(path) : debugFile(path));
    return;
  }
  const c = (await api.runnable('')).project.find((x) => x.name === chosen);
  if (c) await start(c, true);
}

export async function run() {
  if (chosen === CURRENT) {
    const path = activePath();
    if (path) await runFile(path);
    return;
  }
  configs = (await api.runnable('')).project;
  const c = configs.find((x) => x.name === chosen);
  if (c) await start(c);
  else pick(CURRENT);
}

/** For the agents: starts one by its name, and says how it has begun. */
export async function runNamed(name: string) {
  configs = (await api.runnable('')).project;
  const c = configs.find((x) => x.name === name);
  if (!c) throw new Error(`There is no configuration named ${name}`);
  await Promise.race([start(c), wait(5000)]);
  const out = printed(name);
  return out ? { terminal: out.id, running: out.running, output: out.text.trim().slice(-10_000) } : 'It has no terminal. If it could not start, the IDE has told the user why';
}

export const editWithAi = () => edit(true);
export async function edit(ask = false) {
  configs = (await api.runnable('')).project;
  const before = configs.filter((c) => c.kind === 'custom').map((c) => c.name);
  const saved = await editRuns(configs, chosen, ask);
  if (!saved) return;
  configs = (await api.runnable('')).project;
  const added = saved.filter((c) => !before.includes(c.name)).at(-1);
  if (added) pick(added.name);
  else if (!configs.some((c) => c.name === chosen)) pick(CURRENT);
}
