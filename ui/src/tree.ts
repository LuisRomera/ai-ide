import { api, basename, dirname, Entry, GitStatus, joinPath, project } from './api';
import { absolute, uriOf } from './docs';
import { ask, attempt, confirm, copy, fileIcon, h, icon, iconButton, menu, MenuItem } from './dom';
import { isLibrary, forgetLibraries, libraryUri, listLibrary, ROOT } from './libraries';
import { keyIs, keyText } from './commands';
import { hooks as lspHooks } from './lsp';
import { askNewFile } from './newfile';
import { activePath, openDiff, openBeside, openFile, openUri, pathsMoved } from './tabs';
import { canPaste, copyInto, dropped, isCut, keep, keepFromMenu, moveInto, outermost, paste, pickInto, setupTransfer, TYPE, uploadInto } from './transfer';

const children = new Map<string, Entry[]>();
const expanded = new Set<string>();
let selected = '';
/** With Ctrl or Shift, more than one. It has the selected one too. */
let marked = new Set<string>();
let status = new Map<string, string>();
let dirtyDirs = new Set<string>();

const rows = h('div', { class: 'tree', role: 'tree', 'aria-multiselectable': 'true', tabindex: '0', 'aria-label': 'Archivos del proyecto' });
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
/** The folder that something is being dragged over. */
let over: string | null = null;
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

const drawn = new Map<string, HTMLElement>();
/** Draws only the rows on screen, so the size of the project does not matter. Those that stay are
 *  not made again: one of them may be being dragged. */
function draw() {
  const first = Math.max(0, Math.floor(rows.scrollTop / ROW) - 5);
  const count = Math.ceil(rows.clientHeight / ROW) + 10;
  const stale = new Set(drawn.keys());
  let next = spacer.firstElementChild;
  list.slice(first, first + count).forEach(({ e, depth }, i) => {
    const git = e.dir ? (dirtyDirs.has(e.path) ? 'M' : '') : status.get(e.path) ?? '';
    const open = expanded.has(e.path);
    const on = marked.has(e.path) || e.path === selected;
    const key = JSON.stringify([e.path, e.name, e.dir, depth, open, git]);
    stale.delete(key);
    let row = drawn.get(key);
    if (!row) {
      row = h('div', {
        class: 'row', role: 'treeitem', style: `padding-left:${8 + depth * 14}px`, draggable: String(!isLibrary(e.path)) as 'true',
        'aria-level': depth + 1, 'aria-expanded': e.dir ? open : undefined, 'data-path': e.path, 'data-git': git || undefined, title: e.name,
      }, h('span', { class: `twist${open ? ' open' : ''}` }, e.dir ? icon('chevron') : null),
        e.path === ROOT.path ? icon('library') : e.dir ? icon('folder') : fileIcon(e.name), h('span', { class: 'name' }, e.name));
      drawn.set(key, row);
    }
    row.style.top = `${(first + i) * ROW}px`;
    row.classList.toggle('selected', on);
    row.classList.toggle('cut', isCut(e.path));
    row.classList.toggle('drop', !!e.path && e.path === over);
    row.ariaSelected = String(on);
    row.ariaPosInSet = String(first + i + 1);
    row.ariaSetSize = String(list.length);
    if (row === next) next = next.nextElementSibling;
    else spacer.insertBefore(row, next);
  });
  for (const key of stale) { drawn.get(key)!.remove(); drawn.delete(key); }
}
let frame = 0;
const redraw = () => { frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); };
rows.addEventListener('scroll', redraw, { passive: true });
new ResizeObserver(redraw).observe(rows);

const entry = (path: string) => owner.get(path) ?? children.get(dirname(path))?.find((e) => e.path === path);
const target = () => (isLibrary(selected) ? '' : entry(selected)?.dir ? selected : dirname(selected));

function select(path: string, more = false) {
  selected = path;
  if (!more) marked = new Set(path ? [path] : []);
  const top = list.findIndex((r) => r.e.path === path) * ROW;
  if (top >= 0 && top < rows.scrollTop) rows.scrollTop = top;
  else if (top + ROW > rows.scrollTop + rows.clientHeight) rows.scrollTop = top + ROW - rows.clientHeight;
  draw();
}

