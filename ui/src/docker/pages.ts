import * as monaco from 'monaco-editor';
import { api } from '../api';
import { keyIs, keyText } from '../commands';
import { attempt, confirm, copy, dialog, h, iconButton, menuUnder, MenuItem, toast } from '../dom';
import { envEditor } from '../envvars';
import { ago } from '../live/common';
import { LogView } from '../live/logs';
import { hooks } from '../live/remedy';
import { ShellView } from '../live/shell';
import { LiveTable } from '../live/table';
import { area, button, check, facts, field, form, input, section, select, sure, text } from '../services/common';
import { openPage, openUri, Page } from '../tabs';
import { about, Engine, feed, guided, hostOf, idOf, inTerminal, isLocal, kindName, More, newTerminal, ONE, Row, titleOf, troubleView } from './engine';
import { locale } from '../i18n';

type Json = Record<string, any>;
const where = (e: Engine) => `Docker de ${isLocal(e) ? 'esta máquina' : titleOf(e)}`;
const agreed = async (e: Engine, title: string, what: string, ok: string) => isLocal(e) || confirm(title, `${what}\nEn: ${titleOf(e)}`, ok);
const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} kB`);

// ---------- What can be done ----------

const DONE: Record<string, string> = { start: 'Arrancado', stop: 'Parado', restart: 'Reiniciado', pause: 'En pausa', unpause: 'Reanudado', kill: 'Terminado' };
async function change(e: Engine, action: string, rows: Row[]) {
  const names = rows.map((r) => r.name).join(', ');
  const verb = ({ stop: 'Parar', restart: 'Reiniciar', kill: 'Terminar de golpe', pause: 'Pausar' } as Record<string, string>)[action];
  if (verb && !(await agreed(e, `${verb} ${rows.length > 1 ? `${rows.length} contenedores` : names}`, names, verb))) return;
  await about(e, 'change', { action, ids: rows.map((r) => r.key) });
  toast(`${DONE[action]}: ${names}`);
}

async function remove(e: Engine, kind: string, rows: Row[]) {
  const many = rows.length > 1;
  const what = many ? `${rows.length} ${kindName(kind).toLowerCase()}` : `${ONE[kind]} ${rows[0].name}`;
  const running = kind === 'containers' && rows.some((r) => !['exited', 'created', 'dead'].includes(r.more.state ?? ''));
  const note = running ? ' Está en marcha: se parará de golpe.' : kind === 'volumes' ? ' Sus datos se perderán.' : '';
  const said = `Se borrará ${what}, del ${where(e)}.${many && running ? ' Los que están en marcha se pararán de golpe.' : note}`;
  const volumes = check('Borrar también sus volúmenes sin nombre');
  if (kind === 'volumes') { if (!(await sure(`Borrar ${what}`, said, 'Borrar', many ? String(rows.length) : rows[0].name))) return; }
  else if (!(await dialog({ title: `Borrar ${what}`, ok: 'Borrar', danger: true, body: [h('p', {}, said), many ? h('p', { class: 'muted' }, rows.slice(0, 12).map((r) => r.name).join(', ') + (rows.length > 12 ? '…' : '')) : null, kind === 'containers' ? volumes.el : null].filter((x) => !!x) as HTMLElement[] }))) return;
  await about(e, 'remove', { kind, ids: rows.map((r) => (kind === 'images' ? r.more.id! : r.key)), force: running, volumes: volumes.box.checked });
  toast(many ? `Borrados: ${rows.length}` : `Borrado: ${rows[0].name}`);
}

const POLICIES: [string, string][] = [['no', 'No'], ['on-failure', 'Si falla'], ['unless-stopped', 'Siempre, salvo que lo pares'], ['always', 'Siempre']];

/** `up`, `down` and the rest, on a terminal to see how it goes. */
async function compose(e: Engine, project: string, files: string[], action: string, name = project) {
  if (action === 'down' && !(await confirm(`Quitar ${name}`, `Se pararán y se borrarán los contenedores y las redes de ${name}, del ${where(e)}. Los volúmenes se quedan.`, 'Quitar'))) return;
  if (['stop', 'restart'].includes(action) && !(await agreed(e, `${action === 'stop' ? 'Parar' : 'Reiniciar'} ${name}`, 'Todos sus contenedores.', 'Continuar'))) return;
  // Without its files a project can only be stopped, started or taken away.
  await guided(() => inTerminal(e, `${name}: ${action}`, 'compose', { project, files: ['up', 'rebuild', 'pull'].includes(action) ? files : [], action }), e);
}

export function actions(e: Engine, kind: string, rows: Row[], full = true): (MenuItem | null)[] {
  const [r] = rows;
  const one = rows.length === 1;
  const fixed = e.read_only;
  const go = (label: string, tab: string, key?: string): MenuItem => ({ label, key, run: () => objectPage(e, kind, r, tab) });
  const out: (MenuItem | null)[] = [];
  if (kind === 'containers') {
    const up = (r.more.state ?? '') === 'running';
    if (one && full) out.push(go('Logs', 'logs', 'Intro'), { ...go('Terminal dentro', 'shell'), disabled: fixed || !up }, go('Resumen', 'about'), go('Procesos', 'top'), null);
    if (one) for (const p of r.more.open ?? []) out.push({ label: `Abrir el puerto ${p.split(':').at(-1)} en el navegador`, run: () => hooks.openLink(`http://${hostOf(e)}:${p.split(':').at(-1)}`) });
    if (one && r.more.open?.length) out.push(null);
    const some = (...states: string[]) => rows.some((x) => states.includes(x.more.state ?? ''));
    out.push({ label: 'Arrancar', disabled: fixed || !some('exited', 'created'), run: () => change(e, 'start', rows) }, { label: 'Parar', disabled: fixed || !some('running', 'restarting', 'paused'), run: () => change(e, 'stop', rows) },
      { label: 'Reiniciar', disabled: fixed, run: () => change(e, 'restart', rows) },
      some('paused') ? { label: 'Reanudar', disabled: fixed, run: () => change(e, 'unpause', rows) } : { label: 'Pausar', disabled: fixed || !some('running'), run: () => change(e, 'pause', rows) },
      { label: 'Terminar de golpe', disabled: fixed || !some('running'), run: () => change(e, 'kill', rows) });
    if (one) {
      out.push({ label: 'Cambiar el nombre…', disabled: fixed, run: async () => { const n = input({ value: r.name }); await form(`Cambiar el nombre de ${r.name}`, 'Cambiar', [field('Nombre', n)], () => about(e, 'rename', { id: r.key, name: n.value })); } },
        { label: 'Arrancar solo', disabled: fixed, sub: async () => {
          const now = (await about<Json>(e, 'inspect', { kind, id: r.key })).HostConfig?.RestartPolicy?.Name || 'no';
          return POLICIES.map(([v, name]) => ({ label: name, checked: v === now, run: async () => { await about(e, 'policy', { id: r.key, policy: v }); toast('Cambiado.'); } }));
        } });
      if (r.more.project && full) out.push({ label: `Ver todo ${r.more.project}`, run: () => objectPage(e, 'compose', { ...r, key: r.more.project!, name: r.more.project!, more: {} }, 'containers') });
    }
  }
  if (kind === 'compose' && one) {
    const { files = [], running } = r.more;
    if (full) out.push(go('Sus contenedores', 'containers', 'Intro'), go('Logs de todos', 'logs'));
    if (isLocal(e)) for (const f of files) out.push({ label: `Abrir ${f.split(/[\\/]/).pop()}`, run: () => openUri(monaco.Uri.file(f).toString()) });
    const act = (label: string, action: string, off = false): MenuItem => ({ label, disabled: fixed || off, run: () => compose(e, r.name, files, action) });
    const lost = !files.length || !isLocal(e);
    out.push(null, act('Levantar (up)', 'up', lost), act('Construir y levantar', 'rebuild', lost), act('Bajar las imágenes nuevas', 'pull', lost), null, act('Arrancar', 'start', running), act('Parar', 'stop', !running), act('Reiniciar', 'restart', !running), null,
      { ...act('Quitar (down)…', 'down'), danger: true });
  }
  if (kind === 'images' && one) {
    const unnamed = r.name.startsWith('<');
    out.push({ label: 'Crear un contenedor…', key: full ? 'Intro' : undefined, disabled: fixed, run: () => newContainer(e, r.more.id!) });
    if (full) out.push(go('Resumen', 'about'), go('Capas', 'layers'), go('Contenedores que la usan', 'containers'));
    out.push(null, { label: 'Bajar la última', disabled: fixed || unnamed, run: () => guided(() => inTerminal(e, `Bajar ${r.name}`, 'pull', { image: r.name }), e) },
      { label: 'Poner otro nombre (tag)…', disabled: fixed, run: async () => { const n = input({ value: unnamed ? '' : r.name, placeholder: 'registro/imagen:1.0' }); await form('Otro nombre para la imagen', 'Poner', [field('Nombre', n)], () => about(e, 'tag', { id: r.more.id, name: n.value })); } },
      { label: 'Subir (push)…', disabled: fixed || unnamed, run: async () => { if (await confirm(`Subir ${r.name}`, `Se subirá a ${/^[^/]+[.:][^/]*\//.test(r.name) ? r.name.split('/')[0] : 'Docker Hub'}.`, 'Subir')) await guided(() => inTerminal(e, `Subir ${r.name}`, 'push', { image: r.name }), e); } });
  }
  if ((kind === 'volumes' || kind === 'networks') && one && full) out.push(go('Resumen', 'about', 'Intro'), go('Contenedores que lo usan', 'containers'));
  if (out.length && out.at(-1)) out.push(null);
  out.push({ label: one ? 'Copiar el nombre' : 'Copiar los nombres', key: keyText('list-copy'), run: () => copy(rows.map((x) => x.name).join('\n')) });
  if (one && ['containers', 'images', 'networks'].includes(kind)) out.push({ label: 'Copiar el identificador', run: () => copy(kind === 'images' ? r.key.split(' ')[0] : r.key) });
  if (kind !== 'compose') out.push(null, { label: one ? 'Borrar…' : `Borrar ${rows.length}…`, key: keyText('list-delete'), danger: true, disabled: fixed || rows.some((x) => x.more.fixed), run: () => remove(e, kind, rows) });
  return out;
}

