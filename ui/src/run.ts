import { api, RunConfig } from './api';
import { absolute, saveAll } from './docs';
import { debugConfig, debugFile, javaMain } from './debug';
import { ask, attempt, dialog, h, icon, iconButton, menuUnder, toast } from './dom';
import { hooks } from './lsp';
import { activePath, onActive } from './tabs';
import { isRunning, onRunning, runCommand, startProgram, stopCommand } from './terminal';

const CURRENT = 'Archivo actual';
let configs: RunConfig[] = [];
let chosen = CURRENT;
let storage = '';

const label = h('span', { class: 'name' }, CURRENT);
const picker = h('button', { class: 'picker', title: 'Qué ejecutar', onclick: () => attempt(choose) }, label, icon('down'));
const runButton = iconButton('run', 'Ejecutar (Mayús+F10)', () => attempt(run));
const debugButton = iconButton('debug', 'Depurar (Mayús+F9)', () => attempt(debug));
const stopButton = iconButton('stop', 'Detener (Ctrl+F2)', () => attempt(stopCommand));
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
    { label: 'Editar configuraciones…', run: edit },
  ]);
}

async function start(c: RunConfig) {
  if (c.missing) {
    const tool = { java: 'jdk', kotlinc: '', rustc: '' }[c.missing];
    toast(`Para ejecutar «${c.name}» hace falta ${c.missing}, que no está instalado en la máquina donde se ejecuta el IDE.`, 'error', tool ? { label: 'Instalar', run: () => hooks.install(tool) } : undefined);
    return;
  }
  await saveAll();
  await runCommand(c.name, c.command, c.cwd);
}

export async function runFile(path: string) {
  const { file } = await api.runnable(path);
  if (!file) {
    toast('No sé cómo ejecutar este tipo de archivo. Crea una configuración con el comando.', 'error');
    return;
  }
  // A Java class of a Maven or Gradle project needs its dependencies.
  if (path.endsWith('.java') && !file.missing && (await usesJavaBuild())) {
    await saveAll();
    const { main, classPaths, modulePaths } = await javaMain(absolute(path));
    const all = [...modulePaths, ...classPaths];
    await startProgram(file.name, ['java', '-cp', all.join(all.some((p) => p.includes('\\')) ? ';' : ':'), main.mainClass.split('/').pop()!], '');
    return;
  }
  await start(file);
}
const usesJavaBuild = async () => configs.some((c) => /^(mvn|gradle|sh \.\/(mvnw|gradlew)|mvnw|gradlew)/.test(c.command));

/** Runs the current file with arguments, and keeps it as a configuration. */
export async function runWithArguments() {
  const path = activePath();
  if (!path) return;
  const { file } = await api.runnable(path);
  if (!file) return runFile(path);
  await ask(`Ejecutar ${file.name} con argumentos`, 'Argumentos', '', async (args) => {
    const c: RunConfig = { name: `${file.name} ${args}`, command: `${file.command} ${args}`, cwd: file.cwd, kind: 'custom' };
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
    if (path) await debugFile(path);
    return;
  }
  const c = (await api.runnable('')).project.find((x) => x.name === chosen);
  if (c) await debugConfig(c);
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

export async function edit() {
  const list = h('div', { class: 'configs' });
  const add = (c?: RunConfig) => {
    const row = h('div', { class: 'config' },
      h('input', { value: c?.name ?? '', placeholder: 'Nombre', 'aria-label': 'Nombre' }),
      h('input', { value: c?.command ?? '', placeholder: 'Comando, p. ej. python3 app.py --debug', 'aria-label': 'Comando', class: 'mono', spellcheck: 'false' }),
      h('input', { value: c?.cwd ?? '', placeholder: 'Carpeta (raíz)', 'aria-label': 'Carpeta', class: 'mono', spellcheck: 'false' }),
      iconButton('close', 'Quitar', () => row.remove()));
    list.append(row);
    return row;
  };
  const custom = configs.filter((c) => c.kind === 'custom');
  custom.forEach(add);
  if (!custom.length) add();
  let saved: RunConfig[] = [];
  const ok = await dialog({
    title: 'Configuraciones de ejecución', ok: 'Guardar', wide: true,
    body: [h('p', {}, 'Se guardan en .ai-ide/run.json, dentro del proyecto.'), list,
      h('button', { type: 'button', onclick: () => add().querySelector('input')!.focus() }, 'Añadir configuración')],
    submit: () => {
      saved = [...list.children].map((r) => [...r.querySelectorAll('input')].map((i) => i.value.trim()))
        .filter(([name, command, cwd]) => name || command || cwd)
        .map(([name, command, cwd]) => {
          if (!name || !command) throw new Error('Cada configuración necesita nombre y comando');
          return { name, command, cwd: cwd.replace(/^\/+|\/+$/g, ''), kind: 'custom' as const };
        });
      return api.saveRun(saved);
    },
  });
  if (!ok) return;
  configs = (await api.runnable('')).project;
  const added = saved.find((c) => !custom.some((x) => x.name === c.name));
  if (added) pick(added.name);
  else if (!configs.some((c) => c.name === chosen)) pick(CURRENT);
}