/** Those chosen, or the one given if it is not among them. */
export const chosen = (path = selected) => (marked.has(path) ? [...marked] : [path]).filter((p) => p && !isLibrary(p));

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
setupTransfer({
  move, refresh: refreshDirs,
  show: async (paths) => { await reveal(paths[0]); marked = new Set(paths); draw(); },
});

export function rename(path: string) {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  attempt(() => ask('Cambiar nombre o mover', 'Ruta dentro del proyecto', path, async (to) => {
    if (to === path) return;
    await move(path, to);
    await reveal(to);
  }, 'Cambiar', dot > 0 ? path.length - name.length + dot : undefined));
}

export function remove(...paths: string[]) {
  attempt(async () => {
    const all = outermost(paths);
    if (!(await confirm('Mover a la papelera', `Se ${all.length > 1 ? 'moverán' : 'moverá'} ${all.length > 4 ? `${all.length} elementos` : all.join(', ')} a la papelera de la máquina donde se ejecuta el IDE.`, 'Mover a la papelera'))) return;
    try {
      for (const path of all) {
        await api.remove(path);
        await pathsMoved(path, null);
      }
    } finally { await refreshDirs(new Set(all.map(dirname))); }
  });
}

function open(path: string) {
  attempt(() => (entry(path)?.dir ? toggle(path) : isLibrary(path) ? openUri(libraryUri(path)) : openFile(path)));
}

function context(path: string, x: number, y: number) {
  const beside = (uri: string): MenuItem[] => [
    { label: 'Abrir a la derecha', key: keyText('tree-beside'), run: () => openBeside(uri, 'row') }, { label: 'Abrir abajo', run: () => openBeside(uri, 'column') }];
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
    items.push(null, { label: `Ejecutar ${e.name}`, run: () => runFile(path) }, ...(/\.(sql|ddl|dml|pgsql)$/i.test(path) ? [] : [{ label: `Depurar ${e.name}`, run: () => debugFile(path) }]));
    if (git && git !== '?' && git !== 'D') items.push({ label: 'Ver cambios', run: () => openDiff(path) });
  }
  items.push(null);
  if (e) items.push({ label: 'Cortar', key: keyText('cut'), run: () => take(path, true) }, { label: 'Copiar', key: keyText('copy'), run: () => take(path, false) });
  items.push({ label: 'Pegar', key: keyText('paste'), disabled: !canPaste(), run: () => paste(dir) }, { label: 'Subir archivos…', run: () => pickInto(dir) }, null);
  if (e) items.push(...extra(path));
  items.push({ label: 'Abrir terminal aquí', run: () => openTerminal(dir) }, null,
    { label: 'Copiar ruta absoluta', run: () => copy(e ? absolute(path) : project.root) });
  if (e) {
    items.push(
      { label: 'Copiar ruta relativa', run: () => copy(path) }, null,
      { label: 'Cambiar nombre…', key: keyText('tree-rename'), run: () => rename(path) },
      { label: 'Mover a la papelera…', key: keyText('list-delete'), run: () => remove(...chosen(path)), danger: true });
  }
  menu(x, y, items.filter((i, n) => i || items[n - 1]));
}

const pathAt = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>('[data-path]')?.dataset.path;

rows.addEventListener('click', (e) => {
  const path = pathAt(e);
  if (path === undefined) return;
  if ((e.ctrlKey || e.metaKey || e.shiftKey) && !isLibrary(path)) {
    if (e.shiftKey) {
      const [a, b] = [selected, path].map((p) => list.findIndex((r) => r.e.path === p)).sort((x, y) => x - y);
      list.slice(Math.max(a, 0), b + 1).forEach((r) => { if (!isLibrary(r.e.path)) marked.add(r.e.path); });
    } else if (marked.has(path) && marked.size > 1) {
      marked.delete(path);
      if (selected === path) selected = [...marked].at(-1)!;
      return draw();
    } else marked.add(path);
    return select(path, true);
  }
  selected = path;
  marked = new Set([path]);
  open(path);
  if (!entry(path)?.dir) draw();
});
rows.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const path = pathAt(e) ?? '';
  select(path, marked.has(path));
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
    default:
      if (keyIs(e, 'tree-beside') && row && !row.dir) attempt(() => openBeside(isLibrary(row.path) ? libraryUri(row.path) : uriOf(row.path), 'row'));
      else if (keyIs(e, 'list-open')) { if (row) open(row.path); }
      else if (keyIs(e, 'tree-rename')) { if (row && !isLibrary(row.path)) rename(row.path); }
      else if (keyIs(e, 'list-delete')) { if (row && !isLibrary(row.path)) remove(...chosen()); }
      else if (keyIs(e, 'list-menu')) { const b = rows.querySelector('[aria-selected="true"]')?.getBoundingClientRect(); if (row && b) context(row.path, b.left + 40, b.bottom); }
      else return;
  }
  e.preventDefault();
  e.stopPropagation();
});