const lines = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean);
export async function newContainer(e: Engine, image = '') {
  const [img, name, command, network] = [input({ value: image, placeholder: 'nginx:alpine' }), input({ placeholder: 'El que ponga Docker' }), input({ placeholder: 'La de la imagen', class: 'mono' }), input({ placeholder: 'bridge' })];
  const [ports, volumes] = [area('', 2, { placeholder: '8080:80' }), area('', 2, { placeholder: '/ruta/en/la/maquina:/datos\nun-volumen:/datos' })];
  const policy = select(POLICIES, 'no');
  const [once, interactive] = [check('Borrarlo cuando termine'), check('Con un terminal, en vez de en segundo plano')];
  let env: Record<string, string> = {};
  const vars = envEditor(env, (v) => { env = v; });
  // What the image says it opens, as a start.
  if (image) void about<Json>(e, 'inspect', { kind: 'images', id: image }).then((i) => { const own = Object.keys(i.Config?.ExposedPorts ?? {}).filter((p) => p.endsWith('/tcp')).map((p) => p.slice(0, -4)); if (!ports.value) ports.value = own.map((p) => `${Number(p) < 1024 ? 8000 + Number(p) : p}:${p}`).join('\n'); }).catch(() => {});
  await form('Crear un contenedor', 'Crear', [
    h('div', { class: 'db-access' }, field('Imagen', img), field('Nombre', name)),
    h('div', { class: 'db-access' }, field('Puertos, máquina:contenedor', ports), field('Carpetas y volúmenes', volumes)),
    h('div', { class: 'live-env' }, h('span', { class: 'muted' }, 'Variables de entorno'), vars.el),
    h('div', { class: 'db-access' }, field('Orden', command), field('Red', network)),
    h('div', { class: 'db-access' }, field('Arrancar solo', policy), h('div', {}, once.el, interactive.el)),
    h('p', { class: 'muted' }, `En el ${where(e)}. Si la imagen no está, se baja.`)], () => {
    if (!img.value.trim()) throw new Error('Escribe la imagen');
    if (vars.problem()) throw new Error(vars.problem());
    const args = { image: img.value, name: name.value, ports: lines(ports.value), volumes: lines(volumes.value), env, network: network.value, restart: policy.value, command: command.value, once: once.box.checked, interactive: interactive.box.checked };
    return guided(async () => { const t = await newTerminal(e, name.value.trim() || img.value.trim(), 'run', args); void import('../terminal').then((m) => m.adopt(t)); }, e);
  });
}

