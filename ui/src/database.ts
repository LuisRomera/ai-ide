import { keyIs, keyText } from './commands';
import * as monaco from 'monaco-editor';
import { api, ApiError, Connection, Driver, project } from './api';
import { Doc, onDocLoaded, schemes } from './docs';
import { attempt, confirm, copy, dialog, h, icon, iconButton, menu, MenuItem, menuUnder, toast } from './dom';
import { basename } from './api';
import { choose } from './git';
import { begin, Rows, setRunning, showLog, showProgress, showRows, showTable, View } from './results';
import { aliases, losses, needsPsql, script, Statement, statementAt, statements, unfinished } from './sql';
import { elastic } from './services/elastic';
import { jms } from './services/jms';
import { kafka } from './services/kafka';
import { mongo } from './services/mongo';
import { redis } from './services/redis';
import { check, plural, Service } from './services/common';
import { pieceAt, pieces } from './services/consoles';
import { activeDoc, activeEditor, dropPages, dropUri, openFile, openUri, redrawBanners } from './tabs';
import { adopt } from './terminal';

interface Info { product: string; quote: string; fold: 'lower' | 'upper' | '' }
interface Place { catalog: string | null; schema: string | null; current: boolean; system: boolean }
interface Table { name: string; view: boolean }
interface TableColumn { name: string; type: string; nullable: boolean; primary: boolean; foreign: string | null }
type Names = Record<string, string[]>;

/** What is not a SQL database, by its kind. */
const SERVICES: Record<string, Service> = { kafka, mongodb: mongo, redis, elastic, jms };
const kindOf = (driver: string) => drivers.find((d) => d.id === driver)?.kind ?? (driver === 'jms-custom' ? 'jms' : 'jdbc');
const serviceOf = (c: Connection): Service | undefined => SERVICES[kindOf(c.driver)];

const PAGE = 500;
let connections: Connection[] = [];
let drivers: Driver[] = [];
/** Connections this page knows to be open. */
const open = new Map<string, { info: Info; places?: Promise<Place[]>; names?: Promise<Names> }>();

// ---------- Talking to the databases ----------

const connecting = new Map<string, Promise<Info>>();

/** Opens a connection, downloading its driver and asking for the password if necessary. */
function connect(c: Connection): Promise<Info> {
  const known = open.get(c.id);
  if (known) return Promise.resolve(known.info);
  let p = connecting.get(c.id);
  if (!p) {
    p = doConnect(c).then((info) => { open.set(c.id, { info }); draw(); return info; }).finally(() => connecting.delete(c.id));
    connecting.set(c.id, p);
  }
  return p;
}

async function doConnect(c: Connection): Promise<Info> {
  // It may be open already, from before this page was loaded.
  try { return await request<Info>(c, 'info'); } catch (e) { if (!is(e, 'closed')) throw e; }
  let password = once.get(c.id);
  once.delete(c.id);
  for (;;) {
    try {
      return await api.db<Info>('connect', { id: c.id, password });
    } catch (e) {
      if (is(e, 'driver')) await install(c);
      else if (is(e, 'password')) password = await askPassword(c);
      else throw new Error(explain((e as Error).message, c));
    }
  }
}

/** Says something that needs no answer, unless the connection is gone. */
export function tell(c: Connection, op: string, args: object = {}) { if (open.has(c.id)) request(c, op, args).catch(() => {}); }
export async function keepOptions(c: Connection, options: Record<string, string>) {
  Object.assign(c, await api.db<Connection>('save', { connection: { ...plain(c), options: { ...c.options, ...options } } }));
}

const is = (e: unknown, code: string) => (e as Error).message === code;
const request = <T>(c: Connection, op: string, args: object = {}) => api.db<T>('ask', { request: { ...args, op, connection: c.id } });

/** Asks something about a connection, opening it first or again if it was lost. */
export async function ask<T>(c: Connection, op: string, args: object = {}): Promise<T> {
  await connect(c);
  try {
    return await request<T>(c, op, args);
  } catch (e) {
    if (!is(e, 'closed') && !/se ha cerrado de forma inesperada/.test((e as ApiError).said ?? '')) throw e;
    open.delete(c.id);
    // What was running may have had an effect, so only what never started is tried again.
    if (!is(e, 'closed')) { draw(); throw e; }
    await connect(c);
    return request<T>(c, op, args);
  }
}

async function install(c: Connection) {
  const code = await adopt(await api.db('install', { root: project.root, connection: c }));
  if (code !== 0) throw new Error('No se pudo descargar el conector. Mira el terminal');
}

async function askPassword(c: Connection): Promise<string> {
  const input = h('input', { type: 'password', autocomplete: 'off' });
  const remember = h('input', { type: 'checkbox' });
  const ok = await dialog({ title: `Contraseña de ${c.name}`, ok: 'Conectar', body: [h('label', {}, c.user ? `Usuario ${c.user}` : 'Contraseña', input), h('label', { class: 'check' }, remember, 'Guardar la contraseña')],
    submit: async () => { if (remember.checked) Object.assign(c, await api.db<Connection>('save', { connection: { ...plain(c), password: input.value } })); } });
  if (!ok) throw new Error('Conexión cancelada');
  return input.value;
}

/** Adds what to do to some messages that do not say it. */
function explain(message: string, c: Connection) {
  if (c.driver === 'mssql' && /PKIX|certificate|SSL/i.test(message)) return `${message}\nSi confías en ese servidor, añade ;trustServerCertificate=true al final de la URL.`;
  if (c.driver === 'mysql' && /Public Key Retrieval/i.test(message)) return `${message}\nSi confías en esa red, añade ?allowPublicKeyRetrieval=true al final de la URL.`;
  if (/PKIX|unable to find valid certification|No (name|subject alternative)/i.test(message) && ['redis', 'elastic'].includes(kindOf(c.driver))) return `${message}\nSi confías en ese servidor, marca «Aceptar cualquier certificado» al editar la conexión.`;
  if (kindOf(c.driver) === 'elastic' && /header parser received no bytes|unexpected content|EOF reached/i.test(message)) return 'El servidor no responde por HTTP. Si usa https, marca «Conexión cifrada (TLS)»; si acaba de arrancar, espera un poco.';
  if (kindOf(c.driver) === 'kafka' && /node assignment|Timed? ?out/i.test(message)) return 'El servidor de Kafka no responde. Comprueba la dirección, si pide cifrado (SSL) o contraseña (SASL), y que este equipo llegue a las direcciones que anuncia.';
  return message;
}

