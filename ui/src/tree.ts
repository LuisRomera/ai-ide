import { api, basename, dirname, Entry, GitStatus, joinPath, project } from './api';
import { absolute, uriOf } from './docs';
import { ask, attempt, confirm, copy, fileIcon, h, icon, iconButton, menu, MenuItem } from './dom';
import { isLibrary, forgetLibraries, libraryUri, listLibrary, ROOT } from './libraries';
import { hooks as lspHooks } from './lsp';
import { askNewFile } from './newfile';
import { activePath, openDiff, openBeside, openFile, openUri, pathsMoved } from './tabs';

const children = new Map<string, Entry[]>();
const expanded = new Set<string>();
let selected = '';
let status = new Map<string, string>();
let dirtyDirs = new Set<string>();

const rows = h('div', { class: 'tree', role: 'tree', tabindex: '0', 'aria-label': 'Archivos del proyecto' });
const title = h('span', { class: 'panel-title' }, 'Proyecto');
export const treePanel = h('section', { class: 'panel' },
  h('header', {}, title,
    iconButton('plus', 'Nuevo archivo', () => newFile(target())),
    iconButton('search', 'Mostrar el archivo abierto', () => attempt(revealActive)),
    iconButton('refresh', 'Actualizar', () => attempt(() => { forgetLibraries(); return refreshDirs([...children.keys()]); })),
    iconButton('minus', 'Contraer todo', () => { expanded.clear(); expanded.add(''); render(); watched(); })),
  rows);

let watched = () => {};
let runFile: (path: string) => unknown = () => {};
let debugFile: (path: string) => unknown = () => {};
let openTerminal: (cwd: string) => unknown = () => {};
let extra: (path: string) => (MenuItem | null)[] = () => [];
export function setupTree(hooks: { watched: () => void; runFile: typeof runFile; debugFile: typeof debugFile; openTerminal: typeof openTerminal; extra: typeof extra }) {
  ({ watched, runFile, debugFile, openTerminal, extra } = hooks);
}

export const visibleDirs = () => [...expanded].filter((d) => !isLibrary(d));

export async function loadTree() {
  title.textContent = project.name;
  title.title = project.root;
  expanded.add('');
  await refreshDirs(['']);
}

/** Re-reads folders that are loaded and draws the tree once. */
export async function refreshDirs(dirs: Iterable<string>) {
  await Promise.all([...dirs].filter((d) => expanded.has(d) || children.has(d)).map(async (d) => {
    try { children.set(d, d === '' ? [...await api.tree(''), ROOT] : isLibrary(d) ? await listLibrary(d) : await api.tree(d)); } catch {
      children.delete(d);
      if (d) expanded.delete(d);
    }
  }));
  render();
}

export function setGit(git: GitStatus) {
  status = new Map(git.changes.map((c) => [c.path, c.status]));
  dirtyDirs = new Set();
  for (const c of git.changes) for (let d = dirname(c.path); d; d = dirname(d)) dirtyDirs.add(d);
  render();
}

/** Entries on screen by path; library paths do not nest like real ones. */
const owner = new Map<string, Entry>();

function visible(dir = '', depth = 0, out: { e: Entry; depth: number }[] = []) {
  for (const e of children.get(dir) ?? []) {
    owner.set(e.path, e);
    out.push({ e, depth });
    if (e.dir && expanded.has(e.path)) visible(e.path, depth + 1, out);
  }
  return out;
}

const ROW = 24;
let list: { e: Entry; depth: number }[] = [];
const spacer = h('div', { class: 'tree-rows' });
rows.append(spacer);

/** Recomputes the visible list; call after anything changes. */
function render() {
  owner.clear();
  list = visible();
  spacer.style.height = `${list.length * ROW}px`;
  draw();
}

/** Draws only the rows on screen, so the size of the project does not matter. */
function draw() {
  const first = Math.max(0, Math.floor(rows.scrollTop / ROW) - 5);
  const count = Math.ceil(rows.clientHeight / ROW) + 10;
  spacer.replaceChildren(...list.slice(first, first + count).map(({ e, depth }, i) => {
    const git = e.dir ? (dirtyDirs.has(e.path) ? 'M' : '') : status.get(e.path) ?? '';
    return h('div', {
      class: `row${e.path === selected ? ' selected' : ''}`, role: 'treeitem', style: `top:${(first + i) * ROW}px;padding-left:${8 + depth * 14}px`,
      'aria-level': depth + 1, 'aria-selected': e.path === selected, 'aria-expanded': e.dir ? expanded.has(e.path) : undefined,
      'aria-posinset': first + i + 1, 'aria-setsize': list.length, 'data-path': e.path, 'data-git': git || undefined, title: e.name,
    }, h('span', { class: `twist${expanded.has(e.path) ? ' open' : ''}` }, e.dir ? icon('chevron') : null),
      e.path === ROOT.path ? icon('library') : e.dir ? icon('folder') : fileIcon(e.name), h('span', { class: 'name' }, e.name));
  }));
}
let frame = 0;
const redraw = () => { frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); };
rows.addEventListener('scroll', redraw, { passive: true });
new ResizeObserver(redraw).observe(rows);

const entry = (path: string) => owner.get(path) ?? children.get(dirname(path))?.find((e) => e.path === path);
const target = () => (isLibrary(selected) ? '' : entry(selected)?.dir ? selected : dirname(selected));

function select(path: string) {
  selected = path;
  const top = list.findIndex((r) => r.e.path === path) * ROW;
  if (top >= 0 && top < rows.scrollTop) rows.scrollTop = top;
  else if (top + ROW > rows.scrollTop + rows.clientHeight) rows.scrollTop = top + ROW - rows.clientHeight;
  draw();
}

