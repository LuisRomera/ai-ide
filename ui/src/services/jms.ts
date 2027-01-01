import { keyText } from '../commands';
import type { Connection } from '../api';
import { attempt, confirm, copy, h, icon, MenuItem, toast } from '../dom';
import { ask, keepOptions, label, refresh, row, tell } from '../database';
import { openPage } from '../tabs';
import { area, Browser, button, check, columns, copyButton, facts, field, form, input, plural, poll, section, select, Service, sure, text, time, whole } from './common';
import { pairs } from './kafka';

interface Destination { name: string; topic: boolean }
interface Message { id: string; time: number; kind: string; body: string | null; type: string | null; correlation: string | null; priority: number; persistent: boolean; expiration: number; redelivered: boolean; replyTo: string | null; properties: Record<string, string | null> }

/** Those the user wrote, for brokers that do not say what they have or for what does not exist yet. */
const own = (c: Connection): Destination[] => (['queues', 'topics'] as const).flatMap((k) => (c.options?.[k] ?? '').split('\n').filter(Boolean).map((name) => ({ name, topic: k === 'topics' })));
const keep = (c: Connection, all: Destination[]) => keepOptions(c, { queues: all.filter((d) => !d.topic).map((d) => d.name).join('\n'), topics: all.filter((d) => d.topic).map((d) => d.name).join('\n') });

export const jms: Service = {
  children: async (c) => {
    const found = await ask<Destination[] | null>(c, 'destinations');
    const mine = own(c);
    const all = [...(found ?? []), ...mine.filter((m) => !found?.some((d) => d.name === m.name && d.topic === m.topic))].sort((a, b) => a.name.localeCompare(b.name));
    const part = (topic: boolean) => row(`${c.id}/${topic ? 'topics' : 'queues'}`, 1, [icon('folder'), ...label(topic ? 'Temas' : 'Colas')], {
      load: async () => {
        const rows = all.filter((d) => d.topic === topic).map((d) => destinationRow(c, d));
        if (!found && !rows.length) rows.push(h('div', { class: 'hint db-hint' }, 'Este broker no da la lista por JMS. ', button('Añadir…', () => add(c, topic))));
        return rows;
      },
      menu: () => [{ label: topic ? 'Añadir un tema…' : 'Añadir una cola…', run: () => add(c, topic) }, { label: 'Actualizar', run: () => refresh(c) }] });
    return [part(false), part(true)];
  },
  menu: (c) => [{ label: 'Añadir una cola…', run: () => add(c, false) }, { label: 'Añadir un tema…', run: () => add(c, true) }],
};

function destinationRow(c: Connection, d: Destination) {
  const mine = own(c).some((x) => x.name === d.name && x.topic === d.topic);
  const open = () => (d.topic ? topicPage(c, d) : queuePage(c, d));
  return row(`${c.id}/${d.topic ? 'topics' : 'queues'}/${d.name}`, 2, [icon(d.topic ? 'topic' : 'queue'), ...label(d.name)], { open, title: `${d.name}\nDoble clic para ver los mensajes`, menu: (): (MenuItem | null)[] => [
    { label: d.topic ? 'Escuchar' : 'Ver los mensajes', key: keyText('list-open'), run: open }, { label: 'Enviar un mensaje…', run: () => write(c, d) }, { label: 'Copiar el nombre', run: () => copy(d.name) },
    ...(mine ? [{ label: 'Quitar de la lista', run: async () => { await keep(c, own(c).filter((x) => x.name !== d.name || x.topic !== d.topic)); await refresh(c); } }] : []),
    ...(d.topic ? [] : [null, { label: 'Vaciar la cola…', danger: true, run: () => purge(c, d) }])] });
}

async function add(c: Connection, topic: boolean) {
  const name = input();
  await form(topic ? 'Añadir un tema' : 'Añadir una cola', 'Añadir', [field('Nombre', name)], async () => {
    if (!name.value.trim()) throw new Error('Falta el nombre');
    await keep(c, [...own(c).filter((d) => d.name !== name.value.trim() || d.topic !== topic), { name: name.value.trim(), topic }]);
    await refresh(c);
  });
}

async function purge(c: Connection, d: Destination) {
  if (!(await sure('Vaciar la cola', `Se borrarán todos los mensajes de ${d.name}. No se puede deshacer.`, 'Vaciar', d.name))) return false;
  toast(`${plural(await ask<number>(c, 'purge', { name: d.name }), 'mensaje borrado', 'mensajes borrados')}`);
  return true;
}

async function write(c: Connection, d: Destination, from?: Message) {
  const [type, correlation, replyTo] = [input({ value: from?.type ?? '' }), input({ value: from?.correlation ?? '' }), input()];
  const priority = select(Array.from({ length: 10 }, (_, i): [string, string] => [String(i), String(i)]), String(from?.priority ?? 4));
  const ttl = input({ value: '0', inputmode: 'numeric' });
  const persistent = check('Persistente: sobrevive a un reinicio del broker', from?.persistent ?? true);
  // The names that start with JMS belong to the broker.
  const properties = area(Object.entries(from?.properties ?? {}).filter(([k]) => !k.startsWith('JMS')).map(([k, v]) => `${k}=${v ?? ''}`).join('\n'), 2, { placeholder: 'nombre=valor' });
  const body = area(from?.body ?? '', 10);
  await form(`Enviar a ${d.name}`, 'Enviar', [field('Texto', body), field('Propiedades, una por línea', properties), h('div', { class: 'db-access' }, field('Tipo (JMSType)', type), field('Correlación', correlation)), h('div', { class: 'db-access' }, field('Responder a la cola', replyTo), field('Prioridad', priority)), h('div', { class: 'db-access' }, field('Caduca en segundos (0, nunca)', ttl), persistent.el)], async () => {
    await ask(c, 'send', { name: d.name, topic: d.topic, text: body.value, type: type.value.trim(), correlation: correlation.value.trim(), replyTo: replyTo.value.trim(), priority: Number(priority.value), ttl: whole(ttl.value, 'Caducidad'), persistent: persistent.box.checked, properties: pairs(properties.value) });
    toast('Mensaje enviado');
  });
}

