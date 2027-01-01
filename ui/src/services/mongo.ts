import { keyText } from '../commands';
import type { Connection } from '../api';
import { attempt, confirm, copy, dialog, h, icon, toast } from '../dom';
import { ask, label, refresh, row } from '../database';
import { showElement, showLog } from '../results';
import { dropPages, openPage } from '../tabs';
import { area, Browser, button, copyButton, field, form, input, plural, Service, sure, text } from './common';
import { parse, table } from './json';
import { locale } from '../i18n';

interface Found { docs: string[]; ids: (string | null)[]; more: boolean }
interface Index { name: string; keys: string; unique: boolean }
const SYSTEM = ['admin', 'config', 'local'];
const using = new Map<string, string>();

export const mongo: Service = {
  children: async (c) => {
    const all = await ask<string[]>(c, 'databases');
    return [...all.filter((d) => !SYSTEM.includes(d)), ...all.filter((d) => SYSTEM.includes(d))].map((db) => row(`${c.id}/${db}`, 1, [icon('schema'), ...label(db)], {
      class: SYSTEM.includes(db) ? 'system' : '', load: async () => (await ask<{ name: string; view: boolean }[]>(c, 'collections', { db })).map((x) => collectionRow(c, db, x)),
      menu: () => [{ label: 'Nueva colección…', run: () => createCollection(c, db) }, { label: 'Usar en la consola', run: () => { using.set(c.id, db); toast(`La consola usará ${db}`); } }, { label: 'Actualizar', run: () => refresh(c) }] }));
  },
  menu: (c) => [{ label: 'Nueva colección…', run: () => createCollection(c) }],
  console: { extension: 'mongo', language: 'mongo', hint: '{key} ejecuta lo que hay en el cursor o la selección', start: '// use mibase\nshow collections\n\n// db.usuarios.find({ edad: { $gt: 30 } }).sort({ nombre: 1 })\n', run },
};

function collectionRow(c: Connection, db: string, { name, view }: { name: string; view: boolean }) {
  return row(`${c.id}/${db}/${name}`, 2, [icon(view ? 'view' : 'table'), ...label(name)], {
    open: () => collectionPage(c, db, name), title: `${name}\nDoble clic para ver los documentos`,
    load: view ? undefined : async () => (await ask<Index[]>(c, 'indexes', { db, collection: name })).map((i) => row(`${c.id}/${db}/${name}/${i.name}`, 3, [icon('key'), ...label(i.name, `${i.keys}${i.unique ? ', único' : ''}`)], { title: `Índice ${i.name}: ${i.keys}`, menu: () => [{ label: 'Copiar el nombre', run: () => copy(i.name) }] })),
    menu: () => [{ label: 'Ver los documentos', key: keyText('list-open'), run: () => collectionPage(c, db, name) }, { label: 'Copiar el nombre', run: () => copy(name) }, { label: 'Actualizar', run: () => refresh(c) }, null, { label: 'Borrar la colección…', danger: true, run: async () => {
      if (!(await sure('Borrar la colección', `Se borrarán ${db}.${name} y todos sus documentos. No se puede deshacer.`, 'Borrar', name))) return;
      await ask(c, 'dropCollection', { db, collection: name });
      dropPages(`view:${c.id}/${db}/${name}#`);
      await refresh(c);
    } }],
  });
}

async function createCollection(c: Connection, db = '') {
  const [base, name] = [input({ value: db }), input()];
  await form('Nueva colección', 'Crear', [field('Base de datos', base), field('Colección', name)], async () => {
    if (!base.value.trim() || !name.value.trim()) throw new Error('Faltan la base de datos o la colección');
    await ask(c, 'createCollection', { db: base.value.trim(), collection: name.value.trim() });
    await refresh(c);
  });
}

