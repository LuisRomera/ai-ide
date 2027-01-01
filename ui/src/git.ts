import * as monaco from 'monaco-editor';
import { api, basename, dirname, GitStatus } from './api';
import { onDocChange, saveAll } from './docs';
import { ask, attempt, confirm, copy, dialog, fileIcon, h, iconButton, menu, MenuItem, toast } from './dom';
import { activeEditor, activePath, compareTexts, compareWithFile } from './tabs';
import { runCommand } from './terminal';
import { locale } from './i18n';

export const git: GitStatus = { repo: false, branch: '', head: '', upstream: null, ahead: 0, behind: 0, changes: [] };
/** Set by the commit panel, which owns the status. */
export const gitHooks = { refresh: async (): Promise<void> => {}, showLog: () => {}, /** After each look at the repository. */ changed: [] as (() => void)[] };

/** Runs something that changes the repository, then updates everything. */
async function change(...args: string[]) {
  await saveAll();
  try {
    const out = await api.gitRun(...args);
    if (out.trim()) toast(out.trim().split('\n').slice(-2).join('\n'));
  } finally {
    await gitHooks.refresh();
    if (!logPanel.hidden) await loadLog();
  }
}
const quote = (s: string) => (/^[\w./:@-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

// Network operations run in a terminal, so that passwords and SSH questions can be answered.
export const push = () => runCommand('git push', git.upstream ? 'git push' : 'git push -u origin HEAD', '');
export const pull = () => runCommand('git pull', 'git pull', '');
export const fetchAll = () => runCommand('git fetch', 'git fetch --all --prune', '');

export async function choose(title: string, label: string, options: string[], ok: string): Promise<string | null> {
  if (!options.length) { toast('No hay ninguno para elegir.'); return null; }
  const select = h('select', { size: Math.min(12, Math.max(2, options.length)), 'aria-label': label }, ...options.map((o, i) => h('option', { value: String(i), selected: i === 0 }, o)));
  return (await dialog({ title, ok, body: [h('label', {}, label, select)] })) ? options[Number(select.value)] : null;
}

const lines = (s: string) => s.split('\n').filter(Boolean);
const refs = async () => lines(await api.gitRun('for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags')).filter((r) => !r.endsWith('/HEAD') && r !== 'origin');

export async function switchBranch(branch: string, create = false) {
  await saveAll();
  await api.gitDo('switch', { branch, create });
  await gitHooks.refresh();
}
export const newBranch = (from = '') => ask('Nueva rama', `Nombre, a partir de ${from ? from.slice(0, 10) : git.branch}`, '', async (n) => {
  if (from) await change('switch', '-c', n, from);
  else await switchBranch(n, true);
}, 'Crear');

export async function merge() {
  const b = await choose('Fusionar', `Rama que quieres traer a ${git.branch}`, (await refs()).filter((r) => r !== git.branch), 'Fusionar');
  if (b) await change('merge', '--no-edit', b);
}
export async function rebase() {
  const b = await choose('Rebase', `Colocar los commits de ${git.branch} encima de`, (await refs()).filter((r) => r !== git.branch), 'Hacer rebase');
  if (b) await change('rebase', b);
}
export async function deleteBranch() {
  const b = await choose('Borrar rama', 'Rama local', (await api.gitDo<string[]>('branches')).filter((r) => r !== git.branch), 'Borrar');
  if (!b) return;
  try { await change('branch', '-d', b); } catch (e) {
    if (await confirm('La rama tiene commits sin fusionar', `${(e as Error).message}\n\nSi la borras, esos commits se perderán.`, 'Borrar de todos modos')) await change('branch', '-D', b);
  }
}
export const renameBranch = () => ask('Cambiar el nombre de la rama', 'Nombre', git.branch, (n) => change('branch', '-m', n), 'Cambiar');
export const operation = (what: '--continue' | '--abort') => async () => {
  // Only one of these can be in progress; ask git which one.
  const dir = (await api.gitRun('rev-parse', '--git-dir')).trim();
  const has = async (name: string) => api.gitRun('rev-parse', '--verify', '--quiet', name).then(() => true, () => false);
  const kind = (await has('MERGE_HEAD')) ? 'merge' : (await has('CHERRY_PICK_HEAD')) ? 'cherry-pick' : (await has('REVERT_HEAD')) ? 'revert' : dir ? 'rebase' : '';
  await change(kind, what);
};
export const stash = () => ask('Guardar cambios aparte (stash)', 'Descripción', '', (m) => change('stash', 'push', '--include-untracked', ...(m ? ['-m', m] : [])), 'Guardar', 0, true);
export async function unstash() {
  const s = await choose('Recuperar cambios guardados', 'Cambios guardados', lines(await api.gitRun('stash', 'list')), 'Recuperar');
  if (s) await change('stash', 'pop', s.split(':')[0]);
}
export const tag = (at = 'HEAD') => ask('Nueva etiqueta', 'Nombre', '', (n) => change('tag', n, at), 'Crear');
export async function remotes() {
  const now = (await api.gitRun('remote', '-v')).trim();
  await ask('Repositorio remoto', `URL de origin${now ? '' : ' (todavía no hay ninguno)'}`, /^origin\t(\S+)/m.exec(now)?.[1] ?? '', async (url) => {
    await api.gitRun('remote', /^origin\t/m.test(now) ? 'set-url' : 'add', 'origin', url);
    await gitHooks.refresh();
  }, 'Guardar');
}
export const clone = (parent: string) => ask('Clonar un repositorio', 'URL', '', (url) => { void runCommand('git clone', `cd ${quote(parent)} && git clone --progress -- ${quote(url)}`, ''); }, 'Clonar');

export async function compareWithBranch(path: string) {
  const b = await choose('Comparar con otra rama', `Comparar ${basename(path)} con`, await refs(), 'Comparar');
  if (b) await compareWithFile(path, b, await api.gitRun('show', `${b}:./${path}`).catch(() => ''));
}
export async function resolveWith(path: string, side: 'ours' | 'theirs') {
  if (!(await confirm('Resolver el conflicto', `Se usará solo la versión ${side === 'ours' ? 'de tu rama' : 'de la otra rama'} de ${path}, y se descartará la otra.`, 'Usar esta versión'))) return;
  await api.gitRun('checkout', `--${side}`, '--', path);
  await change('add', '--', path);
}

// ---------- Who changed each line ----------

const blamed = new WeakSet<monaco.editor.ITextModel>();
onDocChange.push((d) => { if (blamed.has(d.model) && d.dirty) unblame(); });
function unblame() {
  const e = activeEditor();
  const m = e.getModel();
  if (m) blamed.delete(m);
  e.updateOptions({ lineNumbers: 'on', lineNumbersMinChars: 5 });
}
export const isBlamed = () => { const m = activeEditor().getModel(); return !!m && blamed.has(m); };

export async function blame() {
  if (isBlamed()) return unblame();
  const path = activePath();
  if (!path) return;
  await saveAll();
  const out = await api.gitRun('blame', '--line-porcelain', '--', path);
  const notes: string[] = [];
  let author = '';
  let when = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('author ')) author = line.slice(7);
    else if (line.startsWith('author-time ')) when = new Date(Number(line.slice(12)) * 1000).toISOString().slice(0, 10);
    else if (line.startsWith('\t')) notes.push(author === 'Not Committed Yet' ? 'sin commit' : `${when} ${author.slice(0, 14)}`);
  }
  const editor = activeEditor();
  const model = editor.getModel()!;
  blamed.add(model);
  editor.updateOptions({ lineNumbersMinChars: 32, lineNumbers: (n) => `${(notes[n - 1] ?? '').padEnd(26)}${n}` });
  const off = editor.onDidChangeModel(() => { off.dispose(); blamed.delete(model); editor.updateOptions({ lineNumbers: 'on', lineNumbersMinChars: 5 }); });
}

