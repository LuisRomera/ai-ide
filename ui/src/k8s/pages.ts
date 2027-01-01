import * as monaco from 'monaco-editor';
import { api } from '../api';
import { keyIs, keyText, onSubmit, tip } from '../commands';
import { attempt, confirm, copy, dialog, h, iconButton, menuUnder, MenuItem, toast } from '../dom';
import { onPrefs, editorOptions } from '../prefs';
import { area, button, check, field, form, input, sure, whole } from '../services/common';
import { openPage, Page } from '../tabs';
import { about, Context, feed, guided, hooks, idOf, inTerminal, isLocal, isNamespaced, kindName, More, namespaceOf, newTerminal, onNamespace, pickNamespace, plain, Row, setNamespace, singular, troubleView } from './cluster';
import { LogView } from '../live/logs';
import { ShellView } from '../live/shell';
import { LiveTable } from '../live/table';
import { locale } from '../i18n';

const SCALES = ['deployments.apps', 'statefulsets.apps', 'replicasets.apps'];
const ROLLS = ['deployments.apps', 'statefulsets.apps', 'daemonsets.apps'];
const RUNS = [...ROLLS, 'replicasets.apps', 'jobs.batch'];
const ENTERS = ['pods', 'deployments.apps', 'statefulsets.apps', 'daemonsets.apps'];
const titled = (kind: string, r: Row) => `${singular(kind)} ${r.name}`;
const said = (text: string) => toast(text.split('\n').filter((l) => !l.startsWith('Warning')).slice(-3).join('\n') || 'Hecho.');

// ---------- What can be done ----------

/** In a cluster that is not of this machine, everything that changes something is asked. */
const agreed = async (c: Context, title: string, text: string, ok: string) => isLocal(c) || confirm(title, `${text}\nClúster: ${c.context}`, ok);

async function remove(c: Context, kind: string, rows: Row[]) {
  const force = check('Sin esperar a que terminen (forzar)');
  const many = rows.length > 1;
  const what = many ? `${rows.length} ${kindName(kind)}` : titled(kind, rows[0]);
  const text = `Se borrará ${what}${rows[0].ns ? ` de ${[...new Set(rows.map((r) => r.ns))].join(', ')}` : ''}, en el clúster ${c.context}.${kind === 'namespaces' ? ' Con todo lo que hay dentro.' : /persistentvolume/.test(kind) ? ' Sus datos pueden perderse.' : ''}`;
  if (['namespaces', 'persistentvolumes', 'persistentvolumeclaims', 'nodes', 'customresourcedefinitions.apiextensions.k8s.io'].includes(kind)) {
    if (!(await sure(`Borrar ${what}`, text, 'Borrar', many ? String(rows.length) : rows[0].name))) return;
  } else if (!(await dialog({ title: `Borrar ${what}`, ok: 'Borrar', danger: true, body: [h('p', {}, text), ...(many ? [h('p', { class: 'muted' }, rows.slice(0, 12).map((r) => r.name).join(', ') + (many && rows.length > 12 ? '…' : ''))] : []), ...(kind === 'pods' ? [force.el] : [])] }))) return;
  const by = new Map<string, string[]>();
  for (const r of rows) by.set(r.ns, [...(by.get(r.ns) ?? []), r.name]);
  for (const [ns, names] of by) await about(c, 'delete', { kind, ns, names, force: force.box.checked });
  toast(many ? `Borrando ${rows.length} elementos` : `Borrando ${rows[0].name}`);
}

async function scale(c: Context, kind: string, r: Row) {
  const n = input({ type: 'number', min: '0', value: String(r.more.replicas ?? 1) });
  await form(`Escalar ${r.name}`, 'Escalar', [field('Réplicas', n), h('p', { class: 'muted' }, `Clúster: ${c.context}. Con 0 se para sin borrarse.`)], async () => said(await about(c, 'scale', { kind, ns: r.ns, name: r.name, replicas: whole(n.value, 'Réplicas') })));
}

async function restart(c: Context, kind: string, r: Row) {
  if (await agreed(c, `Reiniciar ${r.name}`, 'Sus pods se cambiarán por otros nuevos, poco a poco.', 'Reiniciar')) said(await about(c, 'restart', { kind, ns: r.ns, name: r.name }));
}

