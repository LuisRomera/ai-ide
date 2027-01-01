import * as monaco from 'monaco-editor';
import { api, basename, Change, dirname, Hit, project } from './api';
import { checkDisk, pathOf, saveAll } from './docs';
import { prefs } from './prefs';
import { attempt, confirm, copy, debounce, fileIcon, h, icon, iconButton, menu, MenuItem, menuUnder, toast } from './dom';
import { choose, fetchAll, git, gitHooks, newBranch, pull, push, resolveWith, showLog, switchBranch } from './git';
import { writeBar } from './message';
import { diagnostics, onDiagnostics } from './lsp';
import { rollback, STATUS } from './rollback';
import { isSerious, findings, sonarMenu } from './sonar';
import { openDiff, openFile, openUri } from './tabs';
import { setGit } from './tree';

// ---------- Commit ----------

const excluded = new Set<string>();
const message = h('textarea', { placeholder: 'Mensaje del commit', 'aria-label': 'Mensaje del commit', rows: '3' });
const changeList = h('div', { class: 'changes' });
const commitButton = h('button', { class: 'primary', onclick: () => attempt(() => commit(false)) }, 'Commit');
const pushButton = h('button', { onclick: () => attempt(() => commit(true)) }, 'Commit y push');
const amend = h('input', { type: 'checkbox', onchange: () => attempt(async () => {
  if (amend.checked && !message.value) message.value = (await api.gitRun('log', '-1', '--format=%B')).trim();
  drawChanges();
}) });
const commitForm = h('div', { class: 'commit-form' }, h('label', { class: 'check' }, amend, 'Corregir el último commit (amend)'), h('div', { class: 'commit-message' }, message, writeBar(message, () => ({ paths: chosenPaths(), amend: amend.checked }))), h('div', { class: 'buttons' }, commitButton, pushButton));
export const commitPanel = h('section', { class: 'panel' },
  h('header', {}, h('span', { class: 'panel-title' }, 'Commit'), iconButton('undo', 'Rollback…', () => attempt(() => rollback(tickedOnly()))), iconButton('refresh', 'Actualizar', () => attempt(refreshGit))), changeList, commitForm);
export const branchButton = h('button', { class: 'picker', title: 'Rama de Git', onclick: () => attempt(() => branchMenu()) });


export async function refreshGit() {
  Object.assign(git, await api.git());
  setGit(git);
  const counts = `${git.ahead ? ` ↑${git.ahead}` : ''}${git.behind ? ` ↓${git.behind}` : ''}`;
  branchButton.replaceChildren(icon('branch'), h('span', { class: 'name' }, git.repo ? git.branch + counts : 'Sin Git'), icon('down'));
  commitForm.hidden = !git.repo;
  drawGitStatus();
  gitHooks.changed.forEach((f) => f());
  drawChanges();
}

function drawChanges() {
  if (!git.repo) {
    changeList.replaceChildren(h('div', { class: 'hint' }, h('p', {}, 'Este proyecto no usa Git.'),
      h('button', { onclick: () => attempt(async () => { await api.gitDo('init'); await refreshGit(); }) }, 'Crear repositorio')));
    return;
  }
  const on = git.changes.filter((c) => !excluded.has(c.path));
  commitButton.disabled = pushButton.disabled = !on.length && !amend.checked;
  if (!git.changes.length) return changeList.replaceChildren(h('p', { class: 'hint' }, 'No hay cambios desde el último commit.'));
  const all = h('input', { type: 'checkbox', checked: on.length === git.changes.length, onchange: () => {
    for (const c of git.changes) if (all.checked) excluded.delete(c.path); else excluded.add(c.path);
    drawChanges();
  } });
  all.indeterminate = on.length > 0 && on.length < git.changes.length;
  changeList.replaceChildren(
    h('label', { class: 'row head' }, all, `${on.length} de ${git.changes.length} seleccionados`),
    ...git.changes.slice(0, 1000).map((c) => h('div', { class: 'row', 'data-git': c.status, title: `${STATUS[c.status]}: ${c.from ? `${c.from} → ` : ''}${c.path}`, oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu(e.clientX, e.clientY, changeMenu(c)); } },
      h('input', { type: 'checkbox', checked: !excluded.has(c.path), 'aria-label': `Incluir ${c.path}`, onchange: () => {
        if (!excluded.delete(c.path)) excluded.add(c.path);
        drawChanges();
      } }),
      h('button', { class: 'link', onclick: () => attempt(() => showChange(c)) }, fileIcon(c.path), h('span', { class: 'name' }, basename(c.path)), h('span', { class: 'dir' }, dirname(c.path))),
      c.status === 'U' ? iconButton('down', `Resolver el conflicto de ${c.path}`, (e) => menuUnder(e.currentTarget as HTMLElement, [
        { label: 'Usar la versión de mi rama', run: () => resolveWith(c.path, 'ours') }, { label: 'Usar la versión de la otra rama', run: () => resolveWith(c.path, 'theirs') },
        { label: 'Lo he resuelto a mano', run: async () => { await saveAll(); await api.gitRun('add', '--', c.path); await refreshGit(); } },
      ])) : c.status === '?' ? null : iconButton('undo', `Rollback de ${c.path}`, () => attempt(() => rollback([c.path]))))));
  if (git.changes.length > 1000) changeList.append(h('p', { class: 'hint' }, `… y ${git.changes.length - 1000} archivos más`));
}

