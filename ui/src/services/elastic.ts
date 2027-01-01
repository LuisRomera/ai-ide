import { keyText } from '../commands';
import type { Connection } from '../api';
import { attempt, confirm, copy, dialog, h, icon } from '../dom';
import { ask, label, refresh, row } from '../database';
import { showElement } from '../results';
import { dropPages, openPage } from '../tabs';
import { area, Browser, button, copyButton, facts, field, form, input, plural, Service, sure, text } from './common';
import { parse, print, table } from './json';
import { locale } from '../i18n';

interface Answer { status: number; text: string; json: boolean }
interface Hit { _index: string; _id: string; _score: number | null; _routing?: string; _seq_no: number; _primary_term: number; _source?: Record<string, unknown> }
interface Index { index: string; health: string; status: string; 'docs.count': string | null; 'store.size': string | null }

const send = (c: Connection, method: string, path: string, body?: string) => ask<Answer>(c, 'request', { method, path, body });
/** Sends a request and reads its answer, or says why it was refused. */
async function rest<T>(c: Connection, method: string, path: string, body?: string): Promise<T> {
  const a = await send(c, method, path, body);
  if (a.status < 400) return parse(a.text) as T;
  let why = '';
  try {
    const { error } = JSON.parse(a.text);
    why = typeof error === 'string' ? error : error?.root_cause?.[0]?.reason ?? error?.caused_by?.reason ?? error?.reason ?? '';
  } catch { /* the status says something at least */ }
  throw new Error(a.status === 409 ? 'Otro programa ha cambiado el documento. Vuelve a abrirlo' : why || `El servidor responde ${a.status}`);
}
const e = encodeURIComponent;

export const elastic: Service = {
  children: async (c) => {
    const [all, aliases] = await Promise.all([rest<Index[]>(c, 'GET', '/_cat/indices?format=json&h=index,health,status,docs.count,store.size&expand_wildcards=all&s=index'), rest<{ alias: string; index: string }[]>(c, 'GET', '/_cat/aliases?format=json&h=alias,index&s=alias').catch(() => [])]);
    const hidden = (n: string) => n.startsWith('.');
    const names = [...new Set(aliases.map((a) => a.alias))].filter((a) => !hidden(a));
    const make = (i: Index, depth: number) => row(`${c.id}/index/${i.index}`, depth, [icon('table'), h('span', { class: `health ${i.health}`, title: `Estado: ${i.health}` }), ...label(i.index, i['docs.count'] ? `${Number(i['docs.count']).toLocaleString(locale)} · ${i['store.size']}` : i.status)], {
      open: () => indexPage(c, i.index), title: `${i.index}\nDoble clic para ver los documentos`, menu: () => [
        { label: 'Ver los documentos', key: keyText('list-open'), run: () => indexPage(c, i.index) }, { label: 'Campos (mapping)', run: () => about(c, i.index, '_mapping', 'Campos') }, { label: 'Ajustes', run: () => about(c, i.index, '_settings', 'Ajustes') }, { label: 'Copiar el nombre', run: () => copy(i.index) }, { label: 'Actualizar', run: () => refresh(c) }, null,
        { label: 'Borrar el índice…', danger: true, run: async () => {
          if (!(await sure('Borrar el índice', `Se borrarán ${i.index} y todos sus documentos. No se puede deshacer.`, 'Borrar', i.index))) return;
          await rest(c, 'DELETE', `/${e(i.index)}`);
          dropPages(`view:${c.id}/${i.index}#`);
          await refresh(c);
        } }] });
    const inner = all.filter((i) => hidden(i.index));
    return [...all.filter((i) => !hidden(i.index)).map((i) => make(i, 1)),
      ...names.map((n) => row(`${c.id}/alias/${n}`, 1, [icon('view'), ...label(n, `alias de ${aliases.filter((a) => a.alias === n).map((a) => a.index).join(', ')}`)], { open: () => indexPage(c, n) })),
      ...(inner.length ? [row(`${c.id}/hidden`, 1, [icon('folder'), ...label('Índices del sistema', String(inner.length))], { class: 'system', load: async () => inner.map((i) => make(i, 2)) })] : [])];
  },
  menu: (c) => [{ label: 'Crear un índice…', run: async () => {
    const [name, body] = [input(), area('{\n  "mappings": {\n    "properties": {}\n  }\n}', 12)];
    await form('Crear un índice', 'Crear', [field('Nombre', name), field('Definición', body)], async () => { if (!name.value.trim()) throw new Error('Falta el nombre'); await rest(c, 'PUT', `/${e(name.value.trim())}`, body.value); await refresh(c); });
  } }],
  console: { extension: 'elastic', language: 'elastic', hint: '{key} ejecuta la petición del cursor o las seleccionadas', start: 'GET /_cluster/health\n\nGET /_search\n{\n  "query": { "match_all": {} }\n}\n', run },
};

async function about(c: Connection, index: string, what: string, title: string) {
  const a = await rest(c, 'GET', `/${e(index)}/${what}`);
  await dialog({ title: `${title} de ${index}`, ok: 'Cerrar', cancel: '', size: 'editor', body: [text(print(a, 2))] });
}