function collectionPage(c: Connection, db: string, collection: string) {
  openPage(`view:${c.id}/${db}/${collection}#`, collection, 'table', () => {
    const at = { db, collection };
    let found: Found = { docs: [], ids: [], more: false };
    const enter = (e: KeyboardEvent) => { if (e.key === 'Enter') attempt(() => load()); };
    const filter = input({ class: 'mono', placeholder: "{ edad: { $gt: 30 } }", 'aria-label': 'Filtro', onkeydown: enter });
    const sort = input({ class: 'mono', placeholder: '{ nombre: 1 }', 'aria-label': 'Orden', onkeydown: enter });
    const fields = input({ class: 'mono', placeholder: '{ nombre: 1 }', 'aria-label': 'Campos', onkeydown: enter });
    const edit = async (r: number) => {
      const key = found.ids[r];
      if (!key) throw new Error('El documento no tiene _id, así que no se puede cambiar');
      const before = await ask<string>(c, 'document', { ...at, key });
      const box = area(before, 24);
      await dialog({ title: 'Editar el documento', ok: 'Guardar', size: 'editor', body: [box], submit: async () => { await ask(c, 'replace', { ...at, key, before, after: box.value }); await load(); } });
    };
    const remove = async (r: number) => {
      if (!found.ids[r]) throw new Error('El documento no tiene _id, así que no se puede borrar');
      if (!(await confirm('Borrar el documento', `Se borrará ${found.ids[r]}.`, 'Borrar'))) return;
      await ask(c, 'delete', { ...at, key: found.ids[r] });
      await load();
    };
    const view: Browser = new Browser({ open: edit, select: (r) => view.detail(text(found.docs[r]), h('div', { class: 'page-actions' }, copyButton(() => found.docs[r]), button('Editar…', () => edit(r)), button('Borrar…', () => remove(r)))),
      menu: (r) => [{ label: 'Editar…', key: keyText('list-open'), run: () => edit(r) }, { label: 'Copiar el documento', run: () => copy(found.docs[r]) }, null, { label: 'Borrar…', danger: true, run: () => remove(r) }] });
    const load = async (max = 100) => {
      const started = Date.now();
      const query = { filter: filter.value, sort: sort.value, projection: fields.value };
      const got = await view.wait(() => Promise.all([ask<Found>(c, 'find', { ...at, ...query, max }), ask<number>(c, 'count', { ...at, filter: query.filter }).catch(() => null)]));
      if (!got) return;
      found = got[0];
      view.show(table(found.docs.map((d) => parse(d) as Record<string, unknown>)), `${plural(found.docs.length, 'documento', 'documentos')}${got[1] !== null ? ` de ${got[1].toLocaleString(locale)}` : ''} · ${Date.now() - started} ms`, found.more ? () => load(max * 10) : undefined);
    };
    view.tools.append(h('label', { class: 'grow' }, 'Filtro', filter), field('Orden', sort), field('Campos', fields), button('Buscar', () => load(), { class: 'primary' }), button('Insertar…', async () => {
      const box = area('{\n  \n}', 20);
      await dialog({ title: `Insertar en ${collection}`, ok: 'Insertar', size: 'editor', body: [h('p', { class: 'muted' }, 'Un documento, o varios entre corchetes.'), box], submit: async () => { await ask(c, 'insert', { ...at, text: box.value }); await load(); } });
    }));
    attempt(() => load());
    return { el: view.el };
  });
}

async function run(c: Connection, source: string, list: string[], stopped: () => boolean) {
  const log: { text: string; error?: boolean }[] = [];
  let shown = 0;
  for (const command of list) {
    try {
      const a = await ask<Partial<Found> & { text?: string; db?: string }>(c, 'run', { text: command, db: using.get(c.id) ?? '', max: 500 });
      if (a.db) using.set(c.id, a.db);
      if (a.docs) {
        const view: Browser = new Browser({ select: (r) => view.detail(text(a.docs![r]), h('div', { class: 'page-actions' }, copyButton(() => a.docs![r]))) });
        view.show(table(a.docs.map((d) => parse(d) as Record<string, unknown>)), `${plural(a.docs.length, 'documento', 'documentos')}${a.more ? '. Hay más; usa skip o un filtro' : ''}`);
        view.tools.remove();
        if (shown++ < 20) showElement(source, list.length > 1 ? `Resultado ${shown}` : `Resultado de ${c.name}`, view.el);
      } else log.push({ text: `> ${command.replace(/\s+/g, ' ').slice(0, 160)}\n${a.text}` });
    } catch (e) {
      log.push({ text: `> ${command.replace(/\s+/g, ' ').slice(0, 160)}\n${(e as Error).message}`, error: true });
      break;
    }
    if (stopped()) break;
  }
  if (log.length) showLog(source, log);
  if (list.some((l) => /\b(insert\w*|drop\w*|create\w*|delete\w*)\s*\(/.test(l))) await refresh(c);
}