// ---------- Copy, paste and drag ----------

const take = async (path: string, cut: boolean) => { await keepFromMenu(chosen(path), cut); draw(); };
// The browser tells the page, wherever the text selected last is, and not what has the focus.
const here = () => document.activeElement === rows;
export const focused = here;
export const pasteHere = async () => { await paste(target()); draw(); };
for (const type of ['copy', 'cut'] as const) document.addEventListener(type, (e) => {
  const paths = chosen();
  if (!here() || !paths.length) return;
  e.clipboardData!.setData('text/plain', keep(paths, type === 'cut'));
  e.preventDefault();
  draw();
});
document.addEventListener('paste', (e) => {
  if (!here()) return;
  const data = e.clipboardData!;
  const files = data.files.length ? dropped(data) : null;
  const text = data.getData('text/plain');
  e.preventDefault();
  attempt(async () => { if (files) await uploadInto(await files, target()); else await paste(target(), text); draw(); });
});

const isMac = /Mac/.test(navigator.platform);
const copies = (e: DragEvent) => (isMac ? e.altKey : e.ctrlKey);
rows.addEventListener('dragstart', (e) => {
  const path = pathAt(e);
  if (path === undefined || isLibrary(path)) return e.preventDefault();
  if (!marked.has(path)) select(path);
  const paths = outermost(chosen(path));
  e.dataTransfer!.setData(TYPE, JSON.stringify({ root: project.root, paths }));
  e.dataTransfer!.effectAllowed = 'copyMove';
  if (paths.length > 1) {
    const badge = h('div', { class: 'drag-badge' }, `${paths.length} elementos`);
    document.body.append(badge);
    e.dataTransfer!.setDragImage(badge, -8, -8);
    setTimeout(() => badge.remove());
  }
});
let waiting = 0;
function hover(dir: string | null) {
  if (dir === over) return;
  over = dir;
  clearTimeout(waiting);
  rows.classList.toggle('drop', dir === '');
  // Staying on a closed folder opens it.
  if (dir && !expanded.has(dir)) waiting = window.setTimeout(() => attempt(() => toggle(dir, true)), 700);
  draw();
}
/** Where it would be left, or null if it cannot be. */
function place(e: DragEvent): string | null {
  const path = pathAt(e) ?? '';
  return isLibrary(path) ? null : !path || entry(path)?.dir ? path : dirname(path);
}
rows.addEventListener('dragover', (e) => {
  const types = e.dataTransfer!.types;
  const files = types.includes('Files');
  if (!files && !types.includes(TYPE)) return;
  const dir = place(e);
  hover(dir);
  if (dir === null) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = files || copies(e) ? 'copy' : 'move';
  // The list follows when near its ends.
  const box = rows.getBoundingClientRect();
  if (e.clientY < box.top + 24) rows.scrollTop -= 8; else if (e.clientY > box.bottom - 24) rows.scrollTop += 8;
});
rows.addEventListener('dragleave', (e) => { if (!rows.contains(e.relatedTarget as Node | null)) hover(null); });
window.addEventListener('dragend', () => hover(null));
rows.addEventListener('drop', (e) => {
  const dir = place(e);
  const own = e.dataTransfer!.getData(TYPE);
  const files = own ? null : dropped(e.dataTransfer!);
  hover(null);
  if (dir === null) return;
  e.preventDefault();
  attempt(async () => {
    if (files) return uploadInto(await files, dir);
    const from = JSON.parse(own) as { root: string; paths: string[] };
    if (from.root !== project.root || copies(e)) await copyInto(from.paths, dir, from.root);
    else await moveInto(from.paths, dir);
  });
});