export async function create(e: Engine, kind: string) {
  const name = input({ placeholder: kind === 'images' ? 'postgres:17' : 'datos' });
  if (kind === 'images') return void await form('Bajar una imagen', 'Bajar', [field('Imagen', name)], () => { attempt(() => guided(() => inTerminal(e, `Bajar ${name.value.trim()}`, 'pull', { image: name.value }), e)); });
  if (kind === 'volumes') return void await form('Nuevo volumen', 'Crear', [field('Nombre', name)], () => about(e, 'create_volume', { name: name.value }));
  if (kind === 'networks') {
    const inner = check('Interna, sin salida a internet');
    return void await form('Nueva red', 'Crear', [field('Nombre', name), inner.el], () => about(e, 'create_network', { name: name.value, internal: inner.box.checked }));
  }
  await newContainer(e);
}
const CREATE: Record<string, string> = { containers: 'Crear…', images: 'Bajar…', volumes: 'Crear…', networks: 'Crear…' };

/** Frees space, saying first how much there is of each thing. */
export async function clean(e: Engine) {
  const all = ([['containers', 'Contenedores parados', 'Containers'], ['dangling', 'Imágenes sin nombre', '', true], ['images', 'Todas las imágenes que no usa ningún contenedor', 'Images'], ['networks', 'Redes que no usa nadie', ''], ['cache', 'Caché de construir imágenes', 'Build Cache', true], ['volumes', 'Volúmenes sin nombre que no usa nadie, con sus datos', '']] as [string, string, string, boolean?][])
    .map(([id, name, type, on]) => { const free = h('span', { class: 'muted' }); const c = check(name, on); c.el.append(free); return { id, type, free, ...c }; });
  const table = h('div', {}, h('p', { class: 'muted' }, 'Calculando cuánto ocupa cada cosa…'));
  // With many images it takes a while.
  void about<{ Type: string; Size: string; Reclaimable: string }[]>(e, 'disk').then((disk) => {
    table.replaceChildren(h('table', { class: 'k8s-disk' }, h('tr', {}, ...['', 'Ocupa', 'Se puede liberar'].map((t) => h('th', {}, t))), ...disk.map((d) => h('tr', {}, h('td', {}, ({ Images: 'Imágenes', Containers: 'Contenedores', 'Local Volumes': 'Volúmenes', 'Build Cache': 'Caché' } as Record<string, string>)[d.Type] ?? d.Type), h('td', {}, d.Size), h('td', {}, d.Reclaimable)))));
    for (const a of all) if (a.type) a.free.textContent = ` ${disk.find((d) => d.Type === a.type)?.Reclaimable.replace(/ \(.*/, '') ?? ''}`;
  }, (err: Error) => table.replaceChildren(h('p', { class: 'muted' }, err.message)));
  await dialog({ title: `Liberar espacio en el ${where(e)}`, ok: 'Borrar', danger: true, wide: true, body: [table,
    ...all.map((a) => a.el)], submit: async () => {
    const what = all.filter((a) => a.box.checked).map((a) => a.id);
    if (!what.length) throw new Error('No has elegido nada');
    toast((await about(e, 'prune', { what })) || 'No había nada que borrar.');
  } });
}

