import { keyText } from '../commands';
import type { Connection } from '../api';
import { attempt, confirm, copy, h, icon, MenuItem, toast } from '../dom';
import { ask, label, refresh, row } from '../database';
import { showLog } from '../results';
import { dropPages, openPage } from '../tabs';
import { area, Browser, button, columns, copyButton, facts, field, form, input, plural, select, Service, text } from './common';
import { words } from './consoles';
import { locale } from '../i18n';

interface Key { name: string; raw: string | null; type: string }
interface Content { type: string; ttl: number | null; size?: number; text?: string; editable?: boolean; rows?: string[][] }

/** What the user looks for and how much is read, for each database. */
const views = new Map<string, { match: string; max: number }>();
const TYPES: Record<string, string> = { string: 'texto', hash: 'hash', list: 'lista', set: 'conjunto', zset: 'ordenado', stream: 'stream', 'ReJSON-RL': 'JSON' };

export const redis: Service = {
  children: async (c) => {
    const all = await ask<{ db: number; keys: number }[]>(c, 'databases');
    return all.filter((d) => d.keys || d.db === 0).map((d) => {
      const view = views.get(`${c.id}/${d.db}`);
      return row(`${c.id}/${d.db}`, 1, [icon('schema'), ...label(`db${d.db}`, `${d.keys.toLocaleString(locale)}${view?.match ? ` · ${view.match}` : ''}`)], { load: () => keyRows(c, d.db), menu: () => [
        { label: 'Buscar claves…', run: () => search(c, d.db) }, { label: 'Quitar el filtro', disabled: !view?.match, run: () => { views.delete(`${c.id}/${d.db}`); return refresh(c); } }, { label: 'Nueva clave…', run: () => create(c, d.db) }, null, { label: 'Actualizar', run: () => refresh(c) }] });
    });
  },
  menu: (c) => [{ label: 'Nueva clave…', run: () => create(c, 0) }],
  console: { extension: 'redis', language: 'redis', hint: '{key} ejecuta el comando de la línea o los seleccionados', start: '# Un comando por línea\nINFO server\n', run },
};