// ---------- Log ----------

interface Commit { hash: string; parents: string[]; author: string; date: string; refs: string; subject: string }
let commits: Commit[] = [];
let filterPath = '';
let limit = 200;
let chosen = '';

const filter = h('input', { type: 'search', placeholder: 'Buscar en los mensajes', 'aria-label': 'Buscar en los mensajes', onchange: () => attempt(loadLog) });
const which = h('select', { 'aria-label': 'Rama', onchange: () => attempt(loadLog) });
const title = h('span', { class: 'dir' });
const list = h('div', { class: 'log', role: 'listbox', 'aria-label': 'Commits' });
const detail = h('div', { class: 'commit-detail' });
export const logPanel = h('div', { class: 'git-log' },
  h('div', { class: 'log-bar' }, which, filter, title, h('span', { class: 'spacer' }), iconButton('refresh', 'Actualizar', () => attempt(loadLog))),
  h('div', { class: 'log-body' }, list, detail));

export async function showLog(path = '') {
  filterPath = path;
  limit = 200;
  gitHooks.showLog();
  await loadLog();
}

/** Shows one commit in the history, wherever it is. */
export async function showCommitOf(hash: string) {
  await showLog();
  let c = commits.find((k) => k.hash === hash);
  if (!c) {
    const [parents, author, date, subject] = (await api.gitRun('show', '-s', '--date=format:%Y-%m-%d %H:%M', '--format=%P%x1f%an%x1f%ad%x1f%s', hash)).trim().split('\x1f');
    c = { hash, parents: parents.split(' ').filter(Boolean), author, date, refs: '', subject };
  }
  await showCommit(c);
  list.querySelector('.active')?.scrollIntoView({ block: 'center' });
}