async function forward(c: Context, kind: string, r: Row) {
  const ports = r.more.ports ?? [];
  const to = input({ type: 'number', min: '1', max: '65535', value: String(ports[0]?.[0] ?? ''), list: 'k8s-ports' });
  const here = (p: number) => (p < 1024 ? 8000 + p : p);
  const from = input({ type: 'number', min: '1', max: '65535', value: ports[0] ? String(here(ports[0][0])) : '' });
  to.addEventListener('change', () => { from.value = String(here(Number(to.value))); });
  await form(`Abrir un puerto de ${r.name}`, 'Abrir', [
    field('Puerto en el clúster', to), h('datalist', { id: 'k8s-ports' }, ...ports.map(([p, name]) => h('option', { value: String(p) }, name ?? ''))),
    field('Puerto en la máquina del IDE', from), h('p', { class: 'muted' }, 'Sigue abierto hasta que cierres su terminal. Solo lo ve la propia máquina, y el navegador del IDE.')], () => {
    const [remote, local] = [whole(to.value, 'Puerto en el clúster', 1), whole(from.value, 'Puerto en la máquina', 1)];
    attempt(() => guided(() => inTerminal(c, `:${local} → ${r.name}`, 'forward', { ns: r.ns, kind: kind.split('.')[0], name: r.name, local, remote }), c));
    toast(`${r.name} está en localhost:${local}`, 'info', { label: 'Abrir en el navegador', run: () => hooks.openLink(`http://localhost:${local}`) });
  });
}

/** The menu for what is chosen in a list. */
export function actions(c: Context, kind: string, rows: Row[], full = true): (MenuItem | null)[] {
  const [r] = rows;
  const one = rows.length === 1;
  const fixed = c.read_only;
  const go = (label: string, tab: string, key?: string): MenuItem => ({ label, key, run: () => objectPage(c, kind, r, tab) });
  const out: (MenuItem | null)[] = [];
  if (one && full) {
    if (kind === 'namespaces') out.push({ label: 'Ver sus pods', key: keyText('list-open'), run: () => { setNamespace(c, r.name); listPage(c, 'pods'); } });
    out.push(go('Descripción (describe)', 'describe', ['pods', 'namespaces', 'configmaps', 'secrets'].includes(kind) ? undefined : 'Intro'));
    if (kind === 'configmaps' || kind === 'secrets') out.push(go('Ver y editar sus datos', 'data', 'Intro'));
    if (kind === 'pods' || RUNS.includes(kind)) out.push(go('Logs', 'logs', kind === 'pods' ? 'Intro' : undefined));
    if (ENTERS.includes(kind)) out.push({ ...go(kind === 'pods' ? 'Terminal dentro del pod' : 'Terminal dentro de uno de sus pods', 'shell'), disabled: fixed });
    if (r.more.labels || kind === 'nodes') out.push(go('Sus pods', 'pods'));
    out.push(go(fixed ? 'Ver el YAML' : 'Ver y editar el YAML', 'yaml'), go('Eventos', 'events'));
    if (ROLLS.includes(kind)) out.push(go('Versiones anteriores', 'history'));
    out.push(null);
  }
  if (one && ['pods', 'services', 'deployments.apps', 'statefulsets.apps'].includes(kind)) out.push({ label: 'Abrir un puerto (port-forward)…', run: () => forward(c, kind, r) });
  if (one && SCALES.includes(kind)) out.push({ label: 'Escalar…', disabled: fixed, run: () => scale(c, kind, r) });
  if (one && ROLLS.includes(kind)) out.push({ label: 'Reiniciar', disabled: fixed, run: () => restart(c, kind, r) });
  if (one && kind === 'cronjobs.batch') out.push({ label: 'Ejecutar ahora', disabled: fixed, run: async () => { if (await agreed(c, `Ejecutar ${r.name}`, 'Se creará un Job ahora mismo.', 'Ejecutar')) said(await about(c, 'run_job', { ns: r.ns, name: r.name })); } },
    { label: r.more.suspended ? 'Reanudar' : 'Pausar', disabled: fixed, run: async () => { if (await agreed(c, r.name, r.more.suspended ? 'Volverá a ejecutarse a sus horas.' : 'No se ejecutará hasta que lo reanudes.', 'Continuar')) said(await about(c, 'suspend', { ns: r.ns, name: r.name, on: !r.more.suspended })); } });
  if (one && kind === 'nodes') out.push({ label: r.more.closed ? 'Volver a admitir pods (uncordon)' : 'No admitir más pods (cordon)', disabled: fixed, run: async () => { if (await agreed(c, r.name, r.more.closed ? 'El nodo volverá a admitir pods.' : 'El nodo no admitirá pods nuevos.', 'Continuar')) said(await about(c, 'cordon', { name: r.name, on: !r.more.closed })); } },
    { label: 'Vaciar (drain)…', disabled: fixed, danger: true, run: async () => { if (await sure(`Vaciar ${r.name}`, `Sus pods se irán a otros nodos del clúster ${c.context}, y los datos de sus emptyDir se perderán.`, 'Vaciar', r.name)) await guided(() => inTerminal(c, `Vaciar ${r.name}`, 'drain', { name: r.name }), c); } });
  if (out.length && out.at(-1)) out.push(null);
  out.push({ label: one ? 'Copiar el nombre' : 'Copiar los nombres', key: keyText('list-copy'), run: () => copy(rows.map((x) => x.name).join('\n')) });
  if (kind !== 'events') out.push(null, { label: one ? 'Borrar…' : `Borrar ${rows.length}…`, key: keyText('list-delete'), danger: true, disabled: fixed, run: () => remove(c, kind, rows) });
  return out;
}

