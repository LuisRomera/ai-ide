import { keyText } from '../commands';
import type { Connection } from '../api';
import { attempt, copy, h, icon, MenuItem, toast } from '../dom';
import { ask, label, refresh, row } from '../database';
import { openPage, Page, dropPages } from '../tabs';
import { area, Browser, button, check, columns, copyButton, download, facts, field, form, input, now, plural, poll, section, select, Service, sure, text, time, whole } from './common';
import { locale } from '../i18n';

interface Broker { id: number; host: string; rack: string | null; controller: boolean }
interface Topic { name: string; partitions: number; internal: boolean }
interface Partition { partition: number; start: number; end: number; leader: number | null; replicas: number[]; isr: number[] }
interface Message { partition: number; offset: number; time: number; key: string | null; value: string | null; headers: [string, string][]; size: number }
interface Lag { topic: string; partition: number; start: number | null; end: number | null; offset: number | null; lag: number | null; owner: string | null }
interface Config { name: string; value: string | null; changed: boolean; fixed: boolean }

const FORMATS: [string, string][] = [['auto', 'Automático'], ['string', 'Texto UTF-8'], ['int', 'Entero de 32 bits'], ['long', 'Entero de 64 bits'], ['double', 'Decimal (double)'], ['hex', 'Hexadecimal']];
const formats = (c: Connection, topic: string) => {
  const place = `ai-ide.kafka:${c.id}/${topic}`;
  let saved = { key: 'auto', value: 'auto' };
  try { saved = { ...saved, ...JSON.parse(localStorage.getItem(place) ?? '{}') }; } catch { /* as if nothing was saved */ }
  return { ...saved, keep: (key: string, value: string) => localStorage.setItem(place, JSON.stringify({ key, value })) };
};

export const kafka: Service = {
  children: async (c) => [
    row(`${c.id}/brokers`, 1, [icon('server'), ...label('Brokers')], { load: async () => (await ask<Broker[]>(c, 'brokers')).map((b) => row(`${c.id}/brokers/${b.id}`, 2, [icon('server'), ...label(b.host, `${b.id}${b.controller ? ', controlador' : ''}${b.rack ? `, ${b.rack}` : ''}`)], { open: () => configPage(c, { broker: String(b.id) }, `Broker ${b.id}`), title: 'Doble clic para ver su configuración' })) }),
    row(`${c.id}/topics`, 1, [icon('topic'), ...label('Temas')], { load: () => topicRows(c), menu: () => [{ label: 'Crear un tema…', run: () => createTopic(c) }, { label: 'Actualizar', run: () => refresh(c) }] }),
    row(`${c.id}/groups`, 1, [icon('group'), ...label('Consumidores')], { load: async () => (await ask<{ name: string; state: string }[]>(c, 'groups')).map((g) => row(`${c.id}/groups/${g.name}`, 2, [icon('group'), ...label(g.name, STATES[g.state] ?? g.state)], {
      open: () => groupPage(c, g.name), title: `${g.name}\nDoble clic para ver su retraso`,
      menu: () => [{ label: 'Ver offsets y retraso', key: keyText('list-open'), run: () => groupPage(c, g.name) }, { label: 'Cambiar los offsets…', run: () => changeOffsets(c, g.name) }, { label: 'Copiar el nombre', run: () => copy(g.name) }, null, { label: 'Borrar el grupo…', danger: true, run: () => deleteGroup(c, g.name) }],
    })) }),
  ],
  menu: (c) => [{ label: 'Crear un tema…', run: () => createTopic(c) }],
};
const STATES: Record<string, string> = { Empty: 'sin consumidores', Stable: 'activo', Dead: 'terminado', PreparingRebalance: 'repartiendo', CompletingRebalance: 'repartiendo' };

async function topicRows(c: Connection) {
  const all = await ask<Topic[]>(c, 'topics');
  return [...all.filter((t) => !t.internal), ...all.filter((t) => t.internal)].map((t) => row(`${c.id}/topics/${t.name}`, 2, [icon('topic'), ...label(t.name, String(t.partitions))], {
    class: t.internal ? 'system' : '', title: `${t.name}\n${plural(t.partitions, 'partición', 'particiones')}\nDoble clic para ver sus mensajes`, open: () => topicPage(c, t.name),
    load: async () => (await ask<Partition[]>(c, 'partitions', { topic: t.name })).map((p) => row(`${c.id}/topics/${t.name}/${p.partition}`, 3, [icon('column'), ...label(`Partición ${p.partition}`, `${p.start}–${p.end}`)], { open: () => topicPage(c, t.name, 'messages', p.partition), title: `Offsets ${p.start} a ${p.end}, líder ${p.leader ?? 'ninguno'}` })),
    menu: () => topicMenu(c, t.name),
  }));
}

