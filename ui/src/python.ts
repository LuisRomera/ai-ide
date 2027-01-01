import { api, basename, dirname, project, PythonEnv } from './api';
import { attempt, dialog, h, toast } from './dom';
import { forgetLibraries } from './libraries';
import { restart } from './lsp';
import { activeDoc, onActive } from './tabs';
import { openTerminal, runAndWait } from './terminal';

/** `.venv`, or what is after the last folder of an interpreter. */
const nameOf = (e: PythonEnv) => (e.kind === 'system' ? 'sistema' : basename(e.value.replaceAll('\\', '/')));
const kinds = { venv: 'Entorno virtual', conda: 'Conda', system: 'Intérprete' };

// ---------- Status bar ----------

export const pythonStatus = h('button', { title: 'Entorno de Python', hidden: true, onclick: () => attempt(() => chooseEnv(pythonStatus.dataset.folder)) });
let shown = '';
async function draw(force = false) {
  const d = activeDoc();
  const path = d?.model.getLanguageId() === 'python' && !d.external ? d.path : '';
  pythonStatus.hidden = !path;
  const dir = `${project.root}:${dirname(path)}`;
  if (!path || (!force && dir === shown)) return;
  shown = dir;
  const { env, folder } = await api.pythonCurrent(path);
  if (dir !== shown) return;
  pythonStatus.textContent = env ? `Python ${env.version} (${nameOf(env)})` : 'Sin Python';
  pythonStatus.title = env ? `${env.exe}\nHaz clic para cambiar el entorno` : 'Elegir el entorno de Python';
  pythonStatus.dataset.folder = folder;
  const told = `ai-ide.no-venv:${project.root}:${folder}`;
  if (env?.kind !== 'system' || localStorage.getItem(told)) return;
  const needs = (await api.python()).folders.find((f) => f.path === folder)?.requirements;
  if (!needs) return;
  localStorage.setItem(told, '1');
  toast(`${folder || project.name} tiene ${needs}, pero no un entorno de Python propio.`, 'info', { label: 'Crear entorno', run: () => createEnv(folder) });
}
onActive.push(() => void draw().catch(() => {}));

function changed() {
  forgetLibraries();
  restart();
  void draw(true).catch(() => {});
}

// ---------- Choosing ----------

export async function chooseEnv(folder = '') {
  const { settings, envs, folders } = await api.python();
  const picked: Record<string, string> = { ...settings.pythons, '': settings.python };
  const list = h('div', { class: 'envs', role: 'radiogroup', 'aria-label': 'Entornos' });
  const other = h('input', { class: 'mono', 'aria-label': 'Otra ruta', spellcheck: 'false', placeholder: 'Carpeta del entorno o ruta del intérprete', oninput: () => { picked[folder] = other.value.trim(); mark(); } });
  const plain = h('input', { type: 'checkbox', checked: !settings.plain_terminal });
  const option = (value: string, name: string, detail: string, path: string) => {
    const radio = h('input', { type: 'radio', name: 'env', value, onchange: () => { picked[folder] = value; other.value = ''; } });
    return h('label', {}, radio, h('span', { class: 'name' }, name), h('span', { class: 'dir' }, detail), h('span', { class: 'dir mono' }, h('bdi', {}, path)));
  };
  const mark = () => { for (const r of list.querySelectorAll('input')) r.checked = r.value === (picked[folder] ?? ''); };
  const show = () => {
    list.replaceChildren(option('', 'Automático', folder ? 'El .venv de esta carpeta o, si no tiene, el del proyecto' : 'El .venv del proyecto, el único que haya en sus carpetas o, si no hay, el del sistema', ''),
      ...envs.map((e) => option(e.value, e.kind === 'system' ? `Python ${e.version}` : nameOf(e), e.kind === 'system' ? kinds.system : `${kinds[e.kind]}, Python ${e.version}`, e.value)));
    const value = picked[folder] ?? '';
    other.value = envs.some((e) => e.value === value) ? '' : value;
    mark();
  };
  const where = h('select', { 'aria-label': 'Carpeta', onchange: () => { folder = where.value; show(); } }, ...folders.map((f) => h('option', { value: f.path }, f.path || 'Todo el proyecto')));
  if (!folders.some((f) => f.path === folder)) folder = '';
  where.value = folder;
  show();
  let make = false;
  const create = h('button', { type: 'button', onclick: () => { make = true; create.closest('dialog')!.close(); } }, 'Crear un entorno nuevo…');
  const ok = await dialog({
    title: 'Entorno de Python', ok: 'Guardar', size: 'wide',
    body: [folders.length > 1 ? h('label', { class: 'env-folder' }, 'Para', where) : null, list, h('label', {}, 'Otra ruta', other),
      h('label', { class: 'check env-terminal' }, plain, 'Abrir los terminales dentro del entorno'), create],
    submit: () => {
      const { '': python, ...rest } = picked;
      return api.saveProjectSettings({ python, pythons: Object.fromEntries(Object.entries(rest).filter(([, v]) => v)), plain_terminal: !plain.checked });
    },
  });
  if (make) return createEnv(folder);
  if (ok) {
    changed();
    toast('Entorno guardado. Los terminales que ya estaban abiertos no cambian.', 'info', { label: 'Abrir terminal', run: () => openTerminal(folder) });
  }
}