const showChange = async (c: Change) => {
  if (c.status === 'D') toast('El archivo está borrado. Puedes recuperarlo con Rollback.');
  else await (c.status === '?' ? openFile(c.path) : openDiff(c.path));
};

/** What is ticked for the commit, when it is not everything. */
const tickedOnly = () => (git.changes.some((c) => excluded.has(c.path)) ? git.changes.filter((c) => !excluded.has(c.path)).map((c) => c.path) : undefined);
function changeMenu(c: Change): (MenuItem | null)[] {
  return [
    { label: 'Rollback…', run: () => rollback([c.path]) }, { label: 'Rollback de los marcados…', disabled: !git.changes.some((x) => !excluded.has(x.path)), run: () => rollback(tickedOnly()) }, null,
    { label: 'Ver los cambios', disabled: c.status === 'D' || c.status === '?', run: () => showChange(c) }, { label: 'Abrir el archivo', disabled: c.status === 'D', run: () => openFile(c.path) },
    { label: 'Historial en Git', disabled: c.status === '?' || c.status === 'A', run: () => showLog(c.path) }, null,
    { label: 'Copiar ruta', run: () => copy(c.path) },
  ];
}

const chosenPaths = () => git.changes.filter((c) => !excluded.has(c.path)).flatMap((c) => (c.from ? [c.path, c.from] : [c.path]));

async function commit(andPush: boolean) {
  await saveAll();
  await refreshGit();
  const paths = chosenPaths();
  const done = await api.gitDo<string>('commit', { paths, message: message.value, amend: amend.checked });
  message.value = '';
  amend.checked = false;
  toast(`Commit creado: ${done}`);
  await refreshGit();
  if (andPush) await push();
}

gitHooks.refresh = refreshGit;

async function branchMenu(anchor: HTMLElement = branchButton) {
  const show = (items: (MenuItem | null)[]) => { const r = anchor.getBoundingClientRect(); menu(r.left, anchor === branchButton ? r.bottom + 4 : r.top - 4, items); };
  if (!git.repo) return show([{ label: 'Crear repositorio Git', run: async () => { await api.gitDo('init'); await refreshGit(); } }]);
  const rows = (await api.gitRun('for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(upstream:track,nobracket)', 'refs/heads')).split('\n').filter(Boolean).map((l) => l.split('\t'));
  const track = (t: string) => t.replace(/ahead (\d+)/, '↑$1').replace(/behind (\d+)/, '↓$1').replace(',', '').replace('gone', 'sin remota');
  show([
    { label: 'Traer cambios (pull)', key: git.behind ? `↓${git.behind}` : undefined, run: pull },
    { label: 'Enviar cambios (push)', key: git.ahead ? `↑${git.ahead}` : undefined, run: push },
    { label: 'Actualizar ramas remotas (fetch)', run: fetchAll },
    { label: 'Rollback…', disabled: !git.changes.length, run: () => rollback() },
    { label: 'Historial', run: () => showLog() },
    { label: 'Nueva rama…', run: () => newBranch() }, { label: 'Cambiar a una rama remota…', run: remoteBranch },
    ...(rows.length ? [null] : []),
    ...rows.slice(0, 30).map(([b, t]) => ({ label: b, checked: b === git.branch, key: track(t ?? '') || undefined, run: () => (b === git.branch ? undefined : switchBranch(b)) })),
  ]);
}
async function remoteBranch() {
  const all = (await api.gitRun('for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/remotes')).split('\n').map((r) => r.slice('refs/remotes/'.length)).filter((r) => r && !r.endsWith('/HEAD'));
  const b = await choose('Cambiar a una rama remota', 'Se crea aquí una rama que la sigue', all, 'Cambiar');
  if (b) await switchBranch(b.slice(b.indexOf('/') + 1));
}