/** With a compose file or a Dockerfile. */
export const isCompose = (path: string) => /(^|[\\/])(docker-)?compose[^\\/]*\.ya?ml$/i.test(path);
export const isDockerfile = (path: string) => /(^|[\\/])(Dockerfile|Containerfile)(\.[^\\/]+)?$|\.dockerfile$/i.test(path);
export const composeFile = (e: Engine, file: string, action: string) => compose(e, '', [file], action, file.split(/[\\/]/).at(-2) ?? 'compose');
/** `down` needs the file too, as the project is known only by it. */
export async function composeDown(e: Engine, file: string) {
  const name = file.split(/[\\/]/).at(-2) ?? file;
  if (await confirm(`Quitar ${name}`, `Se pararán y se borrarán sus contenedores y sus redes, del ${where(e)}. Los volúmenes se quedan.`, 'Quitar')) await guided(() => inTerminal(e, `${name}: down`, 'compose', { project: '', files: [file], action: 'down' }), e);
}
export async function build(e: Engine, file: string) {
  const dir = file.replace(/[\\/][^\\/]*$/, '') || '/';
  const [tag, folder] = [input({ value: `${(dir.split(/[\\/]/).pop() || 'imagen').toLowerCase().replace(/[^a-z0-9_.-]/g, '-').replace(/^[-_.]+/, '')}:latest` }), input({ value: dir })];
  await form('Construir la imagen', 'Construir', [field('Nombre de la imagen', tag), field('Carpeta con lo que necesita', folder)], () => { attempt(() => guided(() => inTerminal(e, `Construir ${tag.value.trim()}`, 'build', { dir: folder.value, file, tag: tag.value }), e)); });
}

