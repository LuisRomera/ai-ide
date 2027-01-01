import { keyIs, keyText } from './commands';
import { attempt, confirm, copy, dialog, h, icon, iconButton, menu, MenuItem } from './dom';

export interface Column { name: string; type: string; number: boolean }
export interface Rows { columns: Column[]; rows: (string | null)[][]; more: boolean }
/** How a table's rows are being looked at. */
export interface View { where: string; order: string; descending: boolean }

interface Tab {
  /** What produced it; running that again replaces its tabs. */
  source: string;
  title: string;
  el: HTMLElement;
  body: HTMLElement;
  data?: Rows;
}

export const resultsHooks = { show: () => {} };

const strip = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Resultados' });
const bodies = h('div', { class: 'result-bodies' });
const hint = h('p', { class: 'hint' }, 'Haz doble clic en una tabla del panel Bases de datos, o ejecuta una consulta en una consola SQL.');
const stop = iconButton('stop', 'Detener la consulta', () => attempt(() => stopping()));
const save = iconButton('save', 'Descargar estos resultados como CSV', () => { if (current?.data) download(current.title, current.data); });
const progress = h('span', { class: 'muted result-progress', role: 'status' });
export const resultsPanel = h('div', { class: 'terminals results-panel' },
  h('div', { class: 'tab-bar' }, strip, progress, stop, save, iconButton('close', 'Cerrar todos los resultados', () => { tabs.splice(0).forEach(remove); choose(null); })), bodies);
bodies.append(hint);
stop.disabled = save.disabled = true;

const tabs: Tab[] = [];
let current: Tab | null = null;
let stopping: () => unknown = () => {};

export function setRunning(running: (() => unknown) | null) {
  stop.disabled = !running;
  stopping = running ?? (() => {});
  resultsPanel.classList.toggle('busy', !!running);
  showProgress('');
}
/** How far a long script has got. */
export function showProgress(text: string) { progress.textContent = text; }