// ---------- A list ----------

class ListPage implements Page {
  private readonly place = h('button', { title: 'Elegir el namespace', onclick: () => attempt(() => pickNamespace(this.c)) });
  private readonly filter = input({ placeholder: 'Filtrar', 'aria-label': 'Filtrar', oninput: () => this.table.setFilter(this.filter.value) });
  private readonly does = h('span', { class: 'k8s-does' });
  readonly table: LiveTable<More>;
  readonly el: HTMLElement;
  private readonly moved = (c: { file: string; context: string }) => { if (idOf(c as Context) === idOf(this.c)) this.go(); };

  constructor(private readonly c: Context, private readonly kind: string) {
    const main = kind === 'pods' ? 'logs' : ['configmaps', 'secrets'].includes(kind) ? 'data' : 'describe';
    this.table = new LiveTable<More>(feed(c), {
      open: (r) => { if (kind === 'namespaces') { setNamespace(c, r.name); listPage(c, 'pods'); } else objectPage(c, kind, r, main); },
      menu: (rows) => actions(c, kind, rows), changed: () => this.changed(),
    });
    this.el = h('div', { class: 'page k8s-page', onkeydown: (e: KeyboardEvent) => {
      if (keyIs(e, 'list-delete') && !(e.target as HTMLElement).closest('input') && !c.read_only && kind !== 'events') { const rows = this.table.picked(); if (rows.length) attempt(() => remove(c, kind, rows)); }
    } }, h('div', { class: 'page-tools' }, h('strong', {}, kindName(kind)), isNamespaced(kind) ? this.place : null, this.filter, this.does,
      c.read_only || kind === 'events' ? null : button('Crear…', () => createPage(c, kind)), iconButton('refresh', 'Volver a leer', () => this.go())),
    h('div', { class: 'page-body' }, this.table.el), h('div', { class: 'result-foot' }, this.table.status, h('span', { class: 'muted' }, `${c.context}${c.read_only ? ' · Solo lectura' : ''}`)));
    onNamespace.push(this.moved);
    this.go();
  }
  private go() {
    const ns = isNamespaced(this.kind) ? namespaceOf(this.c) : '';
    this.place.textContent = ns || 'Todos los namespaces';
    this.table.watch({ kind: this.kind, ns });
  }
  private sign = '';
  private changed() {
    const rows = this.table.picked();
    const sign = `${rows.map((r) => r.key)}`;
    if (sign === this.sign) return;
    this.sign = sign;
    const quick = (text: string, tab: string) => h('button', { onclick: () => objectPage(this.c, this.kind, rows[0], tab) }, text);
    this.does.replaceChildren(...(rows.length === 1 && RUNS.concat('pods').includes(this.kind) ? [quick('Logs', 'logs')] : []), ...(rows.length === 1 && ENTERS.includes(this.kind) && !this.c.read_only ? [quick('Terminal', 'shell')] : []), ...(rows.length ? [h('button', { 'aria-haspopup': 'menu', onclick: (e: MouseEvent) => menuUnder(e.currentTarget as HTMLElement, this.table.items()) }, rows.length > 1 ? `Acciones (${rows.length}) ▾` : 'Acciones ▾')] : []));
  }
  close() { onNamespace.splice(onNamespace.indexOf(this.moved), 1); this.table.stop(); }
}
export const listPage = (c: Context, kind: string) => openPage(`${idOf(c)}/list/${kind}`, `${kindName(kind)} · ${c.context}`, 'table', () => new ListPage(c, kind));

