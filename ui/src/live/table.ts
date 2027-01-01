import { keyIs } from '../commands';
import { attempt, h, menu, MenuItem, copy } from '../dom';
import { ago, News, Row as Any, trouble } from './common';
import { $s, locale } from '../i18n';

const ROW = 24;
const LETTER = 7.3;
interface Col<Row> { name: string; number: boolean; show: (r: Row) => string; sort?: (r: Row) => string | number; state?: boolean }
export interface What { kind: string; ns?: string; labels?: string; node?: string; filter?: string }
/** Where a list comes from. */
export interface Feed {
  open: (what: What) => WebSocket;
  /** Processor and memory of each thing, for the kinds that have them. */
  usage: (what: What) => Promise<Record<string, [number, number]>> | null;
  cpu: (n: number) => string;
  /** Whether things of this kind are in a namespace. */
  places?: (kind: string) => boolean;
  /** Without names nor ages, only its columns. */
  bare?: (kind: string) => boolean;
  order?: (kind: string) => { name: string; down: boolean };
  trouble: (e: Error, retry: () => unknown) => HTMLElement;
}
interface Limits { cpu?: number; memory?: number }

const memory = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} Gi` : `${Math.round(n / 1024 ** 2)} Mi`);

/** `12.2MB`, `1.5 GB`, `7`. */
const amount = (v: string) => { const m = /^(-?[\d.]+)\s*([kKMGTP]?)/.exec(v); return m ? Number(m[1]) * 1000 ** ' KMGTP'.indexOf(m[2].toUpperCase() || ' ') : 0; };
const when = (v: string) => (Date.parse(v) > Date.now() ? `en ${ago(new Date(2 * Date.now() - Date.parse(v)).toISOString())}` : ago(v) ? `hace ${ago(v)}` : v);

/** A list that follows what happens in the cluster. Only the rows on screen exist. */
export class LiveTable<M extends object = object> {
  private rows = new Map<string, Any<M>>();
  private shown: Any<M>[] = [];
  private columns: Col<Any<M>>[] = [];
  private widths: number[] = [];
  private own: [string, boolean][] = [];
  private order = { name: '', down: false };
  private filter = '';
  private metrics: Record<string, [number, number]> = {};
  /** Columns whose width the user has set. */
  private sized = new Set<string>();
  readonly chosen = new Set<string>();
  private at = '';
  private socket: WebSocket | null = null;
  private timers: number[] = [];
  private what!: What;
  private closed = false;
  private ready = false;
  private readonly head = h('div', { class: 'grid-head', role: 'row' });
  private readonly space = h('div', { class: 'grid-rows' });
  private readonly grid = h('div', { class: 'grid k8s-grid', tabindex: '0', role: 'grid', 'aria-multiselectable': true }, this.head, this.space);
  private readonly over = h('div', { class: 'k8s-over' });
  readonly status = h('span', { role: 'status' });
  readonly el = h('div', { class: 'page-list' }, this.over, this.grid);

  constructor(private readonly from: Feed, private readonly act: { open: (r: Any<M>, kind: string) => unknown; menu: (r: Any<M>[], kind: string) => (MenuItem | null)[]; changed?: () => void }) {
    this.grid.addEventListener('scroll', this.redraw, { passive: true });
    new ResizeObserver(this.redraw).observe(this.grid);
    const target = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>('.grid-row')?.dataset.key;
    this.grid.addEventListener('pointerdown', (e) => {
      const key = target(e);
      if (key === undefined) return;
      if (e.button === 2 && this.chosen.has(key)) return;
      if (e.button === 0 && e.shiftKey) this.range(key);
      else if (e.button === 0 && (e.ctrlKey || e.metaKey)) { if (!this.chosen.delete(key)) this.chosen.add(key); this.at = key; }
      else this.only(key);
      this.pick();
    });
    // By itself it would not take the focus, as the cell pressed is drawn again.
    this.grid.addEventListener('mousedown', (e) => { if (!(e.target as HTMLElement).closest('.grid-head')) { e.preventDefault(); this.grid.focus({ preventScroll: true }); } });
    this.grid.addEventListener('dblclick', (e) => { if (target(e) !== undefined) this.open(); });
    this.grid.addEventListener('contextmenu', (e) => { e.preventDefault(); if (target(e) !== undefined) menu(e.clientX, e.clientY, this.items()); });
    this.grid.addEventListener('keydown', (e) => {
      if (e.target !== this.grid || !this.shown.length) return;
      const page = Math.max(1, Math.floor(this.grid.clientHeight / ROW) - 2);
      const step = ({ ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page, Home: -1e9, End: 1e9 } as Record<string, number>)[e.key];
      if (step) {
        const i = Math.max(0, Math.min(this.shown.length - 1, this.shown.findIndex((r) => r.key === this.at) + step));
        if (e.shiftKey) this.range(this.shown[i].key, true); else this.only(this.shown[i].key);
        const top = i * ROW;
        if (top < this.grid.scrollTop) this.grid.scrollTop = top;
        else if (top + 2 * ROW > this.grid.scrollTop + this.grid.clientHeight) this.grid.scrollTop = top + 2 * ROW - this.grid.clientHeight;
        this.pick();
      } else if (keyIs(e, 'list-open')) this.open();
      else if (keyIs(e, 'list-all')) { this.shown.forEach((r) => this.chosen.add(r.key)); this.pick(); }
      else if (keyIs(e, 'list-copy') && this.chosen.size) attempt(() => copy(this.picked().map((r) => r.name).join('\n')));
      else if (keyIs(e, 'list-menu')) { const b = this.grid.querySelector('.chosen')?.getBoundingClientRect(); if (b) menu(b.left + 40, b.bottom, this.items()); }
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
  }

  private anchor = '';
  private only(key: string) { this.chosen.clear(); this.chosen.add(key); this.at = this.anchor = key; }
  private range(key: string, moves = false) {
    const [a, b] = [this.anchor || key, key].map((k) => this.shown.findIndex((r) => r.key === k)).sort((x, y) => x - y);
    this.chosen.clear();
    for (const r of this.shown.slice(Math.max(0, a), b + 1)) this.chosen.add(r.key);
    if (moves) this.at = key;
  }
  private pick() { this.draw(); this.act.changed?.(); }
  picked = () => this.shown.filter((r) => this.chosen.has(r.key));
  items = () => (this.chosen.size ? this.act.menu(this.picked(), this.what.kind) : []);
  private open() { const r = this.rows.get(this.at); if (r) attempt(() => this.act.open(r, this.what.kind)); }
  find = (key: string) => this.rows.get(key);
  focus = () => this.grid.focus();

  /** Shows this from now on. */
  watch(what: What) {
    if (what.kind !== this.what?.kind) this.order = this.from.order?.(what.kind) ?? { name: 'Nombre', down: false };
    this.stop();
    this.closed = false;
    this.what = what;
    this.rows.clear();
    this.chosen.clear();
    this.metrics = {};
    this.columns = [];
    this.ready = false;
    this.grid.hidden = true;
    this.over.replaceChildren(h('p', { class: 'hint' }, 'Conectando…'));
    this.status.textContent = '';
    this.connect();
    // Ages change by themselves.
    this.timers.push(window.setInterval(this.redraw, 10_000));
    {
      const own = what;
      let reading = false;
      const read = async () => {
        if (reading) return;
        if (document.hidden || !this.el.isConnected || this.el.offsetParent === null) return;
        const asked = this.from.usage(own);
        if (!asked) return;
        reading = true;
        const found = await asked.catch(() => null);
        reading = false;
        if (this.what !== own || !found) return;
        const first = !Object.keys(this.metrics).length;
        this.metrics = found;
        if (first && Object.keys(found).length) this.setColumns();
        this.arrange();
      };
      setTimeout(read, 400);
      this.timers.push(window.setInterval(read, 15_000));
    }
  }

  private connect() {
    const socket = (this.socket = this.from.open(this.what));
    let opened = false;
    socket.onopen = () => { opened = true; if (this.ready) this.rows.clear(); };
    socket.onmessage = (e) => { if (socket === this.socket) this.news(JSON.parse(e.data)); };
    socket.onclose = () => {
      if (this.closed || socket !== this.socket) return;
      this.status.textContent = 'Sin conexión con el IDE. Reintentando…';
      this.timers.push(window.setTimeout(() => { if (!this.closed && socket === this.socket) this.connect(); }, opened ? 1000 : 3000));
    };
  }

  private news(n: News) {
    if (n.columns) { this.own = n.columns.map(([name, number]) => [$s(name), number]); this.setColumns(); return; }
    if (n.failed) {
      this.stop();
      this.grid.hidden = true;
      this.over.replaceChildren(this.from.trouble(trouble(n.failed), () => this.watch(this.what)));
      this.status.textContent = '';
      return;
    }
    if (n.note) { this.over.replaceChildren(h('p', { class: 'hint' }, $s(n.note))); return; }
    if (n.lost) { this.status.textContent = 'Se ha perdido la conexión. Reintentando…'; return; }
    for (const r of n.rows ?? []) this.rows.set(r.key, r as Any<M>);
    for (const k of n.gone ?? []) { this.rows.delete(k); this.chosen.delete(k); }
    // Not everything says when it was made.
    if (!this.ready || (n.rows?.length && !this.columns.some((c) => c.name === 'Edad') && n.rows.some((r) => r.created))) this.setColumns();
    this.ready = true;
    this.arrange();
    this.act.changed?.();
  }

  private setColumns() {
    const { kind, ns } = this.what;
    const cols: Col<Any<M>>[] = [];
    const bare = this.from.bare?.(kind);
    if (this.from.places?.(kind) && !ns) cols.push({ name: 'Namespace', number: false, show: (r) => r.ns });
    if (!bare) cols.push({ name: 'Nombre', number: false, show: (r) => r.name });
    this.own.forEach(([name, number], i) => {
      const state = name === 'Estado' || name === 'Listos' || !!bare && name === 'Tipo';
      cols.push({ name, number, state,
      show: (r) => { const v = r.cells[i] ?? ''; return v[0] === '@' ? when(v.slice(1)) : state ? $s(v) : v; },
      sort: (r) => { const v = r.cells[i] ?? ''; return number ? amount(v) : v[0] === '@' ? Date.parse(v.slice(1)) || 0 : v; } });
    });
    if (Object.keys(this.metrics).length) {
      const use = (i: 0 | 1) => (r: Any<M>) => this.metrics[r.key]?.[i] ?? -1;
      const part = (i: 0 | 1, of: 'cpu' | 'memory', say: (n: number) => string) => (r: Any<M>) => { const v = use(i)(r); const all = (r.more as Limits)[of]; return v < 0 ? '' : say(v) + (all ? ` (${Math.round((v / all) * 100)} %)` : ''); };
      cols.push({ name: 'CPU', number: true, show: part(0, 'cpu', this.from.cpu), sort: use(0) }, { name: 'Memoria', number: true, show: part(1, 'memory', memory), sort: use(1) });
    }
    if (!bare && [...this.rows.values()].some((r) => r.created)) cols.push({ name: 'Edad', number: true, show: (r) => ago(r.created), sort: (r) => -(Date.parse(r.created) || 0) });
    const before = new Map(this.columns.map((c, i) => [c.name, this.widths[i]]));
    this.columns = cols;
    this.widths = cols.map((c) => before.get(c.name) ?? 0);
    this.head.replaceChildren();
  }

  private measure() {
    // They only grow, and not those that the user has set.
    const some = [...this.rows.values()].slice(0, 200);
    const before = String(this.widths);
    this.widths = this.columns.map((c, i) => {
      if (this.sized.has(c.name)) return this.widths[i];
      let longest = c.name.length + 2;
      for (const r of some) longest = Math.max(longest, Math.min(c.show(r).length, c.name === 'Mensaje' ? 110 : 52));
      return Math.max(this.widths[i] ?? 0, 54, Math.ceil(longest * LETTER) + 18);
    });
    if (String(this.widths) !== before || !this.head.children.length) this.heads();
  }
  private size() { this.head.style.width = this.space.style.width = `${this.widths.reduce((a, b) => a + b, 14)}px`; }
  private heads() {
    this.head.replaceChildren(h('span', { class: 'k8s-dot' }), ...this.columns.map((c, i) => {
      const bar = h('span', { class: 'grid-size', onclick: (e: Event) => e.stopPropagation(), onpointerdown: (e: PointerEvent) => {
        e.preventDefault();
        const [start, width] = [e.clientX, this.widths[i]];
        bar.setPointerCapture(e.pointerId);
        const move = (m: PointerEvent) => { this.sized.add(c.name); this.widths[i] = Math.max(30, width + m.clientX - start); cell.style.width = `${this.widths[i]}px`; this.size(); this.draw(); };
        bar.addEventListener('pointermove', move);
        bar.addEventListener('lostpointercapture', () => bar.removeEventListener('pointermove', move), { once: true });
      } });
      const on = this.order.name === c.name;
      const cell = h('button', { class: 'grid-name', role: 'columnheader', style: `width:${this.widths[i]}px`, 'aria-sort': on ? (this.order.down ? 'descending' : 'ascending') : undefined,
        onclick: () => { this.order = { name: c.name, down: on ? !this.order.down : false }; this.heads(); this.arrange(); } }, h('span', { class: 'name' }, c.name), on ? (this.order.down ? ' ↓' : ' ↑') : null, bar);
      return cell;
    }));
    this.size();
  }

  setFilter(text: string) { this.filter = text.trim().toLowerCase(); this.arrange(); this.act.changed?.(); }
  private arrange() {
    if (!this.ready || this.closed) return;
    this.measure();
    const words = this.filter.split(/\s+/).filter(Boolean);
    const of = this.columns.find((c) => c.name === this.order.name) ?? this.columns[0];
    const value = of.sort ?? of.show;
    const by = this.order.down ? -1 : 1;
    this.shown = [...this.rows.values()].filter((r) => { if (!words.length) return true; const all = this.columns.map((c) => c.show(r)).join(' ').toLowerCase(); return words.every((w) => all.includes(w)); })
      .map((r) => [value(r), r] as const)
      .sort(([a, x], [b, y]) => (typeof a === 'number' ? a - (b as number) : a.localeCompare(b as string, undefined, { numeric: true })) * by || x.key.localeCompare(y.key)).map(([, r]) => r);
    const bad = this.shown.filter((r) => r.state === 'bad').length;
    this.status.textContent = `${this.shown.length.toLocaleString(locale)}${this.shown.length < this.rows.size ? ` de ${this.rows.size.toLocaleString(locale)}` : ''}${bad ? ` · ${bad} con problemas` : ''}`;
    this.grid.hidden = !this.shown.length;
    this.over.replaceChildren(...(this.shown.length ? [] : [h('p', { class: 'hint' }, this.rows.size ? 'Nada coincide con el filtro.' : this.what.ns ? `No hay nada en ${this.what.ns}.` : 'No hay nada.')]));
    this.space.style.height = `${this.shown.length * ROW}px`;
    this.draw();
  }
  private frame = 0;
  private redraw = () => { this.frame ||= requestAnimationFrame(() => { this.frame = 0; this.draw(); }); };
  private draw() {
    const first = Math.max(0, Math.floor(this.grid.scrollTop / ROW) - 5);
    const last = Math.min(this.shown.length, first + Math.ceil(this.grid.clientHeight / ROW) + 10);
    const out: HTMLElement[] = [];
    // Those on screen are changed in place: making them again would lose a double click.
    const old = new Map([...this.space.children].map((x) => [(x as HTMLElement).dataset.key!, x as HTMLElement]));
    for (let i = first; i < last; i++) {
      const r = this.shown[i];
      const texts = this.columns.map((c) => c.show(r));
      const sign = `${i}\0${this.chosen.has(r.key)}\0${r.state}\0${this.widths}\0${texts.join('\0')}`;
      const was = old.get(r.key);
      if (was?.dataset.sign === sign) { out.push(was); continue; }
      const el = was ?? h('div', { role: 'row', 'data-key': r.key });
      el.dataset.sign = sign;
      el.className = `grid-row${this.chosen.has(r.key) ? ' chosen' : ''}${r.state ? ` is-${r.state}` : ''}`;
      el.setAttribute('aria-selected', String(this.chosen.has(r.key)));
      el.style.top = `${i * ROW}px`;
      el.replaceChildren(h('span', { class: 'k8s-dot' }), ...this.columns.map((c, j) => h('span', { class: `grid-cell${c.number ? ' number' : ''}${c.state ? ' state' : ''}`, role: 'gridcell', style: `width:${this.widths[j]}px`, title: texts[j].length * LETTER + 16 > this.widths[j] ? texts[j] : undefined }, texts[j])));
      out.push(el);
    }
    const same = out.length === this.space.children.length && out.every((x, i) => x === this.space.children[i]);
    if (!same) this.space.replaceChildren(...out);
  }

  stop() {
    this.closed = true;
    this.socket?.close();
    this.socket = null;
    this.timers.splice(0).forEach((t) => { clearInterval(t); clearTimeout(t); });
  }
}