const plain = ({ id, name, driver, url, user, artifacts, options }: Connection): Connection => ({ id, name, driver, url, user, ...(artifacts ? { artifacts } : {}), ...(options ? { options } : {}) });

// ---------- Panel ----------

const list = h('div', { class: 'db-tree', role: 'tree', 'aria-label': 'Bases de datos' });
export const databasePanel = h('section', { class: 'panel' },
  h('header', {}, h('span', { class: 'panel-title' }, 'Bases de datos'), iconButton('plus', 'Nueva conexión', () => attempt(newConnection)),
    iconButton('terminal', 'Abrir una consola', () => attempt(consoleHere)), iconButton('refresh', 'Actualizar', () => attempt(refreshAll))), list);

let loaded = false;
export async function loadDatabases() {
  if (loaded) return;
  await reload();
}
async function reload() {
  ({ connections, drivers } = await api.databases());
  loaded = true;
  draw();
}
async function refreshAll() {
  for (const o of open.values()) o.places = o.names = undefined;
  nodes.clear();
  await reload();
}

interface Node { el: HTMLElement; toggle: (to?: boolean) => Promise<void> }
const nodes = new Map<string, Node>();
/** Branches the user has open, to keep them when the tree is drawn again. */
const expanded = new Set<string>();

export function row(key: string, depth: number, content: (globalThis.Node | string)[], act: { load?: () => Promise<HTMLElement[]>; open?: () => unknown; menu?: () => (MenuItem | null)[]; class?: string; title?: string; /** Opens with one click. */ quick?: boolean }): HTMLElement {
  const kids = h('div', { role: 'group', hidden: true });
  const twist = h('span', { class: 'twist' }, act.load ? icon('chevron') : null);
  let ready = false;
  const toggle = async (to = kids.hidden) => {
    if (!act.load) return;
    if (to && !ready) {
      line.classList.add('loading');
      try { kids.replaceChildren(...await act.load()); } catch (e) { expanded.delete(key); throw e; } finally { line.classList.remove('loading'); }
      ready = true;
      if (!kids.children.length) kids.append(h('div', { class: 'hint', style: `padding:2px 8px 2px ${26 + depth * 14}px` }, 'Vacío'));
    }
    kids.hidden = !to;
    twist.classList.toggle('open', to);
    line.setAttribute('aria-expanded', String(to));
    if (to) expanded.add(key); else expanded.delete(key);
  };
  const line = h('div', { class: `row ${act.class ?? ''}`, role: 'treeitem', tabindex: '-1', title: act.title, 'aria-level': depth + 1, 'aria-expanded': act.load ? false : undefined, style: `padding-left:${8 + depth * 14}px`,
    onclick: (e: MouseEvent) => { if (!act.open || twist.contains(e.target as HTMLElement)) attempt(() => toggle()); else if (act.quick) attempt(act.open); },
    ondblclick: (e: MouseEvent) => { if (act.open && !act.quick && !twist.contains(e.target as HTMLElement)) attempt(act.open); },
    oncontextmenu: (e: MouseEvent) => { e.preventDefault(); line.focus(); if (act.menu) menu(e.clientX, e.clientY, act.menu()); },
    onkeydown: (e: KeyboardEvent) => {
      const rows = [...line.closest('.db-tree')!.querySelectorAll<HTMLElement>('.row')].filter((r) => r.offsetParent);
      const at = rows.indexOf(line);
      if (e.key === 'ArrowDown') rows[at + 1]?.focus();
      else if (e.key === 'ArrowUp') rows[at - 1]?.focus();
      else if (e.key === 'ArrowRight') { if (act.load && kids.hidden) attempt(() => toggle(true)); else rows[at + 1]?.focus(); }
      else if (e.key === 'ArrowLeft') { if (!kids.hidden) attempt(() => toggle(false)); else line.parentElement!.parentElement!.previousElementSibling?.matches('.row') && (line.parentElement!.parentElement!.previousElementSibling as HTMLElement).focus(); }
      else if (keyIs(e, 'list-open')) attempt(() => (act.open ? act.open() : toggle()));
      else if (keyIs(e, 'list-menu')) { const b = line.getBoundingClientRect(); if (act.menu) menu(b.left + 40, b.bottom, act.menu()); }
      else return;
      e.preventDefault();
      e.stopPropagation();
    } }, twist, ...content);
  const el = h('div', {}, line, kids);
  nodes.set(key, { el, toggle });
  if (expanded.has(key)) attempt(() => toggle(true));
  return el;
}
export const label = (name: string, detail = '') => [h('span', { class: 'name' }, name), ...(detail ? [h('span', { class: 'dir' }, detail)] : [])];

function draw() {
  if (!loaded) return;
  if (!connections.length) {
    list.replaceChildren(h('div', { class: 'hint' }, h('p', {}, 'Conéctate a PostgreSQL, MySQL, SQLite, SQL Server, Oracle y muchas más, o a Kafka, MongoDB, Redis, Elasticsearch y JMS. El conector se descarga solo.'), h('button', { class: 'primary', onclick: () => attempt(newConnection) }, 'Nueva conexión')));
    return;
  }
  list.replaceChildren(...connections.map((c) => {
    const known = nodes.get(c.id);
    const el = known?.el ?? row(c.id, 0, [icon(['kafka', 'jms'].includes(kindOf(c.driver)) ? 'server' : 'database'), ...label(c.name, driverName(c))], {
      load: () => placeRows(c), title: `${c.name}\n${c.url}`,
      menu: () => [
        ...(consoleOf(c) ? [{ label: serviceOf(c) ? 'Abrir consola' : 'Abrir consola SQL', run: () => openConsole(c) }] : []), ...(serviceOf(c)?.menu?.(c) ?? []), { label: 'Actualizar', run: () => refresh(c) }, null,
        { label: 'Desconectar', disabled: !open.has(c.id), run: () => disconnect(c) }, { label: 'Editar…', run: () => edit(c) },
        { label: 'Duplicar…', run: () => edit({ ...plain(c), id: '', name: `${c.name} (copia)`, options: Object.fromEntries(Object.entries(c.options ?? {}).filter(([, v]) => v !== HIDDEN)) }) }, null, { label: 'Quitar…', danger: true, run: () => forget(c) }],
    });
    el.firstElementChild!.classList.toggle('connected', open.has(c.id));
    return el;
  }));
  list.querySelector<HTMLElement>('.row')?.setAttribute('tabindex', '0');
}
const driverName = (c: Connection) => drivers.find((d) => d.id === c.driver)?.name ?? 'JDBC';