/** In the status bar: where the branch is with respect to the remote one, and how much there is to commit. */
export const gitStatus = h('button', { hidden: true, onclick: () => attempt(() => branchMenu(gitStatus)) });
let fetchError = '';
function drawGitStatus() {
  gitStatus.hidden = !git.repo;
  const parts = [git.ahead ? `↑${git.ahead}` : '', git.behind ? `↓${git.behind}` : '', git.changes.length ? `●${git.changes.length}` : ''].filter(Boolean);
  gitStatus.textContent = parts.length ? `Git ${parts.join(' ')}` : 'Git ✓';
  gitStatus.title = [
    git.upstream ? (git.ahead || git.behind ? `${git.ahead} commits sin enviar y ${git.behind} sin traer de ${git.upstream}` : `Al día con ${git.upstream}`) : 'La rama no está en ningún repositorio remoto',
    git.changes.length ? `${git.changes.length} archivos con cambios sin commit` : 'Sin cambios pendientes de commit', ...(fetchError ? [`No se ha podido mirar si hay algo nuevo: ${fetchError}`] : []),
  ].join('\n');
}

// ---------- What is new in the remote ----------

let told = 0;
/** Git is asked now and then. Several windows do not ask twice: the server looks at when it was last done. */
async function lookRemote() {
  if (!prefs.gitFetch || !git.repo || !git.upstream || document.hidden) return;
  try {
    const done = await api.gitDo<boolean>('fetch', { minutes: prefs.gitFetch });
    fetchError = '';
    if (done) await refreshGit();
  } catch (e) { fetchError = (e as Error).message.split('\n')[0]; drawGitStatus(); }
}
gitHooks.changed.push(() => {
  if (prefs.gitFetch && git.behind > told) toast(git.behind === 1 ? `Hay un commit nuevo en ${git.upstream}.` : `Hay ${git.behind} commits nuevos en ${git.upstream}.`, 'info', { label: 'Traer', run: pull });
  told = git.behind;
});
export function watchRemote() {
  setTimeout(() => void lookRemote(), 4000);
  setInterval(() => void lookRemote(), 60_000);
  document.addEventListener('visibilitychange', () => void lookRemote());
}

// ---------- Find in files ----------

const input = h('input', { type: 'search', placeholder: 'Buscar en el proyecto', 'aria-label': 'Buscar en el proyecto', spellcheck: 'false' });
const flags = { case: false, word: false, regex: false };
const flag = (key: keyof typeof flags, text: string, title: string) => {
  const b = h('button', { class: 'flag', title, 'aria-label': title, 'aria-pressed': 'false', onclick: () => {
    flags[key] = !flags[key];
    b.setAttribute('aria-pressed', String(flags[key]));
    void search();
  } }, text);
  return b;
};
const summary = h('p', { class: 'hint', role: 'status' });
const results = h('div', { class: 'results' });
const replacement = h('input', { placeholder: 'Reemplazar por', 'aria-label': 'Reemplazar por', spellcheck: 'false' });
const replaceButton = h('button', { disabled: true, onclick: () => attempt(replaceAll) }, 'Reemplazar todo');
const replaceBox = h('div', { class: 'search-box', hidden: true }, replacement, replaceButton);
export const searchPanel = h('section', { class: 'panel' },
  h('header', {}, h('span', { class: 'panel-title' }, 'Buscar')),
  h('div', { class: 'search-box' }, input, flag('case', 'Aa', 'Distinguir mayúsculas'), flag('word', 'W', 'Palabras completas'), flag('regex', '.*', 'Expresión regular')),
  replaceBox, summary, results);

let lastPaths: string[] = [];
async function replaceAll() {
  await saveAll();
  await search();
  if (!lastPaths.length) return;
  if (!(await confirm('Reemplazar en el proyecto', `«${input.value}» se cambiará por «${replacement.value}» en ${lastPaths.length} archivos. ${summary.textContent}.`, 'Reemplazar todo'))) return;
  const n = await api.replace({ q: input.value, ...flags }, replacement.value, lastPaths);
  await checkDisk(new Set(lastPaths.map(dirname)));
  toast(`Se han cambiado ${n} archivos. Las versiones anteriores quedan en el historial local.`);
  await search();
}