function indexPage(c: Connection, index: string) {
  openPage(`view:${c.id}/${index}#`, index, 'table', () => {
    let hits: Hit[] = [];
    const query = input({ class: 'mono', placeholder: 'estado:activo AND precio:>10, o una consulta en JSON', 'aria-label': 'Consulta', onkeydown: (x: KeyboardEvent) => { if (x.key === 'Enter') attempt(() => load()); } });
    const sort = input({ class: 'mono', placeholder: 'fecha:desc', 'aria-label': 'Orden', onkeydown: (x: KeyboardEvent) => { if (x.key === 'Enter') attempt(() => load()); } });
    const routing = (d: Hit) => (d._routing ? `&routing=${e(d._routing)}` : '');
    const edit = async (r: number) => {
      const d = hits[r];
      const box = area(print(d._source ?? {}, 2), 24);
      await dialog({ title: `Editar ${d._id}`, ok: 'Guardar', size: 'editor', body: [box], submit: async () => {
        parse(box.value);
        await rest(c, 'PUT', `/${e(d._index)}/_doc/${e(d._id)}?refresh=true&if_seq_no=${d._seq_no}&if_primary_term=${d._primary_term}${routing(d)}`, box.value);
        await load();
      } });
    };
    const remove = async (r: number) => {
      const d = hits[r];
      if (!(await confirm('Borrar el documento', `Se borrará ${d._id} de ${d._index}.`, 'Borrar'))) return;
      await rest(c, 'DELETE', `/${e(d._index)}/_doc/${e(d._id)}?refresh=true${routing(d)}`);
      await load();
    };
    const source = (r: number) => print(hits[r]._source ?? {}, 2);
    const view: Browser = new Browser({ open: edit, select: (r) => view.detail(facts(['_id', hits[r]._id], ['_index', hits[r]._index], ['_score', hits[r]._score]), text(source(r)), h('div', { class: 'page-actions' }, copyButton(() => source(r)), button('Editar…', () => edit(r)), button('Borrar…', () => remove(r)))),
      menu: (r) => [{ label: 'Editar…', key: keyText('list-open'), run: () => edit(r) }, { label: 'Copiar el documento', run: () => copy(source(r)) }, null, { label: 'Borrar…', danger: true, run: () => remove(r) }] });
    const load = async (size = 100) => {
      const q = query.value.trim();
      const order = sort.value.trim().split(',').filter((x) => x.trim()).map((x) => { const [name, way = 'asc'] = x.trim().split(':'); return { [name]: way }; });
      // A query in JSON goes as it is written.
      const body = `{"size":${size},"seq_no_primary_term":true,"track_total_hits":true,"sort":${JSON.stringify(order)},"query":${q.startsWith('{') ? q : JSON.stringify(q ? { query_string: { query: q } } : { match_all: {} })}}`;
      const got = await view.wait(() => rest<{ took: number; hits: { total: { value: number }; hits: Hit[] } }>(c, 'POST', `/${e(index)}/_search`, body));
      if (!got) return;
      hits = got.hits.hits;
      const total = got.hits.total.value;
      view.show(table(hits.map((d) => ({ _id: d._id, ...d._source })), ['_id']), `${plural(hits.length, 'documento', 'documentos')} de ${total.toLocaleString(locale)} · ${got.took} ms`, total > size && size < 10_000 ? () => load(Math.min(10_000, size * 10)) : undefined);
    };
    view.tools.append(h('label', { class: 'grow' }, 'Consulta', query), field('Orden', sort), button('Buscar', () => load(), { class: 'primary' }), button('Nuevo…', async () => {
      const [id, box] = [input({ placeholder: 'automático' }), area('{\n  \n}', 18)];
      await form(`Nuevo documento en ${index}`, 'Crear', [field('Identificador', id), field('Documento', box)], async () => { const i = id.value.trim(); await rest(c, i ? 'PUT' : 'POST', i ? `/${e(index)}/_create/${e(i)}?refresh=true` : `/${e(index)}/_doc?refresh=true`, box.value); await load(); });
    }), button('Campos', () => about(c, index, '_mapping', 'Campos')));
    attempt(() => load());
    return { el: view.el };
  });
}

async function run(c: Connection, source: string, list: string[], stopped: () => boolean) {
  for (const [i, request] of list.entries()) {
    const [first, ...rest] = request.split('\n');
    const [, method, path] = /^\s*(\w+)\s+(.*?)\s*$/.exec(first)!;
    const started = Date.now();
    const body = rest.join('\n').trim();
    const a = await send(c, method.toUpperCase(), path, body && /_bulk|_msearch/.test(path) ? `${body}\n` : body);
    showElement(source, list.length > 1 ? `${i + 1}: ${method.toUpperCase()} ${path}`.slice(0, 40) : `${a.status} ${path}`.slice(0, 40), h('div', { class: 'result' }, h('div', { class: 'result-text' }, text(a.text || null, 'Sin contenido')), h('div', { class: `result-foot${a.status >= 400 ? ' bad' : ''}` }, `${a.status} · ${Date.now() - started} ms`, copyButton(() => a.text))));
    if (stopped() || a.status >= 400) break;
  }
  if (list.some((l) => /^\s*(put|post|delete)\s/i.test(l) && !/_search|_count/.test(l.split('\n')[0]))) await refresh(c);
}