// ---------- YAML ----------

/** Without what the cluster writes by itself, to know if someone changed the rest. */
const essence = (yaml: string) => yaml.replace(/^status:\n(?:[ -].*\n?|\n)*/m, '').replace(/^ {2}(resourceVersion|generation): .*\n/gm, '').trim();
const versionOf = (yaml: string) => /^ {2}resourceVersion: (.*)$/m.exec(yaml)?.[1];

class YamlEditor {
  private readonly host = h('div', { class: 'k8s-yaml' });
  private readonly status = h('span', { role: 'status' });
  readonly editor: monaco.editor.IStandaloneCodeEditor;
  readonly tools = h('div', { class: 'page-tools' });
  readonly el = h('div', { class: 'page' }, this.tools, this.host, h('div', { class: 'result-foot' }, this.status));
  private readonly restyle = () => this.editor.updateOptions(editorOptions());
  private unlisten: () => unknown = () => {};
  constructor(text: string, fixed: boolean, apply: () => unknown) {
    this.editor = monaco.editor.create(this.host, { ...editorOptions(), value: text, language: 'yaml', readOnly: fixed, automaticLayout: true, scrollBeyondLastLine: false, fixedOverflowWidgets: true, tabSize: 2, insertSpaces: true, detectIndentation: false });
    if (!fixed) this.unlisten = onSubmit(this.host, apply);
    onPrefs.push(this.restyle);
  }
  get text() { return this.editor.getValue(); }
  set text(v: string) { const s = this.editor.saveViewState(); this.editor.setValue(v); if (s) this.editor.restoreViewState(s); }
  say(text: string) { this.status.textContent = text; }
  close() { this.unlisten(); onPrefs.splice(onPrefs.indexOf(this.restyle), 1); this.editor.getModel()?.dispose(); this.editor.dispose(); }
}

/** Shows what is about to change. */
async function review(title: string, before: string, after: string, submit: () => Promise<unknown>) {
  const host = h('div', { class: 'k8s-diff' });
  const models = [before, after].map((t) => monaco.editor.createModel(t, 'yaml'));
  const done = dialog({ title, ok: 'Aplicar', size: 'k8s-review', body: [host], submit });
  const diff = monaco.editor.createDiffEditor(host, { ...editorOptions(), readOnly: true, automaticLayout: true, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true, hideUnchangedRegions: { enabled: true }, scrollBeyondLastLine: false, minimap: { enabled: false } });
  diff.setModel({ original: models[0], modified: models[1] });
  const ok = await done;
  diff.dispose();
  models.forEach((m) => m.dispose());
  return ok;
}

