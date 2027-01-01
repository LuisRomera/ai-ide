/** Takes files back to the last commit, after choosing which ones in a list. */
import { api, basename, Change, dirname } from './api';
import { checkDisk, getDoc, reload, saveAll, uriOf } from './docs';
import { dialog, fileIcon, h, MenuItem, toast } from './dom';
import { git, gitHooks } from './git';
import { pathsMoved } from './tabs';

export const STATUS: Record<Change['status'], string> = { A: 'Añadido', M: 'Modificado', D: 'Borrado', R: 'Movido', '?': 'Sin seguimiento', U: 'En conflicto' };
const MOST = 1000;
const under = (c: Change, path: string) => c.path === path || c.from === path || c.path.startsWith(`${path}/`);
const changesIn = (paths: string[]) => git.changes.filter((c) => paths.some((p) => under(c, p)));

/** With `paths`, those files or folders come ticked; without them, all that Git follows. */
export async function rollback(paths?: string[]) {
  await saveAll();
  await gitHooks.refresh();
  const changes = [...git.changes];
  if (!changes.length) return toast('No hay cambios desde el último commit.');
  const picked = new Set((paths ? changesIn(paths) : changes.filter((c) => c.status !== '?')).map((c) => c.path));
  const isNew = (c: Change) => c.status === '?' || c.status === 'A';
  const hasNew = changes.some(isNew);
  // Asking for it on new files alone can only mean deleting them.
  const erase = h('input', { type: 'checkbox', checked: !!picked.size && changes.every((c) => !picked.has(c.path) || c.status === '?'), onchange: () => draw() });
  const list = h('div', { class: 'changes rollback-list' });
  const shown = () => changes.filter((c) => erase.checked || c.status !== '?');
  const chosen = () => shown().filter((c) => picked.has(c.path));
  const all = h('input', { type: 'checkbox', onchange: () => {
    for (const c of shown()) if (all.checked) picked.add(c.path); else picked.delete(c.path);
    draw();
  } });
  const count = h('span', {});
  const tally = () => {
    const [n, of] = [chosen().length, shown().length];
    all.checked = !!of && n === of;
    all.indeterminate = n > 0 && n < of;
    count.textContent = `${n} de ${of} seleccionados`;
  };
  const draw = () => {
    const rows = shown();
    list.replaceChildren(...rows.slice(0, MOST).map((c) => h('label', { class: 'row', 'data-git': c.status, title: c.from ? `${c.from} → ${c.path}` : c.path },
      h('input', { type: 'checkbox', checked: picked.has(c.path), onchange: (e: Event) => { if ((e.target as HTMLInputElement).checked) picked.add(c.path); else picked.delete(c.path); tally(); } }),
      fileIcon(c.path), h('span', { class: 'name' }, basename(c.path)), h('span', { class: 'dir' }, dirname(c.path)), h('span', { class: 'spacer' }), h('span', { class: 'muted' }, STATUS[c.status]))));
    if (rows.length > MOST) list.append(h('p', { class: 'hint' }, `… y ${rows.length - MOST} archivos más`));
    if (!rows.length) list.append(h('p', { class: 'hint' }, 'Solo hay archivos nuevos. Marca la casilla de abajo para borrarlos.'));
    tally();
  };
  draw();
  setTimeout(() => list.querySelector('input:checked')?.scrollIntoView({ block: 'nearest' }));
  let done: Change[] = [];
  const ok = await dialog({
    title: 'Rollback', ok: 'Rollback', danger: true, wide: true,
    body: [
      h('p', {}, 'Los archivos elegidos volverán a como estaban en el último commit.'),
      h('label', { class: 'row head' }, all, count), list,
      ...(hasNew ? [h('label', { class: 'check' }, erase, 'Borrar también los archivos nuevos elegidos (van a la papelera)')] : []),
      h('p', { class: 'muted' }, 'Lo que se quita queda en el historial local de cada archivo, o en la papelera si es muy grande o no es texto.'),
    ],
    submit: async () => {
      done = chosen();
      if (!done.length) throw new Error('Elige al menos un archivo.');
      try { await api.gitDo('rollback', { paths: done.map((c) => c.path), erase: erase.checked }); } finally { await settle(done, erase.checked); }
    },
  });
  if (ok) toast(done.length === 1 ? `Rollback hecho: ${done[0].path}` : `Rollback hecho en ${done.length} archivos.`);
}

/** What is open shows what is on disk now. */
async function settle(done: Change[], erased: boolean) {
  const gone = done.filter((c) => c.status === 'R' || (erased && (c.status === '?' || c.status === 'A'))).map((c) => c.path);
  const exists = async (p: string) => api.read(p).then(() => true, () => false);
  for (const p of gone) if (getDoc(uriOf(p)) && !(await exists(p))) await pathsMoved(p, null);
  for (const p of done.flatMap((c) => (c.from ? [c.path, c.from] : [c.path]))) {
    const doc = getDoc(uriOf(p));
    if (doc) await reload(doc).catch(() => checkDisk(new Set([dirname(p)])));
  }
  await gitHooks.refresh();
}

/** For the menu of files and folders; nothing if they have no changes. */
export const rollbackItem = (...paths: string[]): MenuItem[] => (changesIn(paths).length ? [{ label: 'Rollback…', run: () => rollback(paths) }] : []);
export const hasChanges = (path?: string | null) => (path ? changesIn([path]).length : git.changes.length) > 0;