/** Rows of a tree that will be asked for again. */
export function forgetRows(key: string, closed = false) {
  for (const k of [...nodes.keys()]) if (k === key || k.startsWith(`${key}/`)) nodes.delete(k);
  if (closed) for (const k of [...expanded]) if (k === key || k.startsWith(`${key}/`)) expanded.delete(k);
}
export const openRow = (key: string) => nodes.get(key)?.toggle(true);

function drop(c: Connection) {
  const o = open.get(c.id);
  if (o) o.places = o.names = undefined;
  forgetRows(c.id);
}
export async function refresh(c: Connection) { drop(c); draw(); }
async function disconnect(c: Connection) {
  dropPages(`view:${c.id}/`);
  await api.db('disconnect', { id: c.id });
  open.delete(c.id);
  drop(c);
  for (const k of [...expanded]) if (k === c.id || k.startsWith(`${c.id}/`)) expanded.delete(k);
  draw();
}
async function forget(c: Connection) {
  if (!(await confirm('Quitar la conexión', `Se borrarán la conexión ${c.name} y el texto de su consola. La base de datos no se toca.`, 'Quitar'))) return;
  dropPages(`view:${c.id}/`);
  await api.db('remove', { id: c.id });
  open.delete(c.id);
  drop(c);
  dropUri(consoleUri(c));
  await reload();
}

const places = async (c: Connection) => { await connect(c); return (open.get(c.id)!.places ??= ask<Place[]>(c, 'schemas')); };
const placeName = (p: Place) => (p.schema !== null && p.catalog !== null ? `${p.catalog}.${p.schema}` : p.schema ?? p.catalog ?? '');

async function placeRows(c: Connection) {
  const service = serviceOf(c);
  if (service) return service.children(c);
  const all = await places(c);
  // A database without schemas shows its tables directly.
  if (all.length === 1 && all[0].schema === null) return tableRows(c, all[0], 1);
  const catalogs = new Set(all.map((p) => p.catalog)).size > 1;
  const order = (p: Place) => (p.current ? 0 : p.system ? 2 : 1);
  const sorted = [...all].sort((a, b) => order(a) - order(b) || placeName(a).localeCompare(placeName(b)));
  const rows = sorted.map((p) => {
    const key = `${c.id}/${placeName(p)}`;
    // The usual one opens by itself the first time.
    if (p.current && !nodes.has(key)) expanded.add(key);
    return row(key, 1, [icon('schema'), ...label(catalogs ? placeName(p) : p.schema ?? p.catalog ?? '')], { load: () => tableRows(c, p, 2), class: p.system ? 'system' : '' });
  });
  return rows;
}

async function tableRows(c: Connection, p: Place, depth: number) {
  const tables = await ask<Table[]>(c, 'tables', { catalog: p.catalog, schema: p.schema, system: p.system });
  return tables.map((t) => row(`${c.id}/${placeName(p)}/${t.name}`, depth, [icon(t.view ? 'view' : 'table'), ...label(t.name)], {
    load: () => columnRows(c, p, t, depth + 1), open: () => showData(c, p, t), title: `${t.name}\nDoble clic para ver los datos`,
    menu: () => [{ label: 'Ver los datos', key: keyText('list-open'), run: () => showData(c, p, t) }, { label: 'Abrir consola con SELECT', run: () => openConsole(c, `SELECT * FROM ${fullName(c, p, t.name)};`) }, null,
      { label: 'Copiar el nombre', run: () => copy(t.name) }, { label: 'Actualizar', run: () => refresh(c) }],
  }));
}

async function columnRows(c: Connection, p: Place, t: Table, depth: number) {
  const columns = await ask<TableColumn[]>(c, 'columns', { catalog: p.catalog, schema: p.schema, table: t.name });
  return columns.map((k) => row(`${c.id}/${placeName(p)}/${t.name}/${k.name}`, depth, [icon(k.primary ? 'key' : 'column'), ...label(k.name, `${k.type.toLowerCase()}${k.nullable ? '' : ' not null'}${k.foreign ? ` → ${k.foreign}` : ''}`)], {
    title: `${k.name}: ${k.type}${k.primary ? ', clave primaria' : ''}${k.foreign ? `, referencia a ${k.foreign}` : ''}`, menu: () => [{ label: 'Copiar el nombre', run: () => copy(k.name) }],
  }));
}

/** Quotes a name unless the database would read it the same without quotes. */
function quoted(c: Connection, name: string) {
  const { quote = '"', fold = '' } = open.get(c.id)?.info ?? {};
  const safe = fold === 'lower' ? /^[a-z_][a-z0-9_]*$/ : fold === 'upper' ? /^[A-Z][A-Z0-9_]*$/ : /^[A-Za-z_]\w*$/;
  if (!quote || (safe.test(name) && !RESERVED.has(name.toLowerCase()))) return name;
  const end = quote === '[' ? ']' : quote;
  return quote + name.replaceAll(end, end + end) + end;
}
const fullName = (c: Connection, p: Place, name: string) => [p.catalog, p.schema, name].filter((x, i) => x && (i !== 0 || p.schema === null || !p.current)).map((x) => quoted(c, x!)).join('.');

// ---------- The dialog for a connection ----------