const COLUMNS = columns('Fecha', 'Tipo', 'Contenido', 'Propiedades', 'Correlación', ['Prioridad', 'number'], 'Identificador');
const visible = (m: Message) => Object.entries(m.properties).filter(([k]) => !k.startsWith('JMSX')).map(([k, v]) => `${k}=${v ?? ''}`).join(', ') || null;
const cells = (m: Message) => [time(m.time), m.type || m.kind, m.body?.replace(/\s*\n\s*/g, ' ').slice(0, 2000) ?? null, visible(m), m.correlation, String(m.priority), m.id];
const detail = (m: Message, ...actions: HTMLElement[]) => [facts(['Identificador', m.id], ['Fecha', time(m.time)], ['Clase', m.kind], ['Tipo', m.type], ['Correlación', m.correlation], ['Responder a', m.replyTo], ['Prioridad', m.priority], ['Persistente', m.persistent ? 'sí' : 'no'], m.expiration ? ['Caduca', time(m.expiration)] : null, m.redelivered ? ['Reentregado', 'sí'] : null),
  Object.keys(m.properties).length ? section('Propiedades', facts(...Object.entries(m.properties))) : null, section('Contenido', text(m.body)), h('div', { class: 'page-actions' }, m.body !== null ? copyButton(() => m.body!) : null, ...actions)];

function queuePage(c: Connection, d: Destination) {
  openPage(`view:${c.id}/queues/${d.name}#`, d.name, 'queue', () => {
    let list: Message[] = [];
    const selector = input({ class: 'mono', placeholder: "color = 'rojo' AND JMSPriority > 4", 'aria-label': 'Selector', onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') attempt(() => load()); } });
    const remove = async (m: Message) => { if (await confirm('Borrar el mensaje', `Se sacará de ${d.name} y se perderá.`, 'Borrar')) { await ask(c, 'delete', { name: d.name, message: m.id }); await load(); } };
    const move = async (m: Message) => {
      const to = input();
      await form('Mover el mensaje', 'Mover', [field('Cola de destino', to)], async () => { if (!to.value.trim() || to.value.trim() === d.name) throw new Error('Escribe el nombre de otra cola'); await ask(c, 'move', { name: d.name, message: m.id, to: to.value.trim() }); await load(); });
    };
    const view: Browser = new Browser({ select: (r) => { const m = list[r]; view.detail(...detail(m, button('Enviar de nuevo…', () => write(c, d, m)), button('Mover…', () => move(m)), button('Borrar…', () => remove(m)))); },
      menu: (r) => [{ label: 'Copiar el contenido', disabled: list[r].body === null, run: () => copy(list[r].body!) }, { label: 'Enviar de nuevo…', run: () => write(c, d, list[r]) }, { label: 'Mover a otra cola…', run: () => move(list[r]) }, null, { label: 'Borrar…', danger: true, run: () => remove(list[r]) }] });
    const load = async (max = 200) => {
      const r = await view.wait(() => ask<{ rows: Message[]; more: boolean }>(c, 'browse', { name: d.name, selector: selector.value, max }));
      if (!r) return;
      list = r.rows;
      view.show({ columns: COLUMNS, rows: list.map(cells), more: false }, `${plural(list.length, 'mensaje', 'mensajes')}${r.more ? ', y hay más' : ''}. Verlos no los saca de la cola`, r.more ? () => load(max * 10) : undefined);
    };
    view.tools.append(h('label', { class: 'grow' }, 'Selector', selector), button('Leer', () => load(), { class: 'primary' }), button('Enviar…', async () => { await write(c, d); await load(); }), button('Vaciar…', async () => { if (await purge(c, d)) await load(); }));
    attempt(() => load());
    return { el: view.el };
  });
}

function topicPage(c: Connection, d: Destination) {
  openPage(`view:${c.id}/topics/${d.name}#`, d.name, 'topic', () => {
    let list: Message[] = [];
    const view: Browser = new Browser({ select: (r) => view.detail(...detail(list[r], button('Enviar de nuevo…', () => write(c, d, list[r])))) });
    view.tools.append(h('span', { class: 'muted' }, 'Se muestran los mensajes que lleguen mientras esta pestaña esté abierta.'), h('span', { class: 'spacer' }), button('Enviar…', () => write(c, d), { class: 'primary' }), button('Limpiar', () => { list = []; view.show({ columns: COLUMNS, rows: [], more: false }, 'Escuchando…'); }));
    view.show({ columns: COLUMNS, rows: [], more: false }, 'Escuchando…');
    // The page is not in the document yet.
    let stop = () => {};
    setTimeout(() => { stop = poll(view.el, 1000, async () => {
      const { rows } = await ask<{ rows: Message[] }>(c, 'listen', { name: d.name });
      if (!rows.length) return;
      rows.reverse();
      list = [...rows, ...list].slice(0, 2000);
      view.prepend(rows.map(cells));
      view.say(`${plural(list.length, 'mensaje', 'mensajes')}, escuchando…`);
    }, (e) => { view.say('Se ha dejado de escuchar'); toast(e.message, 'error'); }); });
    return { el: view.el, close: () => { stop(); tell(c, 'unlisten', { name: d.name }); } };
  });
}