// ---------- A list ----------

class ListPage implements Page {
  private readonly filter = input({ placeholder: 'Filtrar', 'aria-label': 'Filtrar', oninput: () => this.table.setFilter(this.filter.value) });
  private readonly does = h('span', { class: 'k8s-does' });
  readonly table: LiveTable<More>;
  readonly el: HTMLElement;
  private sign = '';

  constructor(private readonly e: Engine, private readonly kind: string) {
    this.table = new LiveTable<More>(feed(e), {
      open: (r) => (kind === 'images' && !e.read_only ? newContainer(e, r.more.id!) : objectPage(e, kind, r, ({ containers: 'logs', compose: 'containers' } as Record<string, string>)[kind] ?? 'about')),
      menu: (rows) => actions(e, kind, rows), changed: () => this.changed(),
    });
    this.el = h('div', { class: 'page k8s-page', onkeydown: (ev: KeyboardEvent) => {
      if (keyIs(ev, 'list-delete') && !(ev.target as HTMLElement).closest('input') && !e.read_only && kind !== 'compose') { const rows = this.table.picked().filter((r) => !r.more.fixed); if (rows.length) attempt(() => remove(e, kind, rows)); }
    } }, h('div', { class: 'page-tools' }, h('strong', {}, kindName(kind)), this.filter, this.does, CREATE[kind] && !e.read_only ? button(CREATE[kind], () => create(e, kind)) : null, iconButton('refresh', 'Volver a leer', () => this.table.watch({ kind }))),
    h('div', { class: 'page-body' }, this.table.el), h('div', { class: 'result-foot' }, this.table.status, h('span', { class: 'muted' }, `${titleOf(e)}${e.read_only ? ' · Solo lectura' : ''}`)));
    this.table.watch({ kind });
  }
  private changed() {
    const rows = this.table.picked();
    const sign = rows.map((r) => r.key + r.more.state).join();
    if (sign === this.sign) return;
    this.sign = sign;
    const { e, kind } = this;
    const one = rows.length === 1 ? rows[0] : null;
    const up = one?.more.state === 'running';
    const quick = (label: string, run: () => unknown) => h('button', { onclick: () => attempt(run) }, label);
    this.does.replaceChildren(...(one && kind === 'containers' ? [quick('Logs', () => objectPage(e, kind, one, 'logs')), ...(e.read_only ? [] : up ? [quick('Terminal', () => objectPage(e, kind, one, 'shell')), quick('Parar', () => change(e, 'stop', [one]))] : ['exited', 'created'].includes(one.more.state ?? '') ? [quick('Arrancar', () => change(e, 'start', [one]))] : [])] : []),
      ...(rows.length ? [h('button', { 'aria-haspopup': 'menu', onclick: (ev: MouseEvent) => menuUnder(ev.currentTarget as HTMLElement, this.table.items()) }, rows.length > 1 ? `Acciones (${rows.length}) ▾` : 'Acciones ▾')] : []));
  }
  close() { this.table.stop(); }
}
export const listPage = (e: Engine, kind: string) => openPage(`${idOf(e)}/list/${kind}`, `${kindName(kind)}${e.context === 'default' ? '' : ` · ${e.context}`}`, 'table', () => new ListPage(e, kind));