async function search(c: Connection, db: number) {
  const match = input({ value: views.get(`${c.id}/${db}`)?.match ?? '', placeholder: 'usuario:*', class: 'mono' });
  await form(`Buscar claves en db${db}`, 'Buscar', [field('Patrón', match), h('p', { class: 'muted' }, '* vale por cualquier texto y ? por un carácter. Sin ellos, busca las claves que lo contienen.')], () => {
    const m = match.value.trim();
    views.set(`${c.id}/${db}`, { match: m && !/[*?[]/.test(m) ? `*${m}*` : m, max: 2000 });
    return refresh(c);
  });
}

async function keyRows(c: Connection, db: number) {
  const view = views.get(`${c.id}/${db}`) ?? { match: '', max: 2000 };
  const { keys, cursor } = await ask<{ keys: Key[]; cursor: string | null }>(c, 'scan', { db, match: view.match, max: view.max });
  const rows = group(c, db, keys, '', 2);
  if (cursor !== null) {
    const more = () => { views.set(`${c.id}/${db}`, { ...view, max: view.max * 5 }); return refresh(c); };
    rows.push(row(`${c.id}/${db}/more`, 2, [icon('plus'), ...label('Hay más claves…')], { open: more, title: 'Doble clic para cargar más. También puedes buscarlas con el menú de la base de datos' }));
  }
  return rows;
}

/** Groups keys by the parts of their names between colons, as is usual. */
function group(c: Connection, db: number, keys: Key[], prefix: string, depth: number): HTMLElement[] {
  const groups = new Map<string, Key[]>();
  const alone: Key[] = [];
  for (const k of keys) {
    const i = k.name.indexOf(':', prefix.length);
    if (i < 0) alone.push(k); else { const g = k.name.slice(0, i + 1); groups.set(g, [...(groups.get(g) ?? []), k]); }
  }
  // Built a branch at a time, as there may be thousands.
  const out: [string, () => HTMLElement][] = [];
  for (const [name, inside] of groups) {
    if (inside.length === 1) alone.push(inside[0]);
    else out.push([name, () => row(`${c.id}/${db}/group/${name}`, depth, [icon('folder'), ...label(name.slice(prefix.length, -1), inside.length.toLocaleString(locale))], { load: async () => group(c, db, inside, name, depth + 1) })]);
  }
  out.sort((a, b) => a[0].localeCompare(b[0]));
  alone.sort((a, b) => a.name.localeCompare(b.name));
  return [...out.map(([, make]) => make()), ...alone.map((k) => row(`${c.id}/${db}/key/${k.raw ?? k.name}`, depth, [icon('key'), ...label(k.name.slice(prefix.length) || k.name, TYPES[k.type] ?? k.type)], {
    title: k.name, open: () => keyPage(c, db, k), menu: () => [{ label: 'Ver el valor', key: keyText('list-open'), run: () => keyPage(c, db, k) }, { label: 'Copiar el nombre', run: () => copy(k.name) }, null, { label: 'Borrar…', danger: true, run: () => remove(c, db, k) }] }))];
}

const command = (c: Connection, db: number, args: (string | number)[], k?: Key) => ask<{ text: string; db: number }>(c, 'command', { db, args: args.map(String), ...(k ? { key: k.name, raw: k.raw, keyAt: 1 } : {}) });

async function remove(c: Connection, db: number, k: Key) {
  if (!(await confirm('Borrar la clave', `Se borrará ${k.name} con su valor.`, 'Borrar'))) return;
  await command(c, db, ['DEL', ''], k);
  dropPages(`view:${c.id}/${db}/${k.raw ?? k.name}#`);
  await refresh(c);
}

/** For each type: the columns, what to ask for a new or changed element, and the commands. */
interface Kind { columns: string[]; fields: string[]; add: (v: string[]) => (string | number)[][]; change?: (old: string[], v: string[]) => (string | number)[][]; remove?: (old: string[]) => (string | number)[] }
const KINDS: Record<string, Kind> = {
  hash: { columns: ['Campo', 'Valor'], fields: ['Campo', 'Valor'], add: ([f, v]) => [['HSET', '', f, v]], change: ([old], [f, v]) => [['HSET', '', f, v], ...(old !== f ? [['HDEL', '', old]] : [])], remove: ([f]) => ['HDEL', '', f] },
  list: { columns: ['Posición', 'Valor'], fields: ['Valor'], add: ([v]) => [['RPUSH', '', v]], change: ([i], [v]) => [['LSET', '', i, v]] },
  set: { columns: ['Miembro'], fields: ['Miembro'], add: ([v]) => [['SADD', '', v]], change: ([old], [v]) => (old === v ? [] : [['SADD', '', v], ['SREM', '', old]]), remove: ([v]) => ['SREM', '', v] },
  zset: { columns: ['Miembro', 'Puntuación'], fields: ['Miembro', 'Puntuación'], add: ([m, s]) => [['ZADD', '', s, m]], change: ([old], [m, s]) => [['ZADD', '', s, m], ...(old !== m ? [['ZREM', '', old]] : [])], remove: ([m]) => ['ZREM', '', m] },
  stream: { columns: ['Identificador', 'Campos'], fields: ['Campos: nombre=valor, uno por línea'], add: ([v]) => [['XADD', '', '*', ...v.split('\n').filter((l) => l.trim()).flatMap((l) => { const i = l.indexOf('='); if (i < 1) throw new Error('Escribe nombre=valor'); return [l.slice(0, i).trim(), l.slice(i + 1)]; })]], remove: ([id]) => ['XDEL', '', id] },
};

function keyPage(c: Connection, db: number, k: Key) {
  openPage(`view:${c.id}/${db}/${k.raw ?? k.name}#`, k.name, 'key', () => {
    let now: Content;
    let max = 500;
    const value = area('', 20, { 'aria-label': 'Valor' });
    const pane = h('div', { class: 'page-text' }, value);
    const head = h('span', { class: 'muted' });
    const send = async (list: (string | number)[][]) => { for (const a of list) await command(c, db, a, k); await load(); };
    // Bytes that are not text are shown escaped, and sending that back would change them.
    const fixed = (r: string[]) => r.some((v) => /\\x[0-9a-f]{2}/.test(v));
    const edit = async (r?: number) => {
      const kind = KINDS[now.type];
      const old = r === undefined ? undefined : now.rows![r];
      if (old && (!kind.change || fixed(old))) return;
      const start = old && now.type === 'list' ? [old[1]] : old ?? [];
      const boxes = kind.fields.map((_, i) => area(start[i] ?? '', kind.fields.length > 1 && i === 0 || now.type === 'zset' ? 1 : 6));
      await form(old ? 'Cambiar el elemento' : 'Añadir un elemento', old ? 'Guardar' : 'Añadir', boxes.map((b, i) => field(kind.fields[i], b)), () => send(old ? kind.change!(old, boxes.map((b) => b.value)) : kind.add(boxes.map((b) => b.value))));
    };
    const view: Browser = new Browser({ open: edit, select: (r) => { const row = now.rows![r]; const last = row.at(-1)!; view.detail(facts(...row.slice(0, -1).map((v, i): [string, string] => [KINDS[now.type].columns[i], v])), text(last), h('div', { class: 'page-actions' }, copyButton(() => last))); },
      menu: (r): (MenuItem | null)[] => { const kind = KINDS[now.type]; const old = now.rows![r]; return [{ label: 'Cambiar…', key: keyText('list-open'), disabled: !kind.change || fixed(old), run: () => edit(r) }, { label: 'Borrar', danger: true, disabled: !kind.remove || fixed(old), run: () => send([kind.remove!(old)]) }]; } });
    const add = button('Añadir…', () => edit());
    const save = button('Guardar', async () => { await send([now.type === 'string' ? ['SET', '', value.value, 'KEEPTTL'] : ['JSON.SET', '', '$', value.value]]); toast('Guardado'); }, { class: 'primary' });
    const expire = button('Caducidad…', async () => {
      const seconds = input({ value: now.ttl! > 0 ? String(Math.ceil(now.ttl! / 1000)) : '', inputmode: 'numeric', placeholder: 'no caduca' });
      await form(`Caducidad de ${k.name}`, 'Guardar', [field('Segundos que le quedan; vacío para que no caduque', seconds)], () => { const s = seconds.value.trim(); if (s && !/^[1-9]\d*$/.test(s)) throw new Error('Escribe un número de segundos'); return send([s ? ['EXPIRE', '', s] : ['PERSIST', '']]); });
    });
    const load = async () => {
      const got = await view.wait(() => ask<Content>(c, 'get', { db, key: k.name, raw: k.raw, max }));
      if (!got) return;
      now = got;
      const kind = KINDS[now.type];
      head.textContent = `${TYPES[now.type] ?? now.type} · ${now.ttl! > 0 ? `caduca en ${Math.ceil(now.ttl! / 1000)} s` : 'no caduca'}`;
      add.hidden = !kind;
      save.hidden = !!kind || !now.editable;
      pane.hidden = !!kind;
      view.el.querySelector<HTMLElement>('.page-body')!.hidden = !kind;
      if (kind) view.show({ columns: columns(...kind.columns), rows: now.rows!, more: false }, plural(now.size!, 'elemento', 'elementos'), now.size! > now.rows!.length ? () => { max *= 10; return load(); } : undefined);
      else { value.value = now.text!; value.readOnly = !now.editable; view.say(`${now.size === undefined ? '' : plural(now.size, 'byte', 'bytes')}${now.editable ? '' : ' · no es texto, así que no se puede cambiar aquí'}`); }
    };
    view.el.querySelector('.page-body')!.after(pane);
    view.tools.append(head, h('span', { class: 'spacer' }), add, save, expire, button('Actualizar', load), button('Borrar…', () => remove(c, db, k)));
    attempt(load);
    return { el: view.el };
  });
}

async function create(c: Connection, db: number) {
  const name = input({ class: 'mono' });
  const type = select([['string', 'Texto'], ['hash', 'Hash'], ['list', 'Lista'], ['set', 'Conjunto'], ['zset', 'Conjunto ordenado'], ['stream', 'Stream']], 'string');
  const boxes = [area('', 1), area('', 6)];
  const labels = [h('span'), h('span')];
  const fields = boxes.map((b, i) => h('label', {}, labels[i], b));
  const names = () => KINDS[type.value]?.fields ?? ['Valor'];
  const shape = () => { const n = names(); fields[0].hidden = n.length < 2; labels[0].textContent = n[0]; labels[1].textContent = n.at(-1)!; };
  type.addEventListener('change', shape);
  shape();
  await form(`Nueva clave en db${db}`, 'Crear', [field('Clave', name), field('Tipo', type), ...fields], async () => {
    const k = { name: name.value.trim(), raw: null, type: type.value };
    if (!k.name) throw new Error('Falta la clave');
    if ((await command(c, db, ['EXISTS', ''], k)).text !== '(integer) 0') throw new Error('Esa clave ya existe');
    const v = names().length < 2 ? [boxes[1].value] : boxes.map((b) => b.value);
    for (const a of KINDS[k.type]?.add(v) ?? [['SET', '', v[0]]]) await command(c, db, a, k);
    await refresh(c);
    keyPage(c, db, k);
  });
}

/** The database that each console is using. */
const using = new Map<string, number>();
async function run(c: Connection, source: string, list: string[], stopped: () => boolean) {
  const log: { text: string; error?: boolean }[] = [];
  for (const line of list) {
    const prompt = `db${using.get(c.id) ?? 0}> ${line}`;
    try {
      const a = await command(c, using.get(c.id) ?? 0, words(line));
      using.set(c.id, a.db);
      log.push({ text: `${prompt}\n${a.text}` });
    } catch (e) {
      log.push({ text: `${prompt}\n${(e as Error).message}`, error: true });
      break;
    }
    if (stopped()) break;
  }
  showLog(source, log);
}