const START: Record<string, (ns: string) => string> = {
  namespaces: () => 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: nuevo\n',
  configmaps: (ns) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: nuevo\n  namespace: ${ns}\ndata:\n  clave: valor\n`,
  secrets: (ns) => `apiVersion: v1\nkind: Secret\nmetadata:\n  name: nuevo\n  namespace: ${ns}\ntype: Opaque\nstringData:\n  clave: valor\n`,
  services: (ns) => `apiVersion: v1\nkind: Service\nmetadata:\n  name: nuevo\n  namespace: ${ns}\nspec:\n  selector:\n    app: nuevo\n  ports:\n    - port: 80\n      targetPort: 8080\n`,
  'deployments.apps': (ns) => `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: nuevo\n  namespace: ${ns}\nspec:\n  replicas: 1\n  selector:\n    matchLabels:\n      app: nuevo\n  template:\n    metadata:\n      labels:\n        app: nuevo\n    spec:\n      containers:\n        - name: nuevo\n          image: nginx:alpine\n          ports:\n            - containerPort: 80\n`,
  pods: (ns) => `apiVersion: v1\nkind: Pod\nmetadata:\n  name: nuevo\n  namespace: ${ns}\nspec:\n  containers:\n    - name: nuevo\n      image: nginx:alpine\n`,
  'cronjobs.batch': (ns) => `apiVersion: batch/v1\nkind: CronJob\nmetadata:\n  name: nuevo\n  namespace: ${ns}\nspec:\n  schedule: "0 3 * * *"\n  jobTemplate:\n    spec:\n      template:\n        spec:\n          restartPolicy: Never\n          containers:\n            - name: nuevo\n              image: busybox\n              command: ["date"]\n`,
  'jobs.batch': (ns) => `apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: nuevo\n  namespace: ${ns}\nspec:\n  template:\n    spec:\n      restartPolicy: Never\n      containers:\n        - name: nuevo\n          image: busybox\n          command: ["date"]\n`,
  'ingresses.networking.k8s.io': (ns) => `apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: nuevo\n  namespace: ${ns}\nspec:\n  rules:\n    - host: nuevo.ejemplo.com\n      http:\n        paths:\n          - path: /\n            pathType: Prefix\n            backend:\n              service:\n                name: nuevo\n                port:\n                  number: 80\n`,
};
let fresh = 0;
export async function createPage(c: Context, kind: string) {
  if (kind === 'namespaces') {
    const name = input({ placeholder: 'mi-equipo' });
    await form('Nuevo namespace', 'Crear', [field('Nombre', name), h('p', { class: 'muted' }, `Clúster: ${c.context}`)], async () => said(await about(c, 'create_namespace', { name: name.value.trim() })));
    return;
  }
  const ns = namespaceOf(c) || 'default';
  const apply = async () => {
    const text = editor.text;
    const would = await guided(() => about(c, 'apply', { text, ns: '', create: true, try_only: true }), c);
    if (!(await confirm('Aplicar', `${would.replaceAll(' (server dry run)', '')}\n\nClúster: ${c.context}`, 'Aplicar'))) return;
    const done = await about(c, 'apply', { text, ns: '', create: true });
    editor.say(done);
    said(done);
  };
  const editor = new YamlEditor((START[kind] ?? ((n: string) => `apiVersion: \nkind: ${singular(kind)}\nmetadata:\n  name: nuevo\n  namespace: ${n}\n`))(ns), false, apply);
  editor.tools.append(tip(button('Aplicar…', apply, { class: 'primary' }), 'Aplicar', 'submit'), h('span', { class: 'muted' }, `Se creará en ${c.context}. Si ya existe, se actualiza.`));
  openPage(`${idOf(c)}/new/${++fresh}`, `Nuevo · ${c.context}`, 'kubernetes', () => ({ el: editor.el, close: () => editor.close() }));
}

/** Sends a file of the project to a cluster. */
export async function applyFile(name: string, text: string, clusters: Context[]) {
  const able = clusters.filter((c) => !c.read_only);
  if (!able.length) throw new Error('No hay ningún clúster donde se pueda escribir. Añade uno en el panel de Kubernetes.');
  const to = h('select', {}, ...able.map((c, i) => h('option', { value: String(i), selected: c.current }, c.context)));
  const ns = input({ value: 'default' });
  const set = () => { ns.value = namespaceOf(able[Number(to.value)]) || 'default'; };
  to.addEventListener('change', set);
  set();
  let [c, place] = [able[0], ''];
  if (!(await form(`Aplicar ${name}`, 'Comprobar', [field('Clúster', to), field('Namespace, para lo que no diga el suyo', ns)], () => { c = able[Number(to.value)]; place = ns.value.trim(); }))) return;
  const would = await guided(() => about(c, 'apply', { text, ns: place, create: true, try_only: true }), c);
  if (await confirm(`Aplicar ${name}`, `${would.replaceAll(' (server dry run)', '')}\n\nClúster: ${c.context}`, 'Aplicar')) said(await about(c, 'apply', { text, ns: place, create: true }));
}

// ---------- A thing ----------

const TABS: Record<string, string> = { logs: 'Logs', shell: 'Terminal', data: 'Datos', describe: 'Descripción', pods: 'Pods', yaml: 'YAML', events: 'Eventos', history: 'Versiones' };

class ObjectPage implements Page {
  private readonly nav = h('nav', {});
  private readonly views = new Map<string, { el: HTMLElement; show?: () => unknown; close?: () => void }>();
  private readonly buttons = new Map<string, HTMLButtonElement>();
  readonly el = h('div', { class: 'page-tabs k8s-page' }, this.nav);
  private readonly args: { kind: string; ns: string; name: string };

  constructor(private readonly c: Context, private readonly kind: string, private readonly r: Row) {
    this.args = { kind, ns: r.ns, name: r.name };
    const logs = kind === 'pods' || RUNS.includes(kind);
    const tabs = [logs ? 'logs' : '', ENTERS.includes(kind) && !c.read_only ? 'shell' : '', ['configmaps', 'secrets'].includes(kind) ? 'data' : '', 'describe', r.more.labels || kind === 'nodes' ? 'pods' : '', 'yaml', 'events', ROLLS.includes(kind) ? 'history' : ''].filter(Boolean);
    for (const t of tabs) this.buttons.set(t, h('button', { 'aria-pressed': 'false', onclick: () => this.show(t) }, TABS[t]));
    this.nav.append(...this.buttons.values(), h('span', { class: 'spacer' }), h('span', { class: 'muted k8s-where' }, `${r.ns ? `${r.ns} · ` : ''}${c.context}`),
      h('button', { 'aria-haspopup': 'menu', onclick: (e: MouseEvent) => menuUnder(e.currentTarget as HTMLElement, actions(c, kind, [r], false)) }, 'Acciones ▾'));
  }

  show(tab: string) {
    if (!this.buttons.has(tab)) tab = [...this.buttons.keys()][0];
    let v = this.views.get(tab);
    if (!v) {
      v = this.make(tab);
      this.views.set(tab, v);
      this.el.append(v.el);
    }
    for (const [t, x] of this.views) x.el.hidden = t !== tab;
    for (const [t, b] of this.buttons) b.setAttribute('aria-pressed', String(t === tab));
    void v.show?.();
  }

  private make(tab: string): { el: HTMLElement; show?: () => unknown; close?: () => void } {
    const { c, r, kind } = this;
    if (tab === 'logs') {
      const { containers = [], init, labels = '' } = r.more;
      const one = kind === 'pods';
      return this.kindOfLogs(new LogView({ containers, init: one ? init : [], previous: one, open: (w) => api.socket('/ws/k8s/logs', { ...plain(c), ns: r.ns, ...(one ? { pod: r.name } : { labels }), container: w.container, previous: String(w.previous && one), times: String(w.times), tail: w.tail }) }, r.name));
    }
    if (tab === 'shell') {
      const v = new ShellView((container) => newTerminal(c, r.name, 'exec', { ns: r.ns, kind: kind === 'pods' ? '' : kind.split('.')[0], name: r.name, container }), r.more.containers ?? [], (e, retry) => troubleView(e, retry, c));
      return { el: v.el, show: () => attempt(() => v.show()), close: () => v.close() };
    }
    if (tab === 'pods') {
      const table = new LiveTable<More>(feed(c), { open: (x) => objectPage(c, 'pods', x, 'logs'), menu: (rows) => actions(c, 'pods', rows) });
      table.watch({ kind: 'pods', ns: kind === 'nodes' ? '' : r.ns, labels: r.more.labels, node: kind === 'nodes' ? r.name : '' });
      return { el: h('div', { class: 'page' }, h('div', { class: 'page-body' }, table.el), h('div', { class: 'result-foot' }, table.status)), close: () => table.stop() };
    }
    if (tab === 'yaml') return this.yaml();
    // The rest is text or a table that is read when asked for.
    const body = h('div', { class: 'k8s-text' });
    const tools = h('div', { class: 'page-tools' });
    const read = async () => {
      if (!body.children.length) body.replaceChildren(h('p', { class: 'hint' }, 'Leyendo…'));
      try { body.replaceChildren(...await this.read(tab, read)); } catch (e) { body.replaceChildren(troubleView(e as Error, read, c)); }
    };
    tools.append(iconButton('refresh', 'Volver a leer', () => attempt(read)));
    if (tab === 'describe') tools.append(iconButton('copy', 'Copiar', () => attempt(() => copy(body.textContent ?? ''))));
    if (tab === 'data' && !c.read_only) tools.append(button('Añadir una clave…', () => this.edit('', '', read)));
    if (tab === 'data' && kind === 'secrets') tools.append(h('span', { class: 'muted' }, 'Los valores están ocultos hasta que los pidas'));
    return { el: h('div', { class: 'page' }, tools, body), show: read };
  }
  private kindOfLogs(v: LogView) { return { el: v.el, show: () => attempt(() => v.show()), close: () => v.close() }; }

  private async read(tab: string, again: () => Promise<void>): Promise<HTMLElement[]> {
    const { c, args } = this;
    if (tab === 'describe') {
      const text = await about(c, 'describe', args);
      // The names of the fields stand out.
      const el = h('pre', { class: 'text-view', tabindex: '0' });
      for (const line of text.split('\n')) {
        const m = /^( *)([A-Z][\w ./()-]*:)(.*)$/.exec(line);
        if (m) el.append(m[1], h('span', { class: 'j-key' }, m[2]), h('span', { class: /\b(CrashLoopBackOff|Error|Failed|BackOff|OOMKilled|ImagePull\w*|ErrImage\w*)\b/.test(m[3]) ? 'k8s-bad' : '' }, m[3]), '\n');
        else el.append(/^\s+Warning\s/.test(line) ? h('span', { class: 'k8s-bad' }, line) : line, '\n');
      }
      return [el];
    }
    if (tab === 'events') {
      const { rows } = await about<{ rows: Row[] }>(c, 'events', { ns: this.r.ns, name: this.r.name, uid: '' });
      if (!rows.length) return [h('p', { class: 'hint' }, 'No hay eventos recientes. Kubernetes los guarda una hora.')];
      return rows.map((e) => h('div', { class: `k8s-event${e.state === 'warn' ? ' is-warn' : ''}` }, h('strong', {}, e.cells[1]), ` ${e.cells[3]}`, h('div', { class: 'muted' }, `${new Date(e.cells[5].slice(1)).toLocaleString(locale)}${Number(e.cells[4]) > 1 ? ` · ${e.cells[4]} veces` : ''}`)));
    }
    if (tab === 'history') {
      const lines = (await about(c, 'history', args)).split('\n').map((l) => /^(\d+)\s+(.*)$/.exec(l)).filter((m) => !!m).reverse();
      return lines.map(([, n, why], i) => h('div', { class: 'k8s-event k8s-version' }, h('span', {}, h('strong', {}, `Versión ${n}`), ` ${i === 0 ? '(actual) ' : ''}${why === '<none>' ? '' : why}`),
        i === 0 || c.read_only ? null : button('Volver a esta…', async () => {
          if (!(await confirm(`Volver a la versión ${n}`, `${titled(this.kind, this.r)} tendrá otra vez lo que tenía entonces.\nClúster: ${c.context}`, 'Volver'))) return;
          said(await about(c, 'undo', { ...args, revision: Number(n) }));
          await again();
        })));
    }
    const { data, binary, encoded } = await about<{ data: Record<string, string> | null; binary: Record<string, string> | null; encoded: boolean }>(c, 'data', args);
    const bytes = (v: string) => { try { return Uint8Array.from(atob(v), (x) => x.charCodeAt(0)); } catch { return new Uint8Array(); } };
    const all = [...Object.entries(data ?? {}).map(([k, v]) => ({ k, raw: encoded ? bytes(v) : null, v })), ...Object.entries(binary ?? {}).map(([k, v]) => ({ k, raw: bytes(v), v: '' }))];
    if (!all.length) return [h('p', { class: 'hint' }, 'No tiene datos.')];
    return all.sort((a, b) => a.k.localeCompare(b.k)).map(({ k, raw, v }) => {
      let value: string | null = v;
      if (raw) try { value = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { value = null; }
      const box = h('pre', { class: 'text-view' });
      const show = (on: boolean) => { box.textContent = value === null ? `Contenido binario, ${raw!.length} bytes` : on ? value : '••••••••'; };
      let on = !encoded;
      show(on);
      const eye = h('button', { onclick: () => { on = !on; show(on); eye.textContent = on ? 'Ocultar' : 'Mostrar'; } }, 'Mostrar');
      return h('section', { class: 'k8s-value' }, h('div', { class: 'page-actions' }, h('strong', { class: 'mono' }, k), h('span', { class: 'spacer' }), encoded && value !== null ? eye : null, value !== null ? iconButton('copy', `Copiar ${k}`, () => attempt(() => copy(value!))) : null,
        c.read_only || value === null ? null : button('Editar…', () => this.edit(k, value!, again)),
        c.read_only ? null : button('Quitar…', async () => { if (await confirm(`Quitar ${k}`, `Se quitará de ${this.r.name}, en ${c.context}.`, 'Quitar')) { await about(c, 'set_data', { ...args, key: k }); await again(); } })), box);
    });
  }

  private async edit(key: string, value: string, again: () => Promise<void>) {
    const name = input({ value: key, disabled: !!key });
    const text = area(value, 12);
    await form(key ? `Editar ${key}` : 'Añadir una clave', 'Guardar', [field('Clave', name), field('Valor', text), h('p', { class: 'muted' }, `Se guarda en ${this.r.name}, en ${this.c.context}. Los pods que lo usan como variables de entorno no lo ven hasta reiniciarse.`)], async () => {
      if (!name.value.trim()) throw new Error('Escribe la clave');
      await about(this.c, 'set_data', { ...this.args, key: name.value.trim(), value: text.value });
      await again();
    });
  }

  private yaml() {
    const { c, args } = this;
    let before = '';
    const load = async () => {
      try {
        before = await about(c, 'yaml', args);
        editor.text = before;
        editor.say(c.read_only ? 'Solo lectura' : `Se puede editar. ${keyText('submit')} revisa los cambios y los aplica`);
      } catch (e) { editor.say((e as Error).message); throw e; }
    };
    const reload = async () => { if (editor.text === before || await confirm('Volver a leer', 'Se perderán los cambios que no has aplicado.', 'Volver a leer')) await load(); };
    const apply = async () => {
      const mine = editor.text;
      if (mine === before) return toast('No has cambiado nada.');
      const now = await guided(() => about(c, 'yaml', args), c);
      if (essence(now) !== essence(before)) {
        editor.say('Alguien lo ha cambiado desde que lo abriste');
        return void dialog({ title: 'Alguien lo ha cambiado', ok: 'Leer lo nuevo', body: [h('p', {}, 'En el clúster ya no está como cuando lo abriste. Lo tuyo se copiará, para que puedas pegarlo encima de lo nuevo.')], submit: async () => { await copy(mine).catch(() => {}); await load(); } });
      }
      // Only what the cluster writes by itself has changed: its version is the one to replace.
      const [was, is] = [versionOf(before), versionOf(now)];
      const text = was && is ? mine.replace(`  resourceVersion: ${was}`, `  resourceVersion: ${is}`) : mine;
      await guided(() => about(c, 'apply', { text, ns: args.ns, try_only: true }), c);
      if (await review(`Aplicar los cambios de ${args.name} en ${c.context}`, essence(before), essence(mine), () => about(c, 'apply', { text, ns: args.ns }))) { toast('Cambios aplicados.'); await load(); }
    };
    const editor = new YamlEditor('', c.read_only, apply);
    editor.tools.append(...(c.read_only ? [] : [tip(button('Revisar y aplicar…', apply, { class: 'primary' }), 'Revisar y aplicar', 'submit')]), iconButton('refresh', 'Volver a leer', () => attempt(reload)), iconButton('copy', 'Copiar', () => attempt(() => copy(editor.text))));
    editor.say('Leyendo…');
    attempt(load);
    return { el: editor.el, show: () => editor.editor.focus(), close: () => editor.close() };
  }

  close() { for (const v of this.views.values()) v.close?.(); }
}
export function objectPage(c: Context, kind: string, r: Row, tab: string) {
  const page = openPage(`${idOf(c)}/${kind}/${r.key}`, r.name, 'kubernetes', () => new ObjectPage(c, kind, r));
  page.show(tab);
}