async function toggle(path: string, open = !expanded.has(path)) {
  if (open) {
    expanded.add(path);
    await refreshDirs([path]);
  } else {
    expanded.delete(path);
    render();
  }
  watched();
}

async function reveal(path: string) {
  const parents: string[] = [];
  for (let d = dirname(path); d; d = dirname(d)) parents.unshift(d);
  const missing = parents.filter((d) => !expanded.has(d));
  missing.forEach((d) => expanded.add(d));
  await refreshDirs(missing);
  select(path);
  if (missing.length) watched();
}
export async function revealActive() {
  const p = activePath();
  if (p) await reveal(p);
}

export function newFile(dir: string) {
  attempt(() => askNewFile(dir, async (name, content) => {
    const path = joinPath(dir, name);
    await api.createFile(path);
    if (content) await api.write(path, content, null);
    await reveal(path);
    await refreshDirs([dir, dirname(path)]);
    await openFile(path);
  }));
}

export function newDir(dir: string) {
  attempt(() => ask('Nueva carpeta', dir ? `Nombre, dentro de ${dir}` : 'Nombre', '', async (name) => {
    await api.createDir(joinPath(dir, name));
    await refreshDirs([dir]);
    await reveal(joinPath(dir, name));
  }, 'Crear'));
}

async function move(path: string, to: string) {
  await api.rename(path, to);
  await pathsMoved(path, to);
  await refreshDirs(new Set([dirname(path), dirname(to)]));
}
lspHooks.moveFile = move;

export function rename(path: string) {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  attempt(() => ask('Cambiar nombre o mover', 'Ruta dentro del proyecto', path, async (to) => {
    if (to === path) return;
    await move(path, to);
    await reveal(to);
  }, 'Cambiar', dot > 0 ? path.length - name.length + dot : undefined));
}

export function remove(path: string) {
  attempt(async () => {
    if (!(await confirm('Mover a la papelera', `Se moverá ${path} a la papelera de la máquina donde se ejecuta el IDE.`, 'Mover a la papelera'))) return;
    await api.remove(path);
    await pathsMoved(path, null);
    await refreshDirs([dirname(path)]);
  });
}

function open(path: string) {
  attempt(() => (entry(path)?.dir ? toggle(path) : isLibrary(path) ? openUri(libraryUri(path)) : openFile(path)));
}

function context(path: string, x: number, y: number) {
  const beside = (uri: string): MenuItem[] => [
    { label: 'Abrir a la derecha', key: 'Mayús+Intro', run: () => openBeside(uri, 'row') }, { label: 'Abrir abajo', run: () => openBeside(uri, 'column') }];
  if (isLibrary(path)) {
    if (!entry(path)?.dir) menu(x, y, beside(libraryUri(path)));
    return;
  }
  const e = path ? entry(path) : undefined;
  const dir = !e ? '' : e.dir ? path : dirname(path);
  const git = status.get(path);
  const items: (MenuItem | null)[] = [
    { label: 'Nuevo archivo…', run: () => newFile(dir) },
    { label: 'Nueva carpeta…', run: () => newDir(dir) },
  ];
  if (e && !e.dir) {
    items.unshift(...beside(uriOf(path)), null);
    items.push(null, { label: `Ejecutar ${e.name}`, run: () => runFile(path) }, { label: `Depurar ${e.name}`, run: () => debugFile(path) });
    if (git && git !== '?' && git !== 'D') items.push({ label: 'Ver cambios', run: () => openDiff(path) });
  }
  if (e) items.push(...extra(path));
  items.push({ label: 'Abrir terminal aquí', run: () => openTerminal(dir) }, null,
    { label: 'Copiar ruta absoluta', run: () => copy(e ? absolute(path) : project.root) });
  if (e) {
    items.push(
      { label: 'Copiar ruta relativa', run: () => copy(path) }, null,
      { label: 'Cambiar nombre…', key: 'F2', run: () => rename(path) },
      { label: 'Mover a la papelera…', key: 'Supr', run: () => remove(path), danger: true });
  }
  menu(x, y, items);
}

const pathAt = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>('[data-path]')?.dataset.path;

rows.addEventListener('click', (e) => {
  const path = pathAt(e);
  if (path === undefined) return;
  selected = path;
  open(path);
  if (!entry(path)?.dir) draw();
});
rows.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const path = pathAt(e) ?? '';
  select(path);
  context(path, e.clientX, e.clientY);
});
rows.addEventListener('keydown', (e) => {
  const at = list.findIndex((r) => r.e.path === selected);
  const row = list[at]?.e;
  const go = (i: number) => { const r = list[Math.max(0, Math.min(list.length - 1, i))]; if (r) select(r.e.path); };
  switch (e.key) {
    case 'ArrowDown': go(at + 1); break;
    case 'ArrowUp': go(at - 1); break;
    case 'Home': go(0); break;
    case 'End': go(list.length - 1); break;
    case 'ArrowRight': if (row?.dir && !expanded.has(row.path)) attempt(() => toggle(row.path)); else go(at + 1); break;
    case 'ArrowLeft': if (row?.dir && expanded.has(row.path)) attempt(() => toggle(row.path)); else { const up = list.slice(0, Math.max(at, 0)).reverse().find((r) => r.depth < (list[at]?.depth ?? 0)); if (up) select(up.e.path); } break;
    case 'Enter': if (row && !row.dir && e.shiftKey) attempt(() => openBeside(isLibrary(row.path) ? libraryUri(row.path) : uriOf(row.path), 'row')); else if (row) open(row.path); break;
    case 'F2': if (row && !isLibrary(row.path)) rename(row.path); break;
    case 'Delete': if (row && !isLibrary(row.path)) remove(row.path); break;
    default: return;
  }
  e.preventDefault();
  e.stopPropagation();
});