type Fields = Record<'host' | 'port' | 'database' | 'file', string>;
const fill = (d: Driver, f: Fields) => {
  const url = d.url.replace(/\{(\w+)\}/g, (_, k: keyof Fields) => f[k]).replace(/;databaseName=$/, '');
  return d.id === 'rabbitmq' && !f.database ? url.replace(/\/$/, '') : url; // with the slash, the virtual host would have an empty name
};
/** Settings that only some kinds of connection have. */
interface Extra { key: string; label: string; type?: 'check' | 'area' | 'password'; choices?: [string, string][]; hint?: string; only?: string; /** Hidden until asked for. */ more?: boolean }
const EXTRAS: Record<string, Extra[]> = {
  kafka: [{ key: 'mechanism', label: 'Acceso', choices: [['', 'Sin contraseña'], ['PLAIN', 'SASL PLAIN'], ['SCRAM-SHA-256', 'SASL SCRAM-SHA-256'], ['SCRAM-SHA-512', 'SASL SCRAM-SHA-512']] }, { key: 'tls', label: 'Conexión cifrada (SSL)', type: 'check' },
    { key: 'registry', label: 'Registro de esquemas (Schema Registry), para mensajes en Avro', hint: 'http://localhost:8081', more: true }, { key: 'registryUser', label: 'Usuario del registro', more: true }, { key: 'registryPassword', label: 'Contraseña del registro', type: 'password', more: true },
    { key: 'properties', label: 'Otras propiedades del cliente de Kafka, una por línea', type: 'area', hint: 'ssl.truststore.location=/ruta/almacen.jks', more: true }],
  mongodb: [{ key: 'authSource', label: 'Base de datos del usuario (authSource)', hint: 'admin' }],
  redis: [{ key: 'insecure', label: 'Aceptar cualquier certificado', type: 'check' }],
  elastic: [{ key: 'insecure', label: 'Aceptar cualquier certificado', type: 'check' }],
  jms: [{ key: 'factory', label: 'Clase de ConnectionFactory', hint: 'com.ejemplo.jms.ConnectionFactoryImpl', only: 'jms-custom' }, { key: 'api', label: 'Versión de JMS', choices: [['jakarta', 'jakarta.jms (3.x)'], ['javax', 'javax.jms (1.1 y 2.0)']], only: 'jms-custom' },
    { key: 'properties', label: 'Propiedades del ConnectionFactory, una por línea', type: 'area', hint: 'nombre=valor' }],
};
/** What the server sends in place of a stored secret. */
const HIDDEN = '********';
/** Kinds whose URL says with its scheme whether the connection is encrypted. */
const SECURE: Record<string, [string, string]> = { redis: ['redis://', 'rediss://'], elastic: ['http://', 'https://'] };

/** The fields inside a URL, or null when it was written in another form. */
function parse(d: Driver, url: string): Partial<Fields> | null {
  const secure = SECURE[d.kind];
  if (secure && url.startsWith(secure[1])) url = secure[0] + url.slice(secure[1].length);
  const pattern = new RegExp(`^${d.url.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, (_, k) => (k === 'host' ? '(?<host>[^/;?]*?)' : k === 'port' ? '(?<port>\\d*)' : `(?<${k}>.*)`))}$`);
  return (pattern.exec(url) ?? (d.id === 'mssql' ? pattern.exec(`${url};databaseName=`) : d.id === 'rabbitmq' ? pattern.exec(`${url}/`) : null))?.groups ?? null;
}

export async function newConnection() { await loadDatabases(); return edit(); }