export async function loadLog() {
  if (!git.repo) { list.replaceChildren(h('p', { class: 'hint' }, 'Este proyecto no usa Git.')); return; }
  const now = which.value || '--all';
  const names = await refs();
  which.replaceChildren(h('option', { value: '--all' }, 'Todas las ramas'), ...names.map((r) => h('option', { value: r }, r)));
  which.value = names.includes(now) ? now : '--all';
  title.textContent = filterPath ? `Historial de ${filterPath}` : '';
  const range = which.value === '--all' ? ['--exclude=refs/stash', '--all'] : [which.value];
  const out = await api.gitRun('log', `--max-count=${limit}`, '--date=format:%Y-%m-%d %H:%M', '--format=%H%x1f%P%x1f%an%x1f%ad%x1f%D%x1f%s', '--topo-order',
    ...(filter.value ? ['-i', `--grep=${filter.value}`] : []), ...range, '--', ...(filterPath ? [filterPath] : [])).catch(() => '');
  commits = lines(out).map((l) => {
    const [hash, parents, author, date, r, subject] = l.split('\x1f');
    return { hash, parents: parents.split(' ').filter(Boolean), author, date, refs: r, subject };
  });
  const linear = !!filterPath || !!filter.value;
  const graph = linear ? [] : lanes(commits);
  list.replaceChildren(...commits.map((c, i) => h('div', {
    class: `commit${c.hash === chosen ? ' active' : ''}`, role: 'option', tabindex: '0', 'data-hash': c.hash,
    onclick: () => attempt(() => showCommit(c)),
    onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') attempt(() => showCommit(c)); },
    oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu(e.clientX, e.clientY, commitMenu(c)); },
  }, graph[i] ?? null, ...c.refs.split(', ').filter(Boolean).map((r) => h('span', { class: `ref${r.startsWith('HEAD') ? ' head' : ''}` }, r.replace('HEAD -> ', ''))),
    h('span', { class: 'name' }, c.subject), h('span', { class: 'dir author' }, c.author), h('span', { class: 'dir date' }, c.date))));
  if (commits.length === limit) list.append(h('button', { onclick: () => { limit *= 3; attempt(loadLog); } }, 'Cargar más'));
  if (!commits.length) list.append(h('p', { class: 'hint' }, 'No hay commits.'));
}

const COLORS = ['accent', 'term-green', 'term-yellow', 'term-magenta', 'term-red', 'term-cyan', 'term-blue'].map((c) => `var(--${c})`);

/** Draws the branch lines: each lane waits for a commit; a commit hands its lane to its parents. */
function lanes(list: Commit[]): SVGSVGElement[] {
  const open: (string | null)[] = [];
  const W = 12, H = 24, MAX = 12;
  return list.map((c) => {
    let at = open.indexOf(c.hash);
    if (at < 0) { at = open.indexOf(null); if (at < 0) at = open.length; open[at] = c.hash; }
    const before = [...open];
    open.forEach((hash, i) => { if (hash === c.hash) open[i] = null; });
    const targets = c.parents.map((p, i) => {
      let lane = open.indexOf(p);
      if (lane < 0) { lane = i === 0 ? at : open.indexOf(null); if (lane < 0) lane = open.length; open[lane] = p; }
      return lane;
    });
    const x = (lane: number) => Math.min(lane, MAX) * W + 8;
    const parts: string[] = [];
    const line = (a: number, y1: number, b: number, y2: number, color: number) =>
      parts.push(`<path d="M${x(a)} ${y1}C${x(a)} ${(y1 + y2) / 2} ${x(b)} ${(y1 + y2) / 2} ${x(b)} ${y2}" stroke="${COLORS[color % COLORS.length]}"/>`);
    before.forEach((hash, i) => {
      if (hash === c.hash) line(i, 0, at, H / 2, i);
      else if (hash) line(i, 0, i, H, i);
    });
    targets.forEach((t) => line(at, H / 2, t, H, t));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'graph');
    svg.setAttribute('width', String(x(Math.max(before.length, open.length) - 1) + 8));
    svg.setAttribute('height', String(H));
    svg.innerHTML = `${parts.join('')}<circle cx="${x(at)}" cy="${H / 2}" r="3.5" fill="${COLORS[at % COLORS.length]}"/>`;
    while (open.length && open.at(-1) === null) open.pop();
    return svg;
  });
}