// ---------- A thing ----------

const TABS: Record<string, string> = { logs: 'Logs', shell: 'Terminal', about: 'Resumen', containers: 'Contenedores', layers: 'Capas', top: 'Procesos', json: 'Todo (inspect)' };
const OF: Record<string, string[]> = { containers: ['logs', 'shell', 'about', 'top', 'json'], compose: ['containers', 'logs'], images: ['about', 'layers', 'containers', 'json'], volumes: ['about', 'containers', 'json'], networks: ['about', 'containers', 'json'] };
interface View { el: HTMLElement; show?: () => unknown; close?: () => void }

class ObjectPage implements Page {
  private readonly nav = h('nav', {});
  private readonly views = new Map<string, View>();
  private readonly buttons = new Map<string, HTMLButtonElement>();
  readonly el = h('div', { class: 'page-tabs k8s-page' }, this.nav);
  private readonly id: string;

  constructor(private readonly e: Engine, private readonly kind: string, private r: Row) {
    this.id = kind === 'images' ? r.more.id! : r.key;
    for (const t of OF[kind].filter((x) => x !== 'shell' || !e.read_only)) this.buttons.set(t, h('button', { 'aria-pressed': 'false', onclick: () => this.show(t) }, TABS[t]));
    this.nav.append(...this.buttons.values(), h('span', { class: 'spacer' }), h('span', { class: 'muted k8s-where' }, titleOf(e)),
      h('button', { 'aria-haspopup': 'menu', onclick: (ev: MouseEvent) => { const at = ev.currentTarget as HTMLElement; attempt(async () => { await this.fresh(); menuUnder(at, actions(e, kind, [this.r], false)); }); } }, 'Acciones ▾'));
  }
  /** What can be done depends on how it is now. */
  private async fresh() {
    if (this.kind !== 'containers') return;
    const i = await about<Json>(this.e, 'inspect', { kind: this.kind, id: this.id }).catch(() => null);
    if (i) this.r = { ...this.r, name: String(i.Name).slice(1), more: { ...this.r.more, state: i.State?.Status } };
  }

  show(tab: string) {
    if (!this.buttons.has(tab)) tab = [...this.buttons.keys()][0];
    let v = this.views.get(tab);
    if (!v) { v = this.make(tab); this.views.set(tab, v); this.el.append(v.el); }
    for (const [t, x] of this.views) x.el.hidden = t !== tab;
    for (const [t, b] of this.buttons) b.setAttribute('aria-pressed', String(t === tab));
    void v.show?.();
  }