async function edit(c?: Connection): Promise<Connection | undefined> {
  await loadDatabases();
  const type = h('select', { 'aria-label': 'Tipo de base de datos' }, h('optgroup', { label: 'Bases de datos SQL' }, ...drivers.filter((d) => d.kind === 'jdbc').map((d) => h('option', { value: d.id }, d.name)), h('option', { value: 'custom' }, 'Otra (cualquiera con conector JDBC)')),
    h('optgroup', { label: 'Mensajería' }, ...drivers.filter((d) => ['kafka', 'jms'].includes(d.kind)).map((d) => h('option', { value: d.id }, d.name)), h('option', { value: 'jms-custom' }, 'JMS: otro broker')),
    h('optgroup', { label: 'NoSQL y búsqueda' }, ...drivers.filter((d) => ['mongodb', 'redis', 'elastic'].includes(d.kind)).map((d) => h('option', { value: d.id }, d.name))));
  type.value = c?.driver ?? 'postgresql';
  const input = (props: object = {}) => h('input', { spellcheck: 'false', autocomplete: 'off', ...props });
  const name = input({ value: c?.name ?? '' });
  const [host, port, database, file] = [input({ value: 'localhost' }), input({ inputmode: 'numeric' }), input(), input()];
  const url = input({ value: c?.url ?? '', class: 'mono' });
  const user = input({ value: c?.user ?? '' });
  const password = input({ type: 'password', autocomplete: 'new-password', placeholder: c?.has_password ? 'Guardada; escribe para cambiarla' : '' });
  const remember = h('input', { type: 'checkbox', checked: c ? c.has_password : true });
  const artifacts = h('textarea', { rows: '2', class: 'mono', spellcheck: 'false', value: c?.artifacts ?? '', placeholder: 'grupo:artefacto:versión' });
  const field = (text: string, el: HTMLElement) => h('label', {}, text, el);
  const server = h('div', { class: 'db-server' }, field('Servidor', host), field('Puerto', port));
  const databaseName = h('span');
  const databaseField = h('label', {}, databaseName, database);
  const secure = check('Conexión cifrada (TLS)', /^(rediss|https):/.test(c?.url ?? ''));
  const extras = h('div', { class: 'db-form' });
  let boxes = new Map<string, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>();
  const extra = (key: string) => boxes.get(key)?.value ?? '';
  const drawExtras = () => {
    const kept = c?.driver === type.value ? c.options ?? {} : {};
    boxes = new Map();
    const list = (EXTRAS[kindOf(type.value)] ?? []).filter((x) => !x.only || x.only === type.value);
    const make = (x: Extra) => {
      if (x.type === 'check') { const { box, el } = check(x.label, kept[x.key] === 'true'); boxes.set(x.key, box); return el; }
      const el = x.choices ? h('select', { onchange: () => layout() }, ...x.choices.map(([v, t]) => h('option', { value: v }, t))) : x.type === 'area' ? h('textarea', { rows: '2', class: 'mono', spellcheck: 'false', placeholder: x.hint }) : input({ type: x.type ?? 'text', autocomplete: 'off', placeholder: x.hint });
      el.value = kept[x.key] ?? x.choices?.[0][0] ?? '';
      boxes.set(x.key, el);
      return field(x.label, el);
    };
    const more = list.filter((x) => x.more);
    extras.replaceChildren(...list.filter((x) => !x.more).map(make), ...(more.length ? [h('details', { open: more.some((x) => kept[x.key]) }, h('summary', {}, icon('chevron'), 'Registro de esquemas y otras propiedades'), h('div', { class: 'db-form' }, ...more.map(make)))] : []));
  };
  const options = () => Object.fromEntries([...Object.entries(c?.driver === type.value ? c.options ?? {} : {}).filter(([k]) => k === 'queues' || k === 'topics'), ...[...boxes].map(([k, el]) => [k, el instanceof HTMLInputElement && el.type === 'checkbox' ? (el.checked ? 'true' : '') : el.value.trim()])].filter(([, v]) => v));
  const fileField = h('div', {}, field('Archivo', file), h('p', { class: 'muted' }, 'Ruta en la máquina donde se ejecuta el IDE. Si no existe, se crea.'));
  const custom = h('div', {}, field('Conector: coordenadas de Maven o rutas de archivos .jar, una por línea', artifacts), h('p', { class: 'muted' }, 'Pon también las librerías que necesite el conector, si no las incluye.'));
  const accessNote = h('p', { class: 'muted' });
  const access = h('div', {}, h('div', { class: 'db-access' }, field('Usuario', user), field('Contraseña', password)), h('label', { class: 'check' }, remember, 'Guardar la contraseña'),
    accessNote, h('p', { class: 'muted' }, 'Se guarda sin cifrar en la máquina donde se ejecuta el IDE, en un archivo que solo puede leer tu usuario.'));
  const note = h('p', { class: 'db-note', role: 'status' });
  const driver = () => drivers.find((d) => d.id === type.value);
  const fields = (): Fields => ({ host: host.value.trim(), port: port.value.trim(), database: database.value.trim(), file: file.value.trim() });
  const rebuild = () => { const d = driver(); if (!d) return; url.value = fill(d, fields()); if (secure.box.checked && SECURE[d.kind]) url.value = url.value.replace(...SECURE[d.kind]); };
  const read = () => {
    secure.box.checked = /^(rediss|https):/.test(url.value.trim());
    const found = driver() && parse(driver()!, url.value.trim());
    if (found) for (const [k, el] of Object.entries({ host, port, database, file })) if (found[k as keyof Fields] !== undefined) el.value = found[k as keyof Fields]!;
  };
  const layout = () => {
    const d = driver();
    server.hidden = !d?.url.includes('{host}');
    port.parentElement!.hidden = !d?.url.includes('{port}');
    databaseField.hidden = !d?.url.includes('{database}');
    fileField.hidden = !d?.url.includes('{file}');
    custom.hidden = !!d;
    databaseName.textContent = { ibmmq: 'Gestor de colas (queue manager)', rabbitmq: 'Host virtual (vacío, el predeterminado)', mongodb: 'Base de datos inicial' }[type.value] ?? 'Base de datos';
    secure.el.hidden = !SECURE[d?.kind ?? ''];
    access.hidden = ['sqlite', 'duckdb'].includes(type.value) || (d?.kind === 'kafka' && !extra('mechanism'));
    accessNote.textContent = d?.kind === 'elastic' ? 'Sin usuario, la contraseña se usa como clave de API. ' : d?.kind === 'redis' ? 'Deja el usuario vacío si solo hay contraseña. ' : '';
    note.textContent = d && !d.installed ? `El conector de ${d.name} (${d.download_mb} MB) se descargará de Maven Central al conectar.` : '';
  };
  type.addEventListener('change', () => {
    const d = driver();
    port.value = d?.port ? String(d.port) : '';
    user.value = d?.user ?? '';
    if (!file.value) file.value = `${project.root}/`;
    drawExtras();
    if (d) rebuild(); else url.value = type.value === 'custom' ? 'jdbc:' : '';
    layout();
  });
  for (const el of [host, port, database, file]) el.addEventListener('input', rebuild);
  url.addEventListener('input', read);
  secure.box.addEventListener('change', rebuild);
  if (c) { drawExtras(); read(); } else type.dispatchEvent(new Event('change'));
  if (!file.value) file.value = `${project.root}/`;
  layout();

  const value = (): Connection => ({ id: c?.id ?? '', driver: type.value, url: url.value.trim(), user: access.hidden ? '' : user.value.trim(), artifacts: driver() ? '' : artifacts.value.trim(),
    // Without a user nothing else would say that a password is needed.
    options: { ...options(), ...(!access.hidden && !user.value.trim() && (password.value || c?.options?.ask) && !remember.checked ? { ask: 'true' } : {}) },
    name: name.value.trim() || database.value.trim().split(/[?;]/)[0] || (fileField.hidden ? '' : file.value.split('/').at(-1)) || driver()?.name || 'Base de datos' });
  /** Downloads the driver if it is missing. */
  const prepare = async (v: Connection) => {
    if (await api.db<boolean>('ready', { connection: v })) return;
    note.textContent = 'Descargando el conector. El terminal muestra el progreso…';
    await install(v);
    ({ drivers } = await api.databases());
    layout();
  };
  const test = h('button', { type: 'button', onclick: async () => {
    test.disabled = true;
    note.className = 'db-note';
    try {
      const v = value();
      await prepare(v);
      note.textContent = 'Conectando…';
      const info = await api.db<Info>('test', { connection: { ...v, ...(password.value || !c?.has_password ? { password: password.value } : {}) } });
      note.textContent = `Conexión correcta: ${info.product}`;
      note.classList.add('good');
    } catch (e) {
      note.textContent = explain((e as Error).message, value());
      note.classList.add('bad');
    }
    test.disabled = false;
  } }, 'Probar la conexión');

  let saved: Connection | undefined;
  await dialog({
    title: c?.id ? 'Editar la conexión' : 'Nueva conexión', ok: c?.id ? 'Guardar' : 'Conectar', wide: true,
    body: [h('div', { class: 'db-form' }, field('Tipo', type), field('Nombre', name), custom, server, secure.el, databaseField, fileField, access, extras, field('URL', url), note, h('div', {}, test))],
    submit: async () => {
      const v = value();
      const secret = password.value;
      await api.db('ready', { connection: v }); // reports a driver that cannot be right
      saved = await api.db<Connection>('save', { connection: { ...v, ...(remember.checked && (secret || !c?.has_password) ? { password: secret } : {}) }, forget: !remember.checked });
      if (secret && !remember.checked) once.set(saved.id, secret);
    },
  });
  if (!saved) return;
  if (c?.id) {
    // With another address or user, what was open no longer applies.
    dropPages(`view:${c.id}/`);
    await api.db('disconnect', { id: c.id }).catch(() => {});
    open.delete(c.id);
    drop(c);
  }
  await reload();
  const fresh = connections.find((x) => x.id === saved!.id)!;
  draw();
  redrawBanners();
  await nodes.get(fresh.id)!.toggle(true);
  return fresh;
}
/** A password typed for a connection that must not store it, used for the first connection only. */
const once = new Map<string, string>();