async function showCommit(c: Commit) {
  chosen = c.hash;
  for (const el of list.children) el.classList.toggle('active', (el as HTMLElement).dataset.hash === c.hash);
  const parent = c.parents[0];
  const [message, files] = await Promise.all([
    api.gitRun('show', '-s', '--format=%B', c.hash),
    // Against the empty tree for the first commit.
    api.gitRun('diff-tree', '-r', '-M', '--no-commit-id', '--name-status', '--relative', '--root', ...(parent ? [parent, c.hash] : [c.hash])),
  ]);
  if (chosen !== c.hash) return;
  detail.replaceChildren(
    h('p', { class: 'message' }, message.trim()), h('p', { class: 'muted' }, `${c.hash.slice(0, 10)} · ${c.author} · ${c.date}`),
    ...lines(files).map((l) => {
      const [status, a, b] = l.split('\t');
      const path = b ?? a;
      return h('button', { class: 'row link', 'data-git': status[0], title: path, onclick: () => attempt(async () => {
        const read = (rev: string | undefined, p: string) => (rev ? api.gitRun('show', `${rev}:./${p}`).catch(() => '') : Promise.resolve(''));
        const [before, after] = await Promise.all([read(parent, a), read(c.hash, path)]);
        compareTexts(path, c.hash.slice(0, 8), before, after);
      }) }, fileIcon(path), h('span', { class: 'name' }, basename(path)), h('span', { class: 'dir' }, dirname(path)));
    }));
}

function commitMenu(c: Commit): (MenuItem | null)[] {
  const short = c.hash.slice(0, 8);
  const reset = (mode: string, text: string) => async () => {
    if (await confirm(`Mover ${git.branch} a ${short}`, text, 'Mover la rama')) await change('reset', `--${mode}`, c.hash);
  };
  return [
    { label: 'Copiar identificador', run: () => copy(c.hash) },
    { label: 'Nueva rama desde aquí…', run: () => newBranch(c.hash) },
    { label: 'Nueva etiqueta aquí…', run: () => tag(c.hash) },
    { label: 'Ver el proyecto en este punto (checkout)', run: () => change('switch', '--detach', c.hash) },
    null,
    { label: 'Aplicar este commit aquí (cherry-pick)', run: () => change('cherry-pick', c.hash) },
    { label: 'Crear un commit que lo deshaga (revert)', run: () => change('revert', '--no-edit', c.hash) },
    { label: 'Mover la rama aquí (reset)', sub: () => [
      { label: 'Conservar los cambios preparados (soft)', run: reset('soft', 'Los commits posteriores dejan de estar en la rama; sus cambios quedan listos para otro commit.') },
      { label: 'Conservar los cambios en los archivos (mixed)', run: reset('mixed', 'Los commits posteriores dejan de estar en la rama; sus cambios quedan en los archivos.') },
      { label: 'Descartar todos los cambios (hard)', danger: true, run: reset('hard', 'Se perderán los cambios sin commit, y los commits posteriores dejarán de estar en la rama. No se puede deshacer desde el IDE.') },
    ] },
  ];
}

// ---------- Local history ----------

export async function localHistory(path: string) {
  const versions = await api.history(path);
  if (!versions.length) return toast('Todavía no hay versiones anteriores de este archivo. Se guardan a medida que lo editas.');
  const names = versions.map((v) => new Date(v.time).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'medium' }));
  const name = await choose('Historial local', `Versiones de ${basename(path)}`, names, 'Comparar con la actual');
  if (name) await compareWithFile(path, name, await api.historyFile(path, versions[names.indexOf(name)].time));
}
export const inRepo = () => git.repo;