function remove(t: Tab) { t.el.remove(); t.body.remove(); }
function choose(t: Tab | null) {
  current = t;
  for (const x of tabs) {
    x.el.classList.toggle('active', x === t);
    x.el.setAttribute('aria-selected', String(x === t));
    x.body.hidden = x !== t;
  }
  hint.hidden = !!t;
  save.disabled = !t?.data;
  t?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function add(source: string, title: string, body: HTMLElement, data?: Rows) {
  const t: Tab = { source, title, body, data, el: h('div', { class: 'tab', role: 'tab', tabindex: '0', title, onclick: () => choose(t), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') choose(t); } },
    icon(data ? 'table' : 'terminal'), h('span', { class: 'name' }, title),
    iconButton('close', `Cerrar ${title}`, (e) => { e.stopPropagation(); const at = tabs.indexOf(t); tabs.splice(at, 1); remove(t); if (current === t) choose(tabs[at] ?? tabs[at - 1] ?? null); })) };
  tabs.push(t);
  strip.append(t.el);
  bodies.append(body);
  return t;
}

/** Forgets what this source showed before, and shows the panel. */
export function begin(source: string) {
  for (const t of tabs.filter((x) => x.source === source)) { tabs.splice(tabs.indexOf(t), 1); remove(t); }
  if (current && !tabs.includes(current)) choose(tabs.at(-1) ?? null);
  resultsHooks.show();
}

const count = (n: number) => `${n} ${n === 1 ? 'fila' : 'filas'}`;

/** Shows rows. With `more`, the user can ask for those that did not come. */
export function showRows(source: string, title: string, data: Rows, ms: number, more?: () => unknown) {
  const foot = h('div', { class: 'result-foot' }, `${count(data.rows.length)} · ${ms} ms`,
    data.more ? h('span', {}, 'Hay más filas') : null, data.more && more ? h('button', { onclick: () => attempt(more) }, 'Cargar más') : null);
  choose(add(source, title, h('div', { class: 'result' }, grid(data), foot), data));
}

/** Rows of a table, which can be filtered and sorted by the database. */
export function showTable(source: string, title: string, data: Rows, ms: number, view: View, load: (view: View, more?: boolean) => unknown) {
  const where = h('input', { value: view.where, placeholder: "precio > 10 AND nombre LIKE 'A%'", 'aria-label': 'Condición para filtrar', spellcheck: 'false', class: 'mono',
    onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') attempt(() => load({ ...view, where: where.value.trim() })); } });
  const sort = (name: string) => load(view.order !== name ? { ...view, order: name, descending: false } : view.descending ? { ...view, order: '', descending: false } : { ...view, descending: true });
  const foot = h('div', { class: 'result-foot' }, `${count(data.rows.length)} · ${ms} ms`,
    data.more ? h('span', {}, 'Hay más filas') : null, data.more ? h('button', { onclick: () => attempt(() => load(view, true)) }, 'Cargar más') : null);
  choose(add(source, title, h('div', { class: 'result' },
    h('label', { class: 'result-filter' }, 'WHERE', where, iconButton('refresh', 'Volver a leer la tabla', () => attempt(() => load({ ...view, where: where.value.trim() })))),
    grid(data, view, sort), foot), data));
}

/** What the statements without rows did, and errors. */
export function showLog(source: string, lines: { text: string; error?: boolean; /** Goes to what the line is about. */ go?: () => unknown }[]) {
  choose(add(source, lines.some((l) => l.error) ? 'Error' : 'Salida', h('div', { class: 'output' }, ...lines.map((l) => l.go ? h('button', { class: `out${l.error ? ' stderr' : ''}`, title: 'Ir a esta consulta', onclick: () => attempt(l.go!) }, l.text) : h('div', { class: `out${l.error ? ' stderr' : ''}` }, l.text)))));
}

/** Shows something made elsewhere. */
export function showElement(source: string, title: string, el: HTMLElement) { choose(add(source, title, el)); }

// ---------- Grid ----------

const ROW = 24;
const LETTER = 7.3;

/** For lists where each row is a thing: a message, a document. */
export interface Items { select?: (row: number) => unknown; open?: (row: number) => unknown; menu?: (row: number) => (MenuItem | null)[]; /** What to show for no value. */ none?: string }
export interface Grid extends HTMLElement { /** After changing the rows; `added` is how many are new at the start. */ update: (added?: number) => void }

/** Only the rows on screen exist, so thousands of them scroll smoothly. */
export function grid(data: Rows, view?: View, sort?: (name: string) => unknown, items?: Items): Grid {
  const { columns, rows } = data;
  const widths = columns.map((c, i) => {
    let longest = c.name.length + 3;
    for (const r of rows.slice(0, 200)) longest = Math.max(longest, r[i] === null ? 4 : Math.min(r[i]!.length, 60));
    return Math.min(420, Math.max(60, Math.ceil(longest * LETTER) + 18));
  });
  const digits = Math.max(36, String(rows.length).length * LETTER + 16);
  let [row, column] = [items ? -1 : 0, 0];
  const space = h('div', { class: 'grid-rows', style: `height:${rows.length * ROW}px` });
  const head = h('div', { class: 'grid-head', role: 'row' }, h('span', { class: 'grid-number', style: `width:${digits}px` }));
  const el = h('div', { class: 'grid', tabindex: '0', role: 'grid', 'aria-rowcount': rows.length + 1, 'aria-colcount': columns.length }, head, space);
  const size = () => { head.style.width = space.style.width = `${digits + widths.reduce((a, b) => a + b, 0)}px`; };
  const cells = columns.map((c, i) => {
    const bar = h('span', { class: 'grid-size', onclick: (e: Event) => e.stopPropagation(), onpointerdown: (e: PointerEvent) => {
      e.preventDefault();
      const [start, width] = [e.clientX, widths[i]];
      bar.setPointerCapture(e.pointerId);
      const move = (m: PointerEvent) => { widths[i] = Math.max(30, width + m.clientX - start); cells[i].style.width = `${widths[i]}px`; size(); draw(); };
      bar.addEventListener('pointermove', move);
      bar.addEventListener('lostpointercapture', () => bar.removeEventListener('pointermove', move), { once: true });
    } });
    return h(sort ? 'button' : 'span', { class: 'grid-name', role: 'columnheader', title: `${c.name}: ${c.type}`, style: `width:${widths[i]}px`, onclick: sort ? () => attempt(() => sort(c.name)) : undefined,
      'aria-sort': view?.order === c.name ? (view.descending ? 'descending' : 'ascending') : undefined },
      h('span', { class: 'name' }, c.name), view?.order === c.name ? (view.descending ? ' ↓' : ' ↑') : null, bar);
  });
  head.append(...cells);
  size();

  const draw = () => {
    const first = Math.max(0, Math.floor(el.scrollTop / ROW) - 5);
    const last = Math.min(rows.length, first + Math.ceil(el.clientHeight / ROW) + 10);
    const out: HTMLElement[] = [];
    for (let r = first; r < last; r++) {
      out.push(h('div', { class: `grid-row${items && r === row ? ' chosen' : ''}`, role: 'row', 'aria-rowindex': r + 2, style: `top:${r * ROW}px` }, h('span', { class: 'grid-number', style: `width:${digits}px` }, String(r + 1)),
        ...columns.map((c, i) => {
          const v = rows[r][i];
          return h('span', { class: `grid-cell${v === null ? ' null' : c.number ? ' number' : ''}${!items && r === row && i === column ? ' selected' : ''}`, role: 'gridcell', style: `width:${widths[i]}px`, 'data-at': `${r} ${i}` },
            v === null ? items?.none ?? 'NULL' : v.length > 300 ? v.slice(0, 300) : v);
        })));
    }
    space.replaceChildren(...out);
  };
  let frame = 0;
  const redraw = () => { frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); };
  el.addEventListener('scroll', redraw, { passive: true });
  new ResizeObserver(redraw).observe(el);

  const select = (r: number, c: number) => {
    const before = row;
    row = Math.max(0, Math.min(rows.length - 1, r));
    column = Math.max(0, Math.min(columns.length - 1, c));
    const [top, left] = [row * ROW, widths.slice(0, column).reduce((a, b) => a + b, 0)];
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + 2 * ROW > el.scrollTop + el.clientHeight) el.scrollTop = top + 2 * ROW - el.clientHeight;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (left + widths[column] + digits > el.scrollLeft + el.clientWidth) el.scrollLeft = left + widths[column] + digits - el.clientWidth;
    draw();
    if (row !== before && items?.select) attempt(() => items.select!(row));
  };
  const at = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>('[data-at]')?.dataset.at?.split(' ').map(Number);
  const text = () => rows[row]?.[column] ?? '';
  const view_ = () => row < 0 ? undefined : items?.open ? items.open(row) : dialog({ title: columns[column].name, ok: 'Cerrar', cancel: '', wide: true, body: [h('textarea', { class: 'mono', rows: '14', readonly: true, value: text() }), h('p', { class: 'muted' }, columns[column].type)] });
  el.addEventListener('pointerdown', (e) => { const p = at(e); if (p && (p[0] !== row || p[1] !== column)) select(p[0], p[1]); }); // drawing again would lose the double click
  el.addEventListener('mousedown', (e) => { if (!head.contains(e.target as Node) && e.offsetX < el.clientWidth) { e.preventDefault(); el.focus({ preventScroll: true }); } }); // the cell pressed is drawn again, so it would not take the focus
  el.addEventListener('dblclick', (e) => { if (at(e)) attempt(view_); });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!rows.length || !at(e)) return;
    menu(e.clientX, e.clientY, [
      ...(items?.menu ? [...items.menu(row), null] : []),
      ...(items ? [] : [{ label: 'Ver el valor completo', key: keyText('list-open'), run: view_ }, null]),
      { label: 'Copiar el valor', key: keyText('list-copy'), run: () => copy(text()) },
      { label: 'Copiar la fila como CSV', run: () => copy(csv({ ...data, rows: [rows[row]] })) },
      { label: 'Copiar todo como CSV', run: () => copy(csv(data)) },
    ]);
  });
  el.addEventListener('keydown', (e) => {
    if (e.target !== el || !rows.length) return;
    const page = Math.max(1, Math.floor(el.clientHeight / ROW) - 2);
    const steps: Record<string, [number, number]> = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageDown: [page, 0], PageUp: [-page, 0], Home: [0, -1e6], End: [0, 1e6] };
    if (steps[e.key]) select(row + steps[e.key][0], column + steps[e.key][1]);
    else if (keyIs(e, 'list-open')) attempt(view_);
    else if (keyIs(e, 'list-copy')) attempt(() => copy(text()));
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  return Object.assign(el, { update(added = 0) {
    if (row >= 0) row += added;
    space.style.height = `${rows.length * ROW}px`;
    if (el.scrollTop > 0) el.scrollTop += added * ROW;
    draw();
  } });
}

const quote = (v: string | null) => (v === null ? '' : v === '' || /[",\r\n]|^\s|\s$/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const csv = (d: Rows) => [d.columns.map((c) => c.name), ...d.rows].map((r) => r.map(quote).join(',')).join('\r\n') + '\r\n';
function download(title: string, d: Rows) {
  attempt(async () => {
    if (d.more && !(await confirm('Descargar como CSV', `Se guardarán solo las ${d.rows.length} filas que se han leído.`, 'Descargar'))) return;
    const a = h('a', { href: URL.createObjectURL(new Blob(['\ufeff', csv(d)], { type: 'text/csv' })), download: `${title.replace(/[\\/:*?"<>|]/g, '_')}.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
}