// ---------- Consoles ----------

const consoleOf = (c: Connection) => { const s = serviceOf(c); return s ? s.console : { extension: 'sql', language: 'sql', start: '', hint: '{key} ejecuta la consulta del cursor o la selección' }; };
const consoleUri = (c: Connection) => monaco.Uri.from({ scheme: 'db', path: `/${c.id}/${c.name.replace(/[\\/]/g, '-')}.${consoleOf(c)?.extension}` }).toString();
const idOf = (uri: string) => (uri.startsWith('db:') ? monaco.Uri.parse(uri).path.split('/')[1] : null);

schemes.db = async (raw) => {
  await loadDatabases();
  const id = idOf(raw)!;
  const c = connections.find((x) => x.id === id);
  const kind = c && consoleOf(c);
  if (!kind) throw new Error('Esa conexión ya no existe');
  return {
    content: (await api.db<string>('console', { id })) || kind.start, name: `${c.name}.${kind.extension}`, language: kind.language, store: (text) => api.db('save_console', { id, text }),
    banner: () => [icon('database'), `Consola de ${c.name}`, h('button', { onclick: () => attempt(runSql) }, 'Ejecutar'), h('span', { class: 'muted' }, kind.hint.replace('{key}', keyText('sql-run')))],
  };
};

async function openConsole(c: Connection, text = '') {
  await openUri(consoleUri(c));
  if (!text) return;
  const model = activeEditor().getModel()!;
  const last = model.getLineCount();
  const end = model.getLineMaxColumn(last);
  const lead = model.getValueLength() ? '\n' : '';
  activeEditor().executeEdits('sql', [{ range: new monaco.Range(last, end, last, end), text: lead + text }]);
  activeEditor().setPosition({ lineNumber: model.getLineCount(), column: 1 });
  activeEditor().revealLine(model.getLineCount());
}

/** Connections as names that can be told apart. */
const named = (list: Connection[]) => list.map((c, i) => (list.findIndex((x) => x.name === c.name) === i ? c.name : `${c.name} (${i + 1})`));
async function pick(title: string, fits: (c: Connection) => boolean): Promise<Connection | undefined> {
  await loadDatabases();
  if (!connections.some(fits)) { await newConnection(); return connections.filter(fits).at(-1); }
  const fitting = connections.filter(fits);
  if (fitting.length === 1) return fitting[0];
  const names = named(fitting);
  const name = await choose(title, 'Conexión', names, 'Usar');
  return name ? fitting[names.indexOf(name)] : undefined;
}
export async function consoleHere() {
  const c = await pick('Abrir una consola', (c) => !!consoleOf(c));
  if (c) await openConsole(c);
}

/** Which connection each .sql file of the project uses. */
const storage = () => `ai-ide.sql:${project.root}`;
const chosen = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(storage()) ?? '{}'); } catch { return {}; } };
const isSql = (c: Connection) => !serviceOf(c);
function use(path: string, c: Connection) {
  localStorage.setItem(storage(), JSON.stringify({ ...chosen(), [path]: c.id }));
  redrawBanners();
}
/** Sets up a connection for what is being done with a SQL file. */
async function newSql(): Promise<Connection | undefined> {
  const c = await newConnection();
  if (c && !isSql(c)) throw new Error('Esa conexión no entiende SQL. Elige una base de datos SQL');
  return c;
}
/** Asks for the connection of a file: one of those there are, or a new one. */
async function askConnection(title: string, ok: string, path: string, body: (c: Connection) => (HTMLElement | null)[] = () => []): Promise<Connection | undefined> {
  await loadDatabases();
  const fitting = connections.filter(isSql);
  if (!fitting.length) {
    const c = await newSql();
    // With something else to say, it is still to be seen before going on.
    if (!c) return undefined;
    use(path, c);
    return ok === 'Usar' ? c : askConnection(title, ok, path, body);
  }
  const names = named(fitting);
  const select = h('select', { onchange: () => draw() }, ...fitting.map((c, i) => h('option', { value: c.id }, `${names[i]} · ${driverName(c)}`)));
  select.value = chosen()[path] ?? '';
  if (!select.value) select.value = fitting[0].id;
  const rest = h('div', { class: 'db-form' });
  const now = () => fitting.find((c) => c.id === select.value)!;
  const draw = () => rest.replaceChildren(h('p', { class: 'muted mono db-url' }, now().url), ...body(now()).filter((x) => x !== null));
  draw();
  let another = false;
  const form = h('div', { class: 'db-form' }, h('div', { class: 'db-pick' }, h('label', {}, 'Base de datos', select),
    h('button', { type: 'button', onclick: (e: Event) => { another = true; (e.target as HTMLElement).closest('dialog')!.close(); } }, icon('plus'), 'Configurar otra…')), rest);
  const done = await dialog({ title, ok, wide: true, body: [form] });
  if (another) {
    const c = await newSql();
    if (c) use(path, c);
    return c && ok === 'Usar' ? c : askConnection(title, ok, path, body);
  }
  if (!done) return undefined;
  use(path, now());
  return now();
}
export async function pickConnection() {
  const d = activeDoc()!;
  return askConnection(`Base de datos para ${d.name}`, 'Usar', d.path);
}
const connectionOf = (d: { uri: string; path: string }) => connections.find((c) => c.id === (idOf(d.uri) ?? chosen()[d.path]));

// ---------- Running ----------

let running: Connection | null = null;
let stopped = false;
export const sqlRunning = () => !!running;
export async function stopSql() {
  stopped = true;
  if (running) await request(running, 'cancel');
}

interface Answer { results: (Partial<Rows> & { updated?: number })[]; ms: number }
const query = (c: Connection, sql: string, max = PAGE) => ask<Answer>(c, 'query', { sql, max });

async function busy<T>(c: Connection, work: () => Promise<T>): Promise<T> {
  if (running) throw new Error('Ya hay una consulta en marcha. Detenla o espera a que termine');
  running = c;
  stopped = false;
  setRunning(stopSql);
  try { return await work(); } finally { running = null; setRunning(null); }
}

/** Whether what is in the editor can be run against a connection. */
export const canRunQuery = () => { const d = activeDoc(); return !!d && (d.uri.startsWith('db:') || d.model.getLanguageId() === 'sql'); };