  private make(tab: string): View {
    const { e, r, kind, id } = this;
    if (tab === 'logs') {
      const v = new LogView({ open: (w) => api.socket('/ws/docker/logs', { context: e.context, id: kind === 'compose' ? '' : id, project: kind === 'compose' ? r.name : '', times: String(w.times), tail: w.tail }) }, r.name);
      return { el: v.el, show: () => attempt(() => v.show()), close: () => v.close() };
    }
    if (tab === 'shell') {
      const v = new ShellView(async () => { await this.fresh(); if (this.r.more.state !== 'running') throw new Error('El contenedor no está en marcha. Arráncalo para poder entrar.'); return newTerminal(e, r.name, 'exec', { id }); }, [], (err, retry) => troubleView(err, retry, e));
      return { el: v.el, show: () => attempt(() => v.show()), close: () => v.close() };
    }
    if (tab === 'containers') {
      const filter = ({ compose: `label=com.docker.compose.project=${r.name}`, images: `ancestor=${id}`, volumes: `volume=${r.name}`, networks: `network=${r.key}` } as Record<string, string>)[kind];
      const table = new LiveTable<More>(feed(e), { open: (x) => objectPage(e, 'containers', x, 'logs'), menu: (rows) => actions(e, 'containers', rows) });
      table.watch({ kind: 'containers', filter });
      return { el: h('div', { class: 'page' }, h('div', { class: 'page-body' }, table.el), h('div', { class: 'result-foot' }, table.status)), close: () => table.stop() };
    }
    const body = h('div', { class: 'k8s-text' });
    const read = async () => {
      if (!body.children.length) body.replaceChildren(h('p', { class: 'hint' }, 'Leyendo…'));
      try { body.replaceChildren(...await this.read(tab)); } catch (err) { body.replaceChildren(troubleView(err as Error, read, e)); }
    };
    return { el: h('div', { class: 'page' }, h('div', { class: 'page-tools' }, iconButton('refresh', 'Volver a leer', () => attempt(read)), iconButton('copy', 'Copiar', () => attempt(() => copy(body.textContent ?? '')))), body), show: read };
  }