let turn = 0;
async function search() {
  const mine = ++turn;
  if (!input.value) {
    results.replaceChildren();
    summary.textContent = '';
    return;
  }
  let found: { hits: Hit[]; truncated: boolean };
  try {
    found = await api.search({ q: input.value, ...flags });
  } catch (e) {
    if (mine === turn) { summary.textContent = (e as Error).message; results.replaceChildren(); }
    return;
  }
  if (mine !== turn) return; // a newer search is on its way
  const groups = Map.groupBy(found.hits, (x) => x.path);
  lastPaths = [...groups.keys()];
  replaceButton.disabled = !lastPaths.length;
  summary.textContent = found.hits.length
    ? `${found.truncated ? 'Primeros ' : ''}${found.hits.length} resultados en ${groups.size} archivos`
    : 'Sin resultados';
  results.replaceChildren(...drawHits(groups));
}
function drawHits(groups: Map<string, Hit[]>) {
  return [...groups].map(([path, hits], i) => h('details', { open: i < 30 },
    h('summary', { title: path }, fileIcon(path), h('span', { class: 'name' }, basename(path)), h('span', { class: 'dir' }, dirname(path)), h('span', { class: 'count' }, String(hits.length))),
    ...hits.map((x) => h('button', { class: 'hit', onclick: () => attempt(() => openFile(path, new monaco.Range(x.line, x.col, x.line, x.end))) },
      h('span', { class: 'line' }, String(x.line)), h('span', { class: 'text' }, x.text.slice(0, x.from), h('mark', {}, x.text.slice(x.from, x.to)), x.text.slice(x.to))))));
}

export const todoPanel = h('div', { class: 'problems' });
export async function loadTodos() {
  const { hits } = await api.search({ q: '\\b(TODO|FIXME|XXX|HACK)\\b.*', regex: true, case: true, word: false });
  todoPanel.replaceChildren(...(hits.length ? drawHits(Map.groupBy(hits, (x) => x.path)) : [h('p', { class: 'hint' }, 'No hay comentarios TODO ni FIXME.')]));
}
input.addEventListener('input', debounce(180, () => void search()));
input.addEventListener('keydown', (e) => { if (e.key === 'Enter') void search(); });

export function focusSearch(text: string, replace = false) {
  replaceBox.hidden = !replace;
  if (text && !text.includes('\n')) {
    input.value = text;
    void search();
  }
  input.focus();
  input.select();
}

// ---------- Problems ----------

export const problemsPanel = h('div', { class: 'problems' });
export const problemCount = h('span', { class: 'count' });

/** What is wrong in each file, the worst first. */
export function allProblems() {
  const byUri = new Map<string, monaco.editor.IMarkerData[]>();
  for (const [uri, list] of diagnostics) byUri.set(uri, list);
  for (const [uri, list] of findings) byUri.set(uri, [...(byUri.get(uri) ?? []), ...list]);
  // Built-in checkers (JSON, CSS, TypeScript) only report on open files.
  for (const m of monaco.editor.getModelMarkers({})) {
    if (m.owner !== 'lsp' && m.owner !== 'sonarlint' && m.resource.scheme === 'file') {
      const uri = m.resource.toString();
      byUri.set(uri, [...(byUri.get(uri) ?? []), m]);
    }
  }
  return [...byUri]
    .map(([uri, list]) => ({ uri, path: pathOf(uri), list: list.filter((m) => m.severity >= 4).sort((a, b) => b.severity - a.severity || Number(isSerious(uri, b)) - Number(isSerious(uri, a)) || a.startLineNumber - b.startLineNumber) }))
    .filter((f) => f.list.length && f.path !== null)
    .sort((a, b) => a.path!.localeCompare(b.path!));
}
const drawProblems = debounce(150, () => {
  const files = allProblems();
  const total = files.reduce((n, f) => n + f.list.length, 0);
  problemCount.textContent = total ? String(total) : '';
  problemCount.classList.toggle('errors', files.some((f) => f.list[0].severity === 8));
  if (!total) return problemsPanel.replaceChildren(h('p', { class: 'hint' }, 'No se han detectado problemas.'));
  problemsPanel.replaceChildren(...files.slice(0, 200).map((f) => h('details', { open: true },
    h('summary', {}, fileIcon(f.path!), h('span', { class: 'name' }, basename(f.path!)), h('span', { class: 'dir' }, dirname(f.path!)), h('span', { class: 'count' }, String(f.list.length))),
    ...f.list.slice(0, 200).map((m) => h('button', { class: `hit severity-${m.severity}${isSerious(f.uri, m) ? ' serious' : ''}`, onclick: () => attempt(() => openUri(f.uri, m)), oncontextmenu: (e: MouseEvent) => { if (m.source === 'SonarLint') { e.preventDefault(); menu(e.clientX, e.clientY, sonarMenu(String(m.code))); } } },
      h('span', { class: 'line' }, String(m.startLineNumber)), h('span', { class: 'text' }, m.message.split('\n')[0]), m.source === 'SonarLint' ? h('span', { class: 'rule-code' }, `SonarLint ${m.code}`) : null)))));
});
onDiagnostics.push(drawProblems);
monaco.editor.onDidChangeMarkers(drawProblems);
drawProblems();

export const projectTitle = () => `${project.name} – AI IDE`;