/** Runs the selection or, without one, the statement at the cursor. */
export async function runSql() {
  const d = activeDoc();
  if (!d) return;
  await loadDatabases();
  const c = connectionOf(d) ?? (await pickConnection());
  if (!c) return;
  const editor = activeEditor();
  const model = editor.getModel()!;
  const selection = editor.getSelection();
  const selected = selection && !selection.isEmpty() ? model.getValueInRange(selection) : '';
  const kind = kindOf(c.driver);
  const service = serviceOf(c)?.console;
  if (service) {
    const text = model.getValue();
    const one = selected ? null : pieceAt(kind, text, model.getOffsetAt(editor.getPosition()!));
    const all = selected ? pieces(kind, selected).map((p) => p.text) : one ? [one.text] : [];
    if (!all.length) return toast('No hay nada que ejecutar donde está el cursor.');
    return busy(c, async () => { await connect(c); begin(d.uri); await service.run(c, d.uri, all, () => stopped); });
  }
  let list: string[];
  if (selected) {
    // SQL Server runs batches: variables last until the end of one.
    list = c.driver === 'mssql' ? [selected] : statements(selected, c.driver).map((s) => s.text);
  } else {
    const s = statementAt(model.getValue(), model.getOffsetAt(editor.getPosition()!), c.driver);
    list = s ? [s.text] : [];
  }
  if (!list.length) return toast('No hay ninguna consulta donde está el cursor.');
  await busy(c, () => runAll(c, d.uri, list));
}

export const isSqlFile = (path: string) => /\.(sql|ddl|dml|pgsql)$/i.test(path);

/** Runs a whole file, after saying where and what it has. */
export async function runSqlFile(path: string) {
  await openFile(path);
  const d = activeDoc();
  if (d?.path !== path) return;
  const text = d.model.getValue();
  let list: Statement[] = [];
  const keep = check('Seguir con las demás si una consulta falla');
  const c = await askConnection(`Ejecutar ${basename(path)}`, 'Ejecutar', path, (c) => {
    list = script(text, c.driver);
    const lost = losses(list);
    return [
      h('p', {}, list.length ? `Se ejecutará el archivo entero: ${plural(list.length, 'consulta', 'consultas')}.` : 'El archivo no tiene ninguna consulta.'),
      lost.length ? h('div', { class: 'db-losses' }, h('p', {}, 'Borra o cambia tablas enteras:'), h('ul', { class: 'mono' }, ...lost.slice(0, 5).map((t) => h('li', {}, t))), lost.length > 5 ? h('p', { class: 'muted' }, `y ${lost.length - 5} más`) : null) : null,
      c.driver === 'postgresql' && needsPsql(text) ? h('p', { class: 'db-note bad' }, 'Este archivo tiene órdenes que solo entiende psql, como COPY … FROM stdin, y fallarán. Si es una copia de seguridad, expórtala con pg_dump --inserts.') : null,
      list.length > 1 ? keep.el : null,
    ];
  });
  if (!c) return;
  if (!list.length) return toast('El archivo no tiene ninguna consulta.');
  // While the dialog was open the text may have changed from the disk.
  const model = d.model;
  const lines = text === model.getValue() ? list.map((s) => model.getPositionAt(s.start).lineNumber) : undefined;
  await busy(c, () => runAll(c, d.uri, list.map((s) => s.text), { keep: keep.box.checked, path, lines }));
}
/** The bar above a SQL file: where it runs. */
function bar(d: Doc): (globalThis.Node | string)[] {
  const c = connectionOf(d);
  const pickHere = h('button', { class: 'db-chip', title: 'Elegir la base de datos de este archivo', onclick: () => attempt(async () => {
    await loadDatabases();
    const fitting = connections.filter(isSql);
    const names = named(fitting);
    menuUnder(pickHere, [...fitting.map((x, i) => ({ label: names[i], checked: x.id === connectionOf(d)?.id, run: () => use(d.path, x) })), fitting.length ? null : undefined, { label: 'Configurar otra…', run: async () => { const x = await newSql(); if (x) use(d.path, x); } }].filter((x) => x !== undefined));
  }) }, icon('database'), h('span', { class: 'name' }, c?.name ?? 'Elegir base de datos'), icon('chevron'));
  return [pickHere, h('button', { onclick: () => attempt(() => runSqlFile(d.path)) }, 'Ejecutar todo'), h('span', { class: 'muted' }, '{key} ejecuta la consulta del cursor o la selección'.replace('{key}', keyText('sql-run')))];
}

/** A whole file: whether to go on after an error, and where each statement is. */
interface Whole { keep: boolean; path: string; lines?: number[] }
/** Lines of the log that are kept: a dump may have thousands of statements. */
const LOG = 500;
/** Statements sent at once. The database gives back what it did in a moment, so that the progress is seen and it can be stopped. */
const BATCH = 200;

async function runAll(c: Connection, source: string, list: string[], file?: Whole) {
  await connect(c);
  begin(source);
  const log: { text: string; error?: boolean; go?: () => unknown }[] = [];
  const started = performance.now();
  let [shown, done, failed, drawn] = [0, 0, 0, 0];
  const short = (i: number) => `${file?.lines ? `${file.lines[i]}: ` : ''}${list[i].slice(0, 1000).replace(/\s+/g, ' ').slice(0, 120)}`;
  const go = (i: number) => { const line = file?.lines?.[i]; return line ? () => openFile(file!.path, { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 }) : undefined; };
  for (let i = 0; i < list.length && !stopped; ) {
    if (list.length > 1 && performance.now() - drawn > 100) { showProgress(`${i + 1} / ${list.length}`); drawn = performance.now(); }
    let answer: { done: Answer[]; error?: string };
    try { answer = await ask(c, 'script', { list: list.slice(i, i + BATCH), max: PAGE }); } catch (e) { answer = { done: [], error: (e as Error).message }; }
    for (const { results, ms } of answer.done) {
      const sql = list[i];
      done++;
      for (const r of results) {
        if (!r.columns) log.push({ text: `${short(i)}\n  ${r.updated === 1 ? '1 fila afectada' : `${r.updated} filas afectadas`} · ${ms} ms`, go: go(i) });
        // A long script must not leave a tab for each of its queries.
        else if (shown < 20) showRows(source, list.length > 1 || results.length > 1 ? `Resultado ${++shown}` : `Resultado de ${c.name}`, r as Rows, ms, again(c, source, sql, list.length === 1 && results.length === 1));
      }
      i++;
    }
    if (answer.error === undefined) continue;
    failed++;
    log.push({ text: `${short(i)}\n  ${answer.error}`, error: true, go: go(i) });
    i++;
    if (!file?.keep || !open.has(c.id)) break;
  }
  // What was left half done must not stay open for the next query.
  if (file && open.has(c.id) && unfinished(list.slice(0, done + failed))) {
    await query(c, 'ROLLBACK').then(() => log.push({ text: 'La transacción quedó sin terminar y se ha deshecho.', error: true }), () => {});
  }
  // One query that gives rows says enough with them.
  if (file && (list.length > 1 || log.length)) {
    const errors = log.filter((l) => l.error);
    const rest = log.filter((l) => !l.error);
    const cut = log.length > LOG;
    const total = `${done} de ${list.length} consultas ejecutadas en ${c.name} · ${failed ? plural(failed, 'error', 'errores') : 'sin errores'} · ${Math.round(performance.now() - started)} ms`;
    showLog(source, [{ text: stopped ? `${total} · detenido` : total, error: failed > 0 }, ...(cut ? [...errors.slice(0, LOG), ...rest.slice(-Math.max(0, LOG - errors.length))] : log)]);
  } else if (log.length) showLog(source, log);
  if (list.some((s) => /^\s*(create|alter|drop|rename)\b/i.test(s))) await refresh(c);
}