const topicMenu = (c: Connection, topic: string): (MenuItem | null)[] => [
  { label: 'Ver los mensajes', key: keyText('list-open'), run: () => topicPage(c, topic) }, { label: 'Publicar un mensaje…', run: () => produce(c, topic) }, null,
  { label: 'Particiones', run: () => topicPage(c, topic, 'partitions') }, { label: 'Configuración', run: () => topicPage(c, topic, 'config') }, { label: 'Añadir particiones…', run: () => addPartitions(c, topic) }, { label: 'Copiar el nombre', run: () => copy(topic) }, null,
  { label: 'Vaciar el tema…', danger: true, run: async () => {
    if (!(await sure('Vaciar el tema', `Se borrarán todos los mensajes de ${topic}. No se puede deshacer.`, 'Vaciar', topic))) return;
    await ask(c, 'purge', { topic });
    toast('Tema vaciado');
    await refresh(c);
  } },
  { label: 'Borrar el tema…', danger: true, run: async () => {
    if (!(await sure('Borrar el tema', `Se borrarán ${topic} y todos sus mensajes. No se puede deshacer.`, 'Borrar', topic))) return;
    await ask(c, 'deleteTopic', { topic });
    dropPages(`view:${c.id}/topics/${topic}#`);
    await refresh(c);
  } },
];

async function createTopic(c: Connection) {
  const [name, partitions, replicas] = [input(), input({ value: '1', inputmode: 'numeric' }), input({ inputmode: 'numeric', placeholder: 'la del servidor' })];
  await form('Crear un tema', 'Crear', [field('Nombre', name), field('Particiones', partitions), field('Copias (replicación)', replicas)], async () => {
    if (!name.value.trim()) throw new Error('Falta el nombre');
    await ask(c, 'createTopic', { topic: name.value.trim(), partitions: whole(partitions.value, 'Particiones', 1), replicas: replicas.value.trim() ? whole(replicas.value, 'Copias', 1) : 0 });
    await refresh(c);
  });
}
async function addPartitions(c: Connection, topic: string) {
  const current = (await ask<Partition[]>(c, 'partitions', { topic })).length;
  const total = input({ value: String(current + 1), inputmode: 'numeric' });
  await form(`Añadir particiones a ${topic}`, 'Añadir', [field(`Total de particiones (ahora ${current})`, total), h('p', { class: 'muted' }, 'No se pueden quitar después. Los mensajes con la misma clave pueden pasar a otra partición.')], async () => {
    await ask(c, 'addPartitions', { topic, total: whole(total.value, 'Total', current + 1) });
    await refresh(c);
  });
}

async function produce(c: Connection, topic: string, from?: Partial<Message>) {
  const saved = formats(c, topic);
  const parts = await ask<Partition[]>(c, 'partitions', { topic });
  const partition = select([['', 'Automática'], ...parts.map((p): [string, string] => [String(p.partition), String(p.partition)])], '');
  const plain = FORMATS.filter(([f]) => f !== 'auto');
  // A value read as bytes is sent as bytes.
  const guess = (v: string | null | undefined, f: string) => (f === 'auto' ? (v?.startsWith('0x') ? 'hex' : 'string') : f);
  const key = input({ value: from?.key ?? '', class: 'mono' });
  const noKey = check('Sin clave', from ? from.key === null : false);
  const keyFormat = select(plain, guess(from?.key, saved.key));
  const headers = area((from?.headers ?? []).map(([k, v]) => `${k}=${v}`).join('\n'), 2, { placeholder: 'nombre=valor' });
  const value = area(from?.value ?? '', 10);
  const noValue = check('Sin valor (marca de borrado)', from ? from.value === null : false);
  const valueFormat = select(plain, guess(from?.value, saved.value));
  await form(`Publicar en ${topic}`, 'Publicar', [h('div', { class: 'db-access' }, field('Partición', partition), noKey.el), h('div', { class: 'db-access' }, field('Clave', key), field('Formato de la clave', keyFormat)),
    field('Cabeceras, una por línea', headers), field('Valor', value), h('div', { class: 'db-access' }, field('Formato del valor', valueFormat), noValue.el)], async () => {
    const at = await ask<{ partition: number; offset: number }>(c, 'produce', { topic, key: noKey.box.checked ? null : key.value, value: noValue.box.checked ? null : value.value, keyFormat: keyFormat.value, valueFormat: valueFormat.value,
      ...(partition.value ? { partition: Number(partition.value) } : {}), headers: pairs(headers.value) });
    toast(`Publicado en la partición ${at.partition}, offset ${at.offset}`);
  });
}
export const pairs = (lines: string) => lines.split('\n').filter((l) => l.trim()).map((l) => { const i = l.indexOf('='); if (i < 1) throw new Error(`Falta el nombre o el signo = en «${l}»`); return [l.slice(0, i).trim(), l.slice(i + 1)]; });