/** Keeps the environment of a folder, without asking. */
export async function useEnv(folder: string, value: string) {
  const { settings } = await api.python();
  await api.saveProjectSettings({ ...settings, ...(folder ? { pythons: { ...settings.pythons, [folder]: value } } : { python: value }) });
  changed();
}

// ---------- Creating ----------

export async function createEnv(folder = '') {
  const { envs, folders } = await api.python();
  const where = h('select', {}, ...folders.map((f) => h('option', { value: f.path }, f.path || 'Carpeta del proyecto')));
  where.value = folder;
  const name = h('input', { value: '.venv', class: 'mono', spellcheck: 'false' });
  const base = h('select', {}, ...envs.filter((e) => e.kind === 'system').map((e) => h('option', { value: e.exe }, `Python ${e.version}  (${e.exe})`)));
  const install = h('input', { type: 'checkbox', checked: true });
  const text = h('span', {});
  const row = h('label', { class: 'check env-terminal' }, install, text);
  const show = () => {
    const needs = folders.find((f) => f.path === where.value)?.requirements;
    row.hidden = !needs;
    text.textContent = `Instalar lo que pide ${needs}`;
  };
  where.addEventListener('change', show);
  show();
  if (!base.options.length) throw new Error('No se encuentra Python en la máquina donde se ejecuta el IDE. Instálalo antes de crear un entorno');
  let command = '';
  const ok = await dialog({
    title: 'Crear un entorno de Python', ok: 'Crear', size: 'wide',
    body: [folders.length > 1 ? h('label', {}, 'Dentro de', where) : null, h('label', {}, 'Nombre de la carpeta', name), h('label', {}, 'Versión de Python', base), row],
    submit: async () => { command = await api.createPython(where.value, name.value, base.value, install.checked && !row.hidden); },
  });
  if (!ok) return;
  const inside = where.value;
  const made = await runAndWait('Crear entorno de Python', command, inside);
  // The environment may be there even if some package could not be installed.
  const value = [inside, name.value.trim()].filter(Boolean).join('/');
  const all = await api.python();
  if (!all.envs.some((e) => e.value === value)) throw new Error('No se ha podido crear el entorno. Mira el terminal');
  const { settings } = all;
  if (inside) settings.pythons = { ...settings.pythons, [inside]: value }; else settings.python = value;
  await api.saveProjectSettings(settings);
  changed();
  if (made === 0) { toast(`Entorno ${value} creado.`); await openTerminal(inside); } else toast('El entorno está creado, pero no se han podido instalar los paquetes. Mira el terminal.', 'error');
}
