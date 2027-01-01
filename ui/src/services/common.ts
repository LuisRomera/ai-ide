import { attempt, confirm, copy, dialog, h, iconButton, MenuItem, resizer } from '../dom';
import { grid, Grid, Rows } from '../results';
import type { Connection } from '../api';
import { pretty } from './json';
import { locale } from '../i18n';

/** How the panel shows a kind of server that is not a SQL database. */
export interface Service {
  children: (c: Connection) => Promise<HTMLElement[]>;
  menu?: (c: Connection) => (MenuItem | null)[];
  console?: { extension: string; language: string; hint: string; start: string; run: (c: Connection, source: string, list: string[], stopped: () => boolean) => Promise<void> };
}

export const field = (text: string, el: HTMLElement) => h('label', {}, text, el);
export const input = (props: object = {}) => h('input', { spellcheck: 'false', autocomplete: 'off', ...props });
export const area = (value = '', rows = 10, props: object = {}) => h('textarea', { class: 'mono', rows: String(rows), spellcheck: 'false', value, ...props });
export function select(options: [string, string][], value: string, props: object = {}) {
  const s = h('select', { ...props }, ...options.map(([v, text]) => h('option', { value: v }, text)));
  s.value = value;
  if (s.selectedIndex < 0) s.selectedIndex = 0;
  return s;
}
export const check = (text: string, checked = false) => { const box = h('input', { type: 'checkbox', checked }); return { box, el: h('label', { class: 'check' }, box, text) }; };
export const button = (text: string, run: () => unknown, props: object = {}) => h('button', { type: 'button', onclick: () => attempt(run), ...props }, text);
export const form = (title: string, ok: string, body: (HTMLElement | null)[], submit: () => unknown) => dialog({ title, ok, wide: true, body: [h('div', { class: 'db-form' }, ...body)], submit });
export const whole = (text: string, name: string, least = 0) => { const n = Number(text.trim()); if (!text.trim() || !Number.isInteger(n) || n < least) throw new Error(`${name}: escribe un número entero${least > 0 ? ` a partir de ${least}` : ''}`); return n; };
export const plural = (n: number, one: string, many: string) => `${n.toLocaleString(locale)} ${n === 1 ? one : many}`;