// ---------- A topic ----------

type Part = 'messages' | 'partitions' | 'config';
interface TopicPage extends Page { show: (part: Part, partition?: number) => void }

function topicPage(c: Connection, topic: string, part: Part = 'messages', partition?: number) {
  openPage<TopicPage>(`view:${c.id}/topics/${topic}#`, topic, 'topic', () => makeTopic(c, topic)).show(part, partition);
}

function makeTopic(c: Connection, topic: string): TopicPage {
  const messages = new Messages(c, topic);
  const parts: Record<Part, { title: string; el: HTMLElement; load: () => unknown }> = {
    messages: { title: 'Mensajes', el: messages.view.el, load: () => messages.start() },
    partitions: { title: 'Particiones', ...partitionsView(c, topic) },
    config: { title: 'Configuración', ...configView(c, { topic }) },
  };
  const buttons = Object.entries(parts).map(([id, p]) => h('button', { 'aria-pressed': 'false', 'data-part': id, onclick: () => show(id as Part) }, p.title));
  const show = (id: Part, partition?: number) => {
    for (const [k, p] of Object.entries(parts)) p.el.hidden = k !== id;
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.part === id)));
    if (partition !== undefined) messages.only = partition;
    attempt(parts[id].load);
  };
  return { el: h('div', { class: 'page-tabs' }, h('nav', {}, ...buttons, h('span', { class: 'spacer' }), button('Publicar…', () => produce(c, topic), { class: 'primary' })), ...Object.values(parts).map((p) => p.el)), show, close: () => messages.stop() };
}