  private async read(tab: string): Promise<HTMLElement[]> {
    const { e, kind, id } = this;
    if (tab === 'layers') return (await about<Json[]>(e, 'layers', { id })).map((l) => h('div', { class: 'k8s-event' }, h('strong', {}, l.Size), ` ${String(l.CreatedBy).replace(/^\/bin\/sh -c (#\(nop\) +)?/, '').replace(/ # buildkit$/, '')}`, l.Comment && !/buildkit/.test(l.Comment) ? h('div', { class: 'muted' }, l.Comment) : null));
    if (tab === 'top') return [h('pre', { class: 'text-view', tabindex: '0' }, await about(e, 'processes', { id }))];
    const i = await about<Json>(e, 'inspect', { kind, id });
    if (tab === 'json') return [text(JSON.stringify(i))];
    if (kind === 'containers') return this.container(i);
    const day = (t?: string) => (t ? `${new Date(t).toLocaleString(locale)} (hace ${ago(t)})` : '');
    const labels = this.pairs('Etiquetas', Object.entries(i.Labels ?? i.Config?.Labels ?? {}) as [string, string][]);
    if (kind === 'images') return [facts(['Nombres', (i.RepoTags ?? []).join(', ')], ['Identificador', i.Id], ['Creada', day(i.Created)], ['Tamaño', size(i.Size ?? 0)], ['Sistema', `${i.Os}/${i.Architecture}`], ['Arranque', [...(i.Config?.Entrypoint ?? []), ...(i.Config?.Cmd ?? [])].join(' ')], ['Carpeta', i.Config?.WorkingDir], ['Usuario', i.Config?.User], ['Puertos', Object.keys(i.Config?.ExposedPorts ?? {}).join(', ')]), ...this.env(i.Config?.Env), ...labels];
    if (kind === 'volumes') return [facts(['Nombre', i.Name], ['Tipo', i.Driver], ['Carpeta en la máquina', i.Mountpoint], ['Creado', day(i.CreatedAt)]), ...labels];
    return [facts(['Nombre', i.Name], ['Identificador', i.Id], ['Tipo', i.Driver], ['Creada', day(i.Created)], ['Interna', i.Internal ? 'Sí' : 'No'], ['Direcciones', (i.IPAM?.Config ?? []).map((c: Json) => `${c.Subnet}${c.Gateway ? `, salida ${c.Gateway}` : ''}`).join(' · ')]),
      ...this.pairs('Conectados', (Object.values(i.Containers ?? {}) as Json[]).map((c) => [c.Name, String(c.IPv4Address).split('/')[0]])), ...labels];
  }
  private pairs(title: string, all: [string, string][]): HTMLElement[] { return all.length ? [section(title, facts(...all))] : []; }
  /** Those that look like a secret are hidden until asked for. */
  private env(all?: string[]): HTMLElement[] {
    if (!all?.length) return [];
    const list = h('dl', { class: 'facts' }, ...all.flatMap((v) => {
      const at = v.indexOf('=');
      const [k, x] = [v.slice(0, at), v.slice(at + 1)];
      const hide = x && /pass|secret|token|key|credential|clave|pwd/i.test(k) || /:\/\/[^/\s:]+:[^@\s]+@/.test(x);
      const dd = h('dd', {}, hide ? h('button', { class: 'live-hidden', title: 'Mostrar', onclick: () => dd.replaceChildren(x) }, '•••••• Mostrar') : x);
      return [h('dt', {}, k), dd];
    }));
    return [section('Variables de entorno', list)];
  }
  private container(i: Json): HTMLElement[] {
    const s = i.State ?? {};
    const day = (t?: string) => (t && !t.startsWith('0001') ? `${new Date(t).toLocaleString(locale)} (hace ${ago(t)})` : '');
    const ports = Object.entries((i.NetworkSettings?.Ports ?? {}) as Record<string, { HostIp: string; HostPort: string }[] | null>).map(([p, to]) => [p, to ? [...new Set(to.map((x) => x.HostPort))].join(', ') : 'Sin abrir'] as [string, string]);
    const limits = i.HostConfig ?? {};
    return [facts(['Estado', `${({ running: 'En marcha', exited: 'Parado', paused: 'En pausa', restarting: 'Reiniciándose', created: 'Sin arrancar' } as Record<string, string>)[s.Status] ?? s.Status}${s.Health ? ` · salud: ${s.Health.Status}` : ''}`], ['Arrancó', day(s.StartedAt)], ['Terminó', s.Running ? '' : day(s.FinishedAt)], ['Código de salida', s.Running ? '' : s.ExitCode], ['Error', s.Error], ['Sin memoria', s.OOMKilled ? 'Lo paró el sistema por usar demasiada' : ''],
      ['Reinicios', i.RestartCount || ''], ['Imagen', i.Config?.Image], ['Orden', [i.Path, ...(i.Args ?? [])].join(' ')], ['Carpeta', i.Config?.WorkingDir], ['Usuario', i.Config?.User], ['Arranca solo', POLICIES.find(([v]) => v === (limits.RestartPolicy?.Name || 'no'))?.[1]], ['Límite de memoria', limits.Memory ? size(limits.Memory) : ''], ['Límite de CPU', limits.NanoCpus ? `${limits.NanoCpus / 1e9}` : ''], ['Creado', day(i.Created)], ['Identificador', i.Id]),
      ...this.pairs('Puertos', ports), ...this.pairs('Carpetas y volúmenes', (i.Mounts ?? []).map((m: Json) => [m.Destination, `${m.Name && m.Type === 'volume' ? `volumen ${m.Name}` : m.Source}${m.RW ? '' : ' (solo lectura)'}`])),
      ...this.pairs('Redes', (Object.entries(i.NetworkSettings?.Networks ?? {}) as [string, Json][]).map(([n, x]) => [n, x.IPAddress || '—'])), ...this.env(i.Config?.Env),
      ...(s.Health?.Log?.length ? [section('Última comprobación de salud', h('pre', { class: 'text-view' }, s.Health.Log.at(-1).Output.trim() || `Código ${s.Health.Log.at(-1).ExitCode}`))] : [])];
  }
  close() { for (const v of this.views.values()) v.close?.(); }
}
export function objectPage(e: Engine, kind: string, r: Row, tab: string) {
  openPage(`${idOf(e)}/${kind}/${r.key}`, r.name, 'docker', () => new ObjectPage(e, kind, r)).show(tab);
}