const two = (n: number, digits = 2) => String(n).padStart(digits, '0');
export function time(ms: number) {
  if (!(ms > 0)) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${two(d.getMilliseconds(), 3)}`;
}
/** The local time now, as fields for dates want it. */
export const now = (ms = Date.now()) => time(ms).slice(0, 16).replace(' ', 'T');
export const columns = (...names: (string | [string, 'number'])[]) => names.map((n) => (typeof n === 'string' ? { name: n, type: '', number: false } : { name: n[0], type: '', number: true }));

const TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
/** Text to read, with colours if it is JSON. */
export function text(value: string | null, none = 'Sin contenido') {
  if (value === null) return h('p', { class: 'hint' }, none);
  const shown = value.length < 2_000_000 ? pretty(value) : value;
  const el = h('pre', { class: 'text-view', tabindex: '0' });
  if (shown.length > 200_000 || !/^\s*[[{]/.test(shown) || shown === value && !/^\s*[[{]\s*(["\]}]|\d|[[{tfn-])/.test(shown)) { el.textContent = shown; return el; }
  let last = 0;
  for (const m of shown.matchAll(TOKEN)) {
    el.append(shown.slice(last, m.index), h('span', { class: m[2] ? 'j-key' : m[1] ? 'j-text' : 'j-value' }, m[1] ?? m[0]), m[2] ?? '');
    last = m.index + m[0].length;
  }
  el.append(shown.slice(last));
  return el;
}

export function facts(...pairs: ([string, string | number | null | undefined] | null)[]) {
  return h('dl', { class: 'facts' }, ...pairs.filter((p) => p && p[1] !== null && p[1] !== undefined && p[1] !== '').flatMap((p) => [h('dt', {}, p![0]), h('dd', {}, String(p![1]))]));
}
export const section = (title: string, ...body: (HTMLElement | null)[]) => h('section', {}, h('h3', {}, title), ...body);
export const copyButton = (value: () => string) => iconButton('copy', 'Copiar', () => attempt(() => copy(value())));

export function download(name: string, bytes: BlobPart) {
  const a = h('a', { href: URL.createObjectURL(new Blob([bytes])), download: name.replace(/[\\/:*?"<>|]/g, '_') });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Asks before something that cannot be undone, writing the name when a slip would be serious. */
export async function sure(title: string, what: string, ok: string, name?: string): Promise<boolean> {
  if (!name) return confirm(title, what, ok);
  const box = input({ placeholder: name });
  return dialog({ title, ok, danger: true, body: [h('p', {}, what), h('label', {}, `Escribe ${name} para confirmar`, box)], submit: () => { if (box.value.trim() !== name) throw new Error('El nombre no coincide'); } });
}

/** A list with the detail of the chosen row at its side. */
export class Browser {
  readonly tools = h('div', { class: 'page-tools' });
  private readonly status = h('span', { role: 'status' });
  private readonly foot = h('div', { class: 'result-foot' }, this.status);
  private readonly left = h('div', { class: 'page-list' });
  readonly right = h('div', { class: 'page-detail', hidden: true });
  private readonly bar = resizer('x', () => this.right.offsetWidth, () => {}, () => {});
  readonly el: HTMLElement;
  private rows: Rows | null = null;
  private table: Grid | null = null;
  private turn = 0;

  constructor(private readonly items: { select?: (row: number) => unknown; open?: (row: number) => unknown; menu?: (row: number) => (MenuItem | null)[] } = {}, hint = '') {
    this.bar = resizer('x', () => -this.right.offsetWidth, (x) => { this.right.style.width = `${Math.max(180, Math.min(-x, this.el.offsetWidth - 180))}px`; }, () => {});
    this.bar.hidden = true;
    this.el = h('div', { class: 'page' }, this.tools, h('div', { class: 'page-body' }, this.left, this.bar, this.right), this.foot);
    if (hint) this.left.append(h('p', { class: 'hint' }, hint));
  }

  show(rows: Rows, status: string, more?: () => unknown) {
    this.rows = rows;
    this.table = rows.rows.length ? grid(rows, undefined, undefined, { none: '', ...this.items }) : null;
    this.left.replaceChildren(this.table ?? h('p', { class: 'hint' }, 'No hay nada que mostrar.'));
    this.say(status, more);
    this.detail();
  }
  /** Puts new rows before the others. */
  prepend(rows: (string | null)[][], limit = 2000) {
    if (!rows.length || !this.rows) return;
    const was = this.table;
    this.rows.rows.unshift(...rows);
    this.rows.rows.length = Math.min(this.rows.rows.length, limit);
    if (was) was.update(rows.length);
    else { this.table = grid(this.rows, undefined, undefined, { none: '', ...this.items }); this.left.replaceChildren(this.table); }
  }
  say(status: string, more?: () => unknown) {
    this.status.textContent = status;
    this.foot.replaceChildren(this.status, ...(more ? [button('Cargar más', more)] : []));
  }
  /** Without content, hides the detail. */
  detail(...content: (Node | null)[]) {
    this.right.hidden = this.bar.hidden = !content.length;
    this.right.replaceChildren(...content.filter((x) => x !== null));
    this.right.scrollTop = 0;
  }
  /** Runs something that takes time. Null when something newer was asked meanwhile. */
  async wait<T>(work: () => Promise<T>): Promise<T | null> {
    const turn = ++this.turn;
    this.el.classList.add('busy');
    const before = this.status.textContent;
    this.status.textContent = 'Leyendo…';
    try {
      const v = await work();
      return turn === this.turn ? v : null;
    } catch (e) {
      if (turn === this.turn) this.status.textContent = before;
      throw e;
    } finally {
      if (turn === this.turn) this.el.classList.remove('busy');
    }
  }
}

/** Repeats something while its page is open, never two at once. */
export function poll(el: HTMLElement, ms: number, work: () => Promise<unknown>, failed: (e: Error) => void): () => void {
  let on = true;
  const step = async () => {
    if (!on || !el.isConnected) return;
    try { await work(); } catch (e) { if (on) { on = false; failed(e as Error); } }
    if (on) setTimeout(step, ms);
  };
  void step();
  return () => { on = false; };
}