class Messages {
  only: number | undefined;
  private list: Message[] = [];
  private started = false;
  private following: (() => void) | null = null;
  private readonly saved: ReturnType<typeof formats>;
  private readonly partition = select([['', 'Todas']], '', { 'aria-label': 'Partición' });
  private readonly from = select([['end', 'Los más recientes'], ['start', 'Desde el principio'], ['offset', 'Desde un offset'], ['time', 'Desde una fecha']], 'end', { 'aria-label': 'Desde dónde' });
  private readonly offset = input({ value: '0', inputmode: 'numeric', 'aria-label': 'Offset', class: 'short' });
  private readonly when = h('input', { type: 'datetime-local', value: now(Date.now() - 3_600_000), 'aria-label': 'Fecha' });
  private readonly max = input({ value: '100', inputmode: 'numeric', 'aria-label': 'Máximo de mensajes', class: 'short' });
  private readonly filter = input({ placeholder: 'Buscar en clave, valor y cabeceras', 'aria-label': 'Buscar', onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') attempt(() => this.read()); } });
  private readonly key: HTMLSelectElement;
  private readonly value: HTMLSelectElement;
  private readonly live = h('button', { 'aria-pressed': 'false', onclick: () => (this.following ? this.stop() : this.follow()) }, 'En vivo');
  private readonly cancel = button('Detener', () => ask(this.c, 'cancel'), { hidden: true });
  readonly view = new Browser({ select: (r) => this.detail(this.list[r]), menu: (r) => [
    { label: 'Copiar la clave', disabled: this.list[r].key === null, run: async () => copy((await this.whole(this.list[r])).key!) }, { label: 'Copiar el valor', disabled: this.list[r].value === null, run: async () => copy((await this.whole(this.list[r])).value!) },
    { label: 'Publicar de nuevo…', run: async () => produce(this.c, this.topic, await this.whole(this.list[r])) }] });

  constructor(private readonly c: Connection, private readonly topic: string) {
    this.saved = formats(c, topic);
    this.key = select(FORMATS, this.saved.key, { 'aria-label': 'Formato de la clave' });
    this.value = select(FORMATS, this.saved.value, { 'aria-label': 'Formato del valor' });
    const shape = () => { this.offset.hidden = this.from.value !== 'offset'; this.when.hidden = this.from.value !== 'time'; };
    this.from.addEventListener('change', shape);
    shape();
    for (const s of [this.key, this.value]) s.addEventListener('change', () => { this.saved.keep(this.key.value, this.value.value); attempt(() => this.read()); });
    this.partition.addEventListener('change', () => attempt(() => this.read()));
    this.view.tools.append(field('Partición', this.partition), field('Ver', this.from), this.offset, this.when, field('Máximo', this.max), field('Clave', this.key), field('Valor', this.value), this.filter, button('Leer', () => this.read(), { class: 'primary' }), this.live, this.cancel);
  }

  async start() {
    if (this.started && this.only === undefined) return;
    if (!this.started) {
      const parts = await ask<Partition[]>(this.c, 'partitions', { topic: this.topic });
      this.partition.append(...parts.map((p) => h('option', { value: String(p.partition) }, String(p.partition))));
      this.started = true;
    }
    if (this.only !== undefined) this.partition.value = String(this.only);
    this.only = undefined;
    await this.read();
  }

  private request() {
    return { topic: this.topic, filter: this.filter.value.trim(), keyFormat: this.key.value, valueFormat: this.value.value, ...(this.partition.value ? { partition: Number(this.partition.value) } : {}) };
  }
  private cells = (m: Message) => [String(m.partition), String(m.offset), time(m.time), m.key, m.value === null ? null : m.value.replace(/\s*\n\s*/g, ' '), m.headers.map(([k, v]) => `${k}=${v}`).join(', ') || null];
  private readonly columns = columns(['Partición', 'number'], ['Offset', 'number'], 'Fecha', 'Clave', 'Valor', 'Cabeceras');

  async read(max = whole(this.max.value, 'Máximo', 1)) {
    this.stop();
    const from = this.from.value;
    if (from === 'time' && !this.when.value) throw new Error('Falta la fecha');
    this.cancel.hidden = false;
    const started = Date.now();
    try {
      const value = from === 'offset' ? whole(this.offset.value, 'Offset') : from === 'time' ? new Date(this.when.value).getTime() : 0;
      const r = await this.view.wait(() => ask<{ rows: Message[]; scanned: number; complete: boolean }>(this.c, 'messages', { ...this.request(), from, value, max: Math.min(max, 20_000) }));
      if (!r) return;
      this.list = r.rows;
      this.view.show({ columns: this.columns, rows: r.rows.map(this.cells), more: false }, `${plural(r.rows.length, 'mensaje', 'mensajes')}${this.filter.value.trim() ? ` de ${plural(r.scanned, 'revisado', 'revisados')}` : ''} · ${Date.now() - started} ms${r.complete ? '' : ' · búsqueda sin terminar'}`,
        r.rows.length >= max && max < 20_000 ? () => this.read(max * 10) : undefined);
    } finally {
      this.cancel.hidden = true;
    }
  }

  private follow() {
    let offsets: Record<string, number> | undefined;
    let count = 0;
    this.live.setAttribute('aria-pressed', 'true');
    this.list = [];
    this.view.show({ columns: this.columns, rows: [], more: false }, 'Esperando mensajes…');
    this.following = poll(this.view.el, 1000, async () => {
      const r = await ask<{ rows: Message[]; offsets: Record<string, number> }>(this.c, 'follow', { ...this.request(), offsets });
      if (!this.following) return;
      offsets = r.offsets;
      if (!r.rows.length) return;
      const rows = r.rows.reverse();
      this.list = [...rows, ...this.list].slice(0, 2000);
      this.view.prepend(rows.map(this.cells));
      this.view.say(`${plural(count += rows.length, 'mensaje nuevo', 'mensajes nuevos')}, esperando más…`);
    }, (e) => { this.stop(); toast(e.message, 'error'); });
  }
  stop() {
    if (!this.following) return;
    this.following();
    this.following = null;
    this.live.setAttribute('aria-pressed', 'false');
    this.view.say(plural(this.list.length, 'mensaje', 'mensajes'));
  }

  /** The list only has the beginning of long messages. */
  private async whole(m: Message, force = false) {
    if (!force && !m.key?.endsWith('…') && !m.value?.endsWith('…')) return m as Message & { keyBytes?: string | null; valueBytes?: string | null };
    return { ...m, ...(await ask<{ key: string | null; value: string | null; headers: [string, string][]; valueBytes: string | null }>(this.c, 'message', { ...this.request(), partition: m.partition, offset: m.offset })) };
  }
  private async detail(m: Message) {
    const full = await this.whole(m);
    this.view.detail(facts(['Partición', m.partition], ['Offset', m.offset], ['Fecha', time(m.time)], ['Tamaño', plural(m.size, 'byte', 'bytes')]),
      full.headers.length ? section('Cabeceras', facts(...full.headers)) : null, section('Clave', text(full.key, 'Sin clave')), section('Valor', text(full.value, 'Sin valor')),
      h('div', { class: 'page-actions' }, full.value !== null ? copyButton(() => full.value!) : null, m.value === null ? null : button('Descargar el valor', async () => { const b = (await this.whole(m, true) as { valueBytes: string }).valueBytes; download(`${this.topic}-${m.partition}-${m.offset}`, Uint8Array.from(atob(b), (x) => x.charCodeAt(0))); }), button('Publicar de nuevo…', () => produce(this.c, this.topic, full))));
  }
}

function partitionsView(c: Connection, topic: string) {
  const view: Browser = new Browser();
  const load = async () => {
    const all = await view.wait(() => ask<Partition[]>(c, 'partitions', { topic }));
    if (all) view.show({ columns: columns(['Partición', 'number'], ['Primer offset', 'number'], ['Último offset', 'number'], ['Mensajes', 'number'], ['Líder', 'number'], 'Réplicas', 'Sincronizadas', 'Estado'),
      rows: all.map((p) => [p.partition, p.start, p.end, p.end - p.start, p.leader, p.replicas.join(', '), p.isr.join(', '), p.leader === null ? 'Sin líder' : p.isr.length < p.replicas.length ? 'Faltan réplicas' : 'Correcto'].map((x) => (x === null ? null : String(x)))), more: false },
    `${plural(all.length, 'partición', 'particiones')}, ${plural(all.reduce((a, p) => a + p.end - p.start, 0), 'mensaje', 'mensajes')} como mucho`);
  };
  view.tools.append(button('Actualizar', load), button('Añadir particiones…', async () => { await addPartitions(c, topic); await load(); }));
  return { el: view.el, load };
}

function configView(c: Connection, of: { topic?: string; broker?: string }) {
  let all: Config[] = [];
  let shown: Config[] = [];
  const filter = input({ placeholder: 'Filtrar por nombre', 'aria-label': 'Filtrar', oninput: () => draw() });
  const change = async (r: number) => {
    const k = shown[r];
    if (k.fixed) return toast('Este valor solo se cambia en los archivos del broker');
    const value = input({ value: k.value ?? '', class: 'mono' });
    await form('Cambiar la configuración', 'Guardar', [field(k.name, value)], async () => { await ask(c, 'setConfig', { ...of, name: k.name, value: value.value }); await load(); });
  };
  const view: Browser = new Browser({ open: change, menu: (r) => [{ label: 'Cambiar…', key: keyText('list-open'), disabled: shown[r].fixed, run: () => change(r) }, { label: 'Volver al valor por defecto', disabled: !shown[r].changed, run: async () => { await ask(c, 'setConfig', { ...of, name: shown[r].name, value: null }); await load(); } }] });
  const draw = () => {
    shown = all.filter((k) => k.name.includes(filter.value.trim().toLowerCase()));
    view.show({ columns: columns('Nombre', 'Valor', 'Origen'), rows: shown.map((k) => [k.name, k.value, k.changed ? 'Cambiado' : 'Por defecto']), more: false }, 'Doble clic para cambiar un valor');
  };
  const load = async () => { const got = await view.wait(() => ask<Config[]>(c, 'configs', of)); if (got) { all = [...got.filter((k) => k.changed), ...got.filter((k) => !k.changed)]; draw(); } };
  view.tools.append(filter, button('Actualizar', load));
  return { el: view.el, load };
}
function configPage(c: Connection, of: { broker: string }, title: string) {
  openPage(`view:${c.id}/brokers/${of.broker}#`, title, 'server', () => { const v = configView(c, of); attempt(v.load); return { el: v.el }; });
}

// ---------- Consumer groups ----------

function groupPage(c: Connection, group: string) {
  openPage(`view:${c.id}/groups/${group}#`, group, 'group', () => {
    let shown: Lag[] = [];
    const change = (r: number): Promise<void> => changeOffsets(c, group, shown[r], load);
    const view: Browser = new Browser({ open: change, menu: (r) => [{ label: 'Cambiar el offset…', key: keyText('list-open'), run: () => change(r) }, { label: 'Ver los mensajes', run: () => topicPage(c, shown[r].topic, 'messages', shown[r].partition) }] });
    const read = async () => {
      const g = await ask<{ state: string; members: number; coordinator: string; rows: Lag[] }>(c, 'group', { group });
      shown = g.rows;
      view.show({ columns: columns('Tema', ['Partición', 'number'], ['Inicio', 'number'], ['Fin', 'number'], ['Offset', 'number'], ['Retraso', 'number'], 'Consumidor'),
        rows: g.rows.map((p) => [p.topic, p.partition, p.start, p.end, p.offset, p.lag, p.owner].map((x) => (x === null || x === undefined ? null : String(x)))), more: false },
      `${STATES[g.state] ?? g.state}${g.members ? ` · ${plural(g.members, 'consumidor', 'consumidores')}` : ''} · retraso total ${g.rows.reduce((a, p) => a + (p.lag ?? 0), 0).toLocaleString(locale)}`);
    };
    const load = (): Promise<unknown> => view.wait(read);
    let stop: (() => void) | null = null;
    const auto = check('Actualizar cada 3 segundos');
    auto.box.addEventListener('change', () => { stop?.(); stop = auto.box.checked ? poll(view.el, 3000, read, (e) => { auto.box.checked = false; toast(e.message, 'error'); }) : null; });
    view.tools.append(button('Actualizar', load), button('Cambiar los offsets…', () => changeOffsets(c, group, undefined, load)), auto.el);
    attempt(load);
    return { el: view.el, close: () => stop?.() };
  });
}

async function changeOffsets(c: Connection, group: string, at?: Lag, done?: () => unknown) {
  const { rows, members } = await ask<{ rows: Lag[]; members: number }>(c, 'group', { group });
  if (members) throw new Error('El grupo tiene consumidores conectados. Hay que pararlos para cambiar sus offsets');
  const topics = [...new Set(rows.map((r) => r.topic))];
  const topic = at || topics.length ? select(topics.map((t) => [t, t]), at?.topic ?? topics[0]) : input();
  const partition = select([['', 'Todas']], '');
  const fill = () => partition.replaceChildren(...[['', 'Todas'], ...rows.filter((r) => r.topic === topic.value).map((r) => [String(r.partition), String(r.partition)])].map(([v, t]) => h('option', { value: v }, t)));
  topic.addEventListener('change', fill);
  fill();
  if (at) partition.value = String(at.partition);
  const to = select([['start', 'Al principio (releer todo)'], ['end', 'Al final (saltar lo pendiente)'], ['offset', 'A un offset'], ['time', 'A una fecha']], at ? 'offset' : 'start');
  const offset = input({ value: String(at?.offset ?? 0), inputmode: 'numeric' });
  const when = h('input', { type: 'datetime-local', value: now(Date.now() - 3_600_000) });
  const [offsetField, whenField] = [field('Offset', offset), field('Fecha', when)];
  const shape = () => { offsetField.hidden = to.value !== 'offset'; whenField.hidden = to.value !== 'time'; };
  to.addEventListener('change', shape);
  shape();
  await form(`Cambiar los offsets de ${group}`, 'Cambiar', [h('div', { class: 'db-server' }, field('Tema', topic), field('Partición', partition)), field('Mover', to), offsetField, whenField], async () => {
    await ask(c, 'setOffsets', { group, topic: topic.value, from: to.value, value: to.value === 'offset' ? whole(offset.value, 'Offset') : to.value === 'time' ? new Date(when.value).getTime() : 0, ...(partition.value ? { partition: Number(partition.value) } : {}) });
    await done?.();
  });
}
async function deleteGroup(c: Connection, group: string) {
  if (!(await sure('Borrar el grupo', `Se olvidará por dónde iba ${group} en cada tema. Los mensajes no se tocan.`, 'Borrar'))) return;
  await ask(c, 'deleteGroup', { group });
  dropPages(`view:${c.id}/groups/${group}#`);
  await refresh(c);
}