/** Reads more rows by asking again, so only for what surely changes nothing. */
function again(c: Connection, source: string, sql: string, alone: boolean, max = PAGE): (() => unknown) | undefined {
  if (!alone || !/^\s*(select|table|show|values)\b/i.test(sql) || /\binto\b|\bfor\s+(update|share)\b/i.test(sql)) return undefined;
  const more = max * 10;
  return () => busy(c, async () => {
    const { results, ms } = await query(c, sql, more);
    begin(source);
    showRows(source, `Resultado de ${c.name}`, results[0] as Rows, ms, again(c, source, sql, alone, more));
  });
}

async function showData(c: Connection, p: Place, t: Table, view: View = { where: '', order: '', descending: false }, max = PAGE) {
  await connect(c);
  const source = `${c.id}/${placeName(p)}/${t.name}`;
  const sql = `SELECT * FROM ${fullName(c, p, t.name)}${view.where ? ` WHERE ${view.where}` : ''}${view.order ? ` ORDER BY ${quoted(c, view.order)}${view.descending ? ' DESC' : ''}` : ''}`;
  await busy(c, async () => {
    // On an error, such as a wrong condition, what was on screen stays there.
    const { results, ms } = await query(c, sql, max);
    begin(source);
    showTable(source, t.name, results[0] as Rows, ms, view, (v, more) => showData(c, p, t, v, more ? max * 10 : PAGE));
  });
}

// ---------- Completion ----------

const WORDS = 'select from where join inner left right full outer cross on using group by order having limit offset fetch first rows only as distinct all union intersect except with recursive insert into values update set delete returning create table view index unique primary key foreign references default check constraint alter add column drop truncate and or not in exists between like is null case when then else end cast count sum avg min max coalesce asc desc begin commit rollback explain true false'.split(' ');
const RESERVED = new Set(WORDS.concat('user', 'to', 'for', 'grant', 'natural', 'session', 'date', 'time', 'timestamp', 'rows', 'row', 'rank', 'groups', 'option', 'comment', 'level', 'number', 'size', 'procedure', 'function', 'trigger', 'database', 'schema', 'current', 'end', 'any', 'some', 'interval', 'file', 'public', 'percent', 'plan', 'proc', 'read', 'rule', 'key', 'range', 'of', 'if', 'lock', 'match', 'over', 'partition', 'window'));
['public', 'count', 'min', 'max', 'sum', 'avg', 'add', 'date', 'comment', 'first', 'begin'].forEach((w) => RESERVED.delete(w));

async function namesOf(c: Connection): Promise<Names> {
  const o = open.get(c.id);
  if (!o) return {}; // typing must not open connections
  return (o.names ??= (async () => {
    const p = (await places(c)).find((x) => x.current);
    return p ? ask<Names>(c, 'names', { catalog: p.catalog, schema: p.schema }) : {};
  })().catch(() => ({})));
}

monaco.languages.registerCompletionItemProvider('sql', {
  triggerCharacters: ['.'],
  async provideCompletionItems(model, position) {
    const d = { uri: model.uri.toString(), path: activeDoc()?.path ?? '' };
    const c = connectionOf(d);
    const word = model.getWordUntilPosition(position);
    const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
    const kinds = monaco.languages.CompletionItemKind;
    // While a long query runs, waiting for the names would freeze the list.
    const names = c && running?.id !== c.id ? await namesOf(c) : {};
    const sql = model.getValue();
    const current = statementAt(sql, model.getOffsetAt(position), c?.driver ?? '')?.text ?? '';
    const used = aliases(current);
    const find = (table: string) => Object.keys(names).find((t) => t.toLowerCase() === table.toLowerCase());
    const columns = (t: string) => (names[t] ?? []).map((n) => ({ label: n, detail: t, kind: kinds.Field, insertText: quoted(c!, n), range, sortText: `0${n}` }));
    const before = /([\w$]+)["`\]]?\.["`[]?$/.exec(model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1));
    if (before) {
      const table = find(used.get(before[1].toLowerCase()) ?? before[1]);
      return { suggestions: table ? columns(table) : Object.keys(names).map((t) => ({ label: t, kind: kinds.Struct, insertText: quoted(c!, t), range })) };
    }
    const upper = /[A-Z]/.test(word.word) || (!word.word && /\b[A-Z]{4,}\b/.test(current));
    return { suggestions: [
      ...[...new Set(used.values())].map(find).filter((t) => t !== undefined).flatMap(columns),
      ...Object.keys(names).map((t) => ({ label: t, detail: 'tabla', kind: kinds.Struct, insertText: quoted(c!, t), range, sortText: `1${t}` })),
      ...WORDS.map((w) => { const k = upper ? w.toUpperCase() : w; return { label: k, kind: kinds.Keyword, insertText: k, range, sortText: `2${k}` }; }),
    ] };
  },
});
onDocLoaded.push((d) => {
  if (d.model.getLanguageId() !== 'sql' || d.external) return;
  d.banner = () => bar(d);
  // With a connection chosen before, the file gets its completion without opening the panel.
  if (!loaded && chosen()[d.path]) attempt(async () => { await loadDatabases(); redrawBanners(); });
});
