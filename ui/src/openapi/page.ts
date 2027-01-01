/** The page of an OpenAPI document: what the API has, and a way to try it. */
import * as monaco from 'monaco-editor';
import { api } from '../api';
import { type Doc } from '../docs';
import { attempt, copy, debounce, h, icon, iconButton } from '../dom';
import { onPrefs } from '../prefs';
import { page as markdown, colour } from '../preview';
import { type Answer, bytes, checked, follow, goTo } from './index';
import { at, type Checked, isObj, METHODS, type Obj, type Value } from './spec';

/** A value and the file it is in: references are from there. */
interface Here { v: Value | undefined; uri: string }
interface Operation { id: string; method: string; path: string; op: Obj; item: Obj; uri: string; line: number }
interface Form { open: boolean; values: Record<string, string>; type?: string; body: Record<string, string>; files: Record<string, File>; answer?: HTMLElement; busy?: AbortController }
interface Kept { forms: Map<string, Form>; server: string; auth: Record<string, string>; filter: string; models: Set<string>; closed: Set<string>; secrets: boolean }

const str = (v: Value | undefined) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const list = (v: Value | undefined): Value[] => (Array.isArray(v) ? v : []);
const entries = (v: Value | undefined): [string, Value][] => (isObj(v) ? Object.entries(v).filter(([k]) => !k.startsWith('x-')) : []);
const text = (v: Value | undefined, cls = '') => { const s = str(v); if (!s) return null; const el = h('div', { class: `md api-text ${cls}` }); el.append(markdown(s)); el.querySelectorAll<HTMLElement>('pre[data-lang]').forEach((p) => void colour(p).catch(() => {})); return el; };
const kept = new Map<string, Kept>();

export class ApiPage {
  private inner = h('div', { class: 'api' });
  readonly el = h('div', { class: 'md-view api-view', tabindex: '0', 'aria-label': 'Vista previa' }, this.inner);
  private doc: Doc | null = null;
  private made: Checked | null = null;
  private listening: monaco.IDisposable[] = [];
  private others = new Map<string, Checked | null>();
  private operations: { o: Operation; el: HTMLDetailsElement }[] = [];
  private together = false;
  private timer = 0;
  /** How long it takes to draw: a big one waits for a longer rest. */
  private cost = 0;
  private state!: Kept;

  constructor(private editor: monaco.editor.IStandaloneCodeEditor) {
    this.el.addEventListener('click', (e) => {
      const a = (e.target as Element).closest?.('a[href]');
      if (!a) return;
      e.preventDefault();
      if (/^(https?:|mailto:)/i.test(a.getAttribute('href')!)) window.open(a.getAttribute('href')!, '_blank', 'noopener');
    });
    editor.onDidChangeCursorPosition((e) => { if (this.together && e.source !== 'api') this.show(this.doc, true, e.position.lineNumber); });
    onPrefs.push(() => { if (this.doc) this.draw(); });
  }

  show(doc: Doc | null, together = false, line?: number) {
    this.together = together;
    if (doc !== this.doc) {
      this.listening.forEach((d) => d.dispose());
      this.listening = [];
      this.doc = doc;
      this.made = null;
      this.others.clear();
      this.inner.replaceChildren();
      if (doc) {
        if (!kept.has(doc.uri)) kept.set(doc.uri, { forms: new Map(), server: '', auth: {}, filter: '', models: new Set(), closed: new Set(), secrets: false });
        this.state = kept.get(doc.uri)!;
        this.listening = [doc.model.onDidChangeContent(() => { clearTimeout(this.timer); this.timer = window.setTimeout(() => void this.load(), Math.max(350, this.cost * 4)); })];
        void this.load(line);
        return;
      }
    }
    if (line !== undefined) this.go(line);
  }
  private async load(line?: number) {
    const doc = this.doc;
    if (!doc || doc.model.isDisposed()) return;
    const made = await checked(doc.model).catch(() => null);
    if (doc !== this.doc || !made) return;
    // While something is half written, what was there before is more useful.
    if (!isObj(made.value) || (this.made && made.problems.some((p) => p.code === 'syntax'))) { if (!this.made) this.inner.replaceChildren(h('p', { class: 'hint' }, 'El documento tiene errores de escritura. Corrígelos para verlo aquí.')); return; }
    this.made = made;
    const start = performance.now();
    this.draw();
    this.cost = performance.now() - start;
    if (line !== undefined) this.go(line);
  }

  line() { const top = this.el.getBoundingClientRect().top; return this.operations.find((x) => x.el.getBoundingClientRect().bottom > top)?.o.line ?? 1; }
  go(line: number) {
    const found = this.operations.filter((x) => x.o.line <= line).sort((a, b) => b.o.line - a.o.line)[0];
    for (const x of this.operations) x.el.classList.toggle('here', x === found && line > 1);
    if (found && line > 1) found.el.scrollIntoView({ block: 'nearest' }); else if (line <= 1) this.el.scrollTop = 0;
  }

  // ---------- References ----------

  /** Follows references. Those to other files are read the first time, and then it is drawn again. */
  private deref(v: Value | undefined, uri: string, depth = 0): Here & { name: string } {
    let name = '';
    while (isObj(v) && typeof v.$ref === 'string' && depth++ < 20) {
      const [file, pointer = ''] = v.$ref.split('#');
      name = decodeURIComponent(pointer.slice(pointer.lastIndexOf('/') + 1)) || file;
      let root: Value | undefined = uri === this.doc!.uri ? this.made!.value : this.others.get(uri)?.value;
      if (file) {
        const key = `${uri}\n${file}`;
        if (!this.others.has(key)) {
          this.others.set(key, null);
          void follow(uri, `${file}#`).then((t) => { if (t) { this.others.set(key, { ...t.made, files: [{ ref: t.uri, from: 0, to: 0 }] }); this.others.set(t.uri, t.made); this.again(); } }).catch(() => {});
        }
        const o = this.others.get(key);
        if (!o) return { v: undefined, uri, name };
        root = o.value;
        uri = o.files[0].ref;
      }
      v = pointer ? at(root, pointer) : root;
    }
    return { v, uri, name };
  }
  private again = debounce(60, () => { if (this.doc && this.made) this.draw(); });

  // ---------- The page ----------

  private draw() {
    const { value, places, version } = this.made!;
    const root = value as Obj;
    const uri = this.doc!.uri;
    const model = this.doc!.model;
    const s = this.state;
    const scroll = this.el.scrollTop;
    const info = isObj(root.info) ? root.info : {};
    const servers = this.servers(root, version);
    if (!s.server) s.server = servers[0] ?? 'http://localhost:8080';
    const names = h('datalist', { id: 'api-servers' }, ...servers.map((v) => h('option', { value: v })));
    const filter = h('input', { type: 'search', value: s.filter, placeholder: 'Filtrar operaciones', 'aria-label': 'Filtrar operaciones', oninput: () => { s.filter = filter.value; this.filter(); } });
    const schemes = entries(at(root, version === 2 ? '/securityDefinitions' : '/components/securitySchemes')).map(([k, v]) => [k, this.deref(v, uri).v] as const).filter((x): x is readonly [string, Obj] => isObj(x[1]));
    this.inner.replaceChildren(
      h('header', {}, h('h1', {}, str(info.title) || 'API', h('span', { class: 'api-version' }, str(info.version))), text(info.description)),
      h('div', { class: 'api-bar' }, h('label', {}, 'Servidor', h('input', { list: 'api-servers', value: s.server, spellcheck: 'false', oninput: (e: Event) => { s.server = (e.target as HTMLInputElement).value.trim(); } }), names), filter),
    );
    if (schemes.length) this.inner.append(h('details', { class: 'api-auth', open: s.secrets, ontoggle: (e: Event) => { s.secrets = (e.target as HTMLDetailsElement).open; } }, h('summary', {}, icon('key'), 'Autorización'), ...schemes.map(([k, v]) => {
      const basic = v.type === 'basic' || (v.type === 'http' && str(v.scheme).toLowerCase() === 'basic');
      return h('label', {}, h('span', {}, k, ' ', h('span', { class: 'muted' }, v.type === 'apiKey' ? `${str(v.name)} (${str(v.in)})` : str(v.scheme) || str(v.type))),
        h('input', { type: basic ? 'text' : 'password', autocomplete: 'off', value: s.auth[k] ?? '', placeholder: basic ? 'usuario:contraseña' : v.type === 'apiKey' ? 'Clave' : 'Token', oninput: (e: Event) => { s.auth[k] = (e.target as HTMLInputElement).value; } }));
    }), h('p', { class: 'muted' }, 'Solo se guarda mientras esta página está abierta.')));

    const tags = new Map<string, { about: Value | undefined; all: Operation[] }>();
    for (const t of list(root.tags)) if (isObj(t)) tags.set(str(t.name), { about: t.description, all: [] });
    const lineOf = (p: string) => (p in places ? model.getPositionAt(places[p]).lineNumber : 1);
    const collect = (group: string, base: string) => {
      for (const [path, raw] of entries(root[group])) {
        const { v: item, uri: where } = this.deref(raw, uri);
        if (!isObj(item)) continue;
        for (const method of METHODS) {
          const op = item[method];
          if (!isObj(op)) continue;
          const here = `/${group}/${path.replaceAll('~', '~0').replaceAll('/', '~1')}`;
          const o: Operation = { id: `${method} ${path}`, method, path, op, item, uri: where, line: lineOf(`${here}/${method}` in places ? `${here}/${method}` : here) };
          for (const t of list(op.tags).length ? list(op.tags).map(str) : [base]) { if (!tags.has(t)) tags.set(t, { about: undefined, all: [] }); tags.get(t)!.all.push(o); }
        }
      }
    };
    collect('paths', 'Operaciones');
    collect('webhooks', 'Webhooks');
    this.operations = [];
    for (const [t, { about, all }] of tags) if (all.length) {
      const group = h('details', { class: 'api-tag', open: !s.closed.has(t) }, h('summary', {}, h('h2', {}, t), about ? h('span', { class: 'muted' }, str(about)) : null), ...all.map((o) => this.operation(o)));
      group.addEventListener('toggle', () => { if (group.open) s.closed.delete(t); else s.closed.add(t); });
      this.inner.append(group);
    }
    if (!this.operations.length) this.inner.append(h('p', { class: 'hint' }, 'Todavía no hay operaciones. Añádelas dentro de paths.'));
    const models = entries(at(root, version === 2 ? '/definitions' : '/components/schemas'));
    if (models.length) this.inner.append(h('section', { class: 'api-models' }, h('h2', {}, 'Esquemas'), ...models.map(([name, v]) => {
      const d = h('details', { open: s.models.has(name) }, h('summary', {}, h('b', {}, name), h('span', { class: 'muted' }, this.typeOf(v, uri)), this.toCode(uri, `#/${version === 2 ? 'definitions' : 'components/schemas'}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`)));
      const fill = () => { if (d.open) s.models.add(name); else s.models.delete(name); if (d.open && d.children.length === 1) d.append(this.schema(v, uri)); };
      d.addEventListener('toggle', fill);
      fill();
      return d;
    })));
    this.filter();
    this.el.scrollTop = scroll;
  }
  private toCode = (uri: string, ref: string) => iconButton('md-code', 'Ver en el código', (e) => { e.preventDefault(); e.stopPropagation(); attempt(() => goTo(uri, ref)); });
  private filter() {
    const words = this.state.filter.toLowerCase().split(/\s+/).filter(Boolean);
    for (const { o, el } of this.operations) { const all = `${o.id} ${str(o.op.summary)} ${str(o.op.operationId)} ${list(o.op.tags).join(' ')}`.toLowerCase(); el.hidden = !words.every((w) => all.includes(w)); }
    for (const g of this.inner.querySelectorAll<HTMLElement>('.api-tag')) g.hidden = !g.querySelector('.api-op:not([hidden])');
  }
  private servers(root: Obj, version: number): string[] {
    const whole = (u: string) => (/^[a-z]+:\/\//i.test(u) ? u : `http://localhost:8080${u.startsWith('/') ? u : `/${u}`}`).replace(/\/$/, '');
    if (version === 2) return (list(root.schemes).length ? list(root.schemes).map(str) : ['http']).map((x) => whole(`${x}://${str(root.host) || 'localhost:8080'}${str(root.basePath)}`));
    return list(root.servers).filter(isObj).map((x) => whole(str(x.url).replace(/\{([^}]+)\}/g, (_, n: string) => str(at(x.variables, `/${n}/default`)))));
  }

  // ---------- An operation ----------

  private operation(o: Operation): HTMLElement {
    const forms = this.state.forms;
    if (!forms.has(o.id)) forms.set(o.id, { open: false, values: {}, body: {}, files: {} });
    const form = forms.get(o.id)!;
    const el = h('details', { class: `api-op ${o.method}${o.op.deprecated ? ' deprecated' : ''}`, open: form.open },
      h('summary', {}, h('span', { class: 'api-method' }, o.method.toUpperCase()), h('span', { class: 'api-path' }, o.path), h('span', { class: 'muted api-summary' }, str(o.op.summary)), o.op.deprecated ? h('span', { class: 'api-old' }, 'obsoleta') : null,
        iconButton('md-code', 'Ver en el código', (e) => { e.preventDefault(); this.editor.revealLineInCenter(o.line); attempt(() => goTo(this.doc!.uri, `#/${o.path.startsWith('/') ? 'paths' : 'webhooks'}/${o.path.replaceAll('~', '~0').replaceAll('/', '~1')}/${o.method}`)); })));
    const fill = () => { form.open = el.open; if (el.open && el.children.length === 1) el.append(this.inside(o, form)); };
    el.addEventListener('toggle', fill);
    fill();
    this.operations.push({ o, el });
    return el;
  }
  private parameters(o: Operation): { p: Obj; uri: string }[] {
    const all = new Map<string, { p: Obj; uri: string }>();
    for (const raw of [...list(o.item.parameters), ...list(o.op.parameters)]) { const { v, uri } = this.deref(raw, o.uri); if (isObj(v)) all.set(`${str(v.in)} ${str(v.name)}`, { p: v, uri }); }
    return [...all.values()];
  }
  private inside(o: Operation, form: Form): HTMLElement {
    const v2 = this.made!.version === 2;
    const all = this.parameters(o);
    const plain = all.filter(({ p }) => p.in !== 'body' && p.in !== 'formData');
    const rows = plain.map(({ p, uri }) => {
      const schema = this.deref(p.schema ?? at(p.content, `/${Object.keys((p.content as Obj) ?? {})[0]?.replaceAll('/', '~1')}/schema`) ?? (v2 ? p : undefined), uri);
      const sc = isObj(schema.v) ? schema.v : {};
      const key = `${str(p.in)} ${str(p.name)}`;
      const first = str(p.example ?? at(Object.values((p.examples as Obj) ?? {})[0], '/value') ?? sc.example ?? sc.default ?? (p.required ? this.sample(sc, schema.uri) : undefined));
      form.values[key] ??= p.required || p.example !== undefined || sc.default !== undefined ? first : '';
      const set = (e: Event) => { form.values[key] = (e.target as HTMLInputElement).value; };
      const options = list(sc.enum).length ? list(sc.enum).map(str) : sc.type === 'boolean' ? ['true', 'false'] : [];
      const input = options.length ? h('select', { onchange: set, 'aria-label': str(p.name) }, ...(p.required ? [] : ['']).concat(options).map((x) => h('option', { value: x, selected: x === form.values[key] }, x)))
        : h('input', { value: form.values[key], oninput: set, placeholder: sc.type === 'array' ? 'separados por comas' : first, 'aria-label': str(p.name), spellcheck: 'false' });
      return h('tr', {}, h('td', {}, h('b', {}, str(p.name)), p.required ? h('span', { class: 'api-must', title: 'obligatorio' }, '*') : null, h('div', { class: 'muted' }, `${this.typeOf(sc, schema.uri)} · ${str(p.in)}`)), h('td', {}, input, text(p.description)));
    });
    const answer = h('div', { class: 'api-answer' });
    if (form.answer) answer.replaceChildren(form.answer);
    const send = h('button', { class: 'primary', onclick: () => attempt(() => this.send(o, form, send, answer)) }, 'Enviar');
    const responses = entries(o.op.responses).map(([code, raw]) => {
      const { v: r, uri } = this.deref(raw, o.uri);
      if (!isObj(r)) return null;
      const contents: [string, Value][] = v2 ? (r.schema ? [[str(list(o.op.produces ?? (this.made!.value as Obj).produces)[0]) || 'application/json', { schema: r.schema }]] : []) : entries(r.content);
      return h('details', { class: `api-response s${code[0]}` }, h('summary', {}, h('b', {}, code), h('span', {}, str(r.description))), ...entries(r.headers).map(([n, x]) => { const hd = this.deref(x, uri).v; return h('div', { class: 'muted mono' }, `${n}: ${isObj(hd) ? str(hd.description) : ''}`); }), ...contents.map(([type, m]) => this.media(type, m, uri)));
    });
    return h('div', { class: 'api-inside' }, text(o.op.description), rows.length ? h('table', {}, ...rows) : null, this.body(o, form, all), h('div', { class: 'buttons' }, send, h('button', { onclick: () => attempt(async () => copy(this.curl(await this.request(o, form)))) }, 'Copiar como cURL')), answer, h('h3', {}, 'Respuestas'), ...responses);
  }
  private media(type: string, m: Value, uri: string): HTMLElement {
    const shown = isObj(m) ? this.example(m, uri) : undefined;
    const pre = h('pre', { 'data-lang': 'json' }, h('code', {}, typeof shown === 'string' ? shown : JSON.stringify(shown, null, 2) ?? ''));
    void colour(pre).catch(() => {});
    const box = h('div', { class: 'md api-media' }, h('div', { class: 'muted mono' }, type), h('div', { class: 'api-sides' }, isObj(m) && m.schema !== undefined ? this.schema(m.schema, uri) : null, shown === undefined ? null : pre));
    return box;
  }
  private example(m: Obj, uri: string): Value | undefined {
    if (m.example !== undefined) return m.example;
    const first = this.deref(Object.values((m.examples as Obj) ?? {})[0], uri).v;
    if (isObj(first) && (first.value ?? first.dataValue) !== undefined) return first.value ?? first.dataValue;
    return m.schema === undefined ? undefined : this.sample(m.schema, uri);
  }

  /** What is sent: in the version 2 it is one more parameter. */
  private contents(o: Operation, all: { p: Obj; uri: string }[]): { types: [string, Obj][]; uri: string; about: Value | undefined; must: boolean } | null {
    if (this.made!.version === 2) {
      const body = all.find(({ p }) => p.in === 'body');
      const fields = all.filter(({ p }) => p.in === 'formData');
      const kinds = list(o.op.consumes ?? (this.made!.value as Obj).consumes).map(str);
      if (body) return { types: (kinds.length ? kinds : ['application/json']).map((t) => [t, { schema: body.p.schema }]), uri: body.uri, about: body.p.description, must: body.p.required === true };
      if (!fields.length) return null;
      const schema: Obj = { type: 'object', properties: Object.fromEntries(fields.map(({ p }) => [str(p.name), p.type === 'file' ? { ...p, type: 'string', format: 'binary' } : p])), required: fields.filter(({ p }) => p.required).map(({ p }) => str(p.name)) };
      return { types: [[kinds.find((t) => /form/.test(t)) ?? (fields.some(({ p }) => p.type === 'file') ? 'multipart/form-data' : 'application/x-www-form-urlencoded'), { schema }]], uri: o.uri, about: undefined, must: true };
    }
    const { v, uri } = this.deref(o.op.requestBody, o.uri);
    return isObj(v) ? { types: entries(v.content).map(([t, m]) => [t, isObj(m) ? m : {}]), uri, about: v.description, must: v.required === true } : null;
  }
  private fields(m: Obj, uri: string): [string, Obj, boolean][] {
    const s = this.deref(m.schema, uri);
    return entries(at(s.v, '/properties')).map(([k, v]) => { const d = this.deref(v, s.uri).v; return [k, isObj(d) ? d : {}, list(at(s.v, '/required')).includes(k)]; });
  }
  private body(o: Operation, form: Form, all: { p: Obj; uri: string }[]): HTMLElement | null {
    const c = this.contents(o, all);
    if (!c?.types.length) return null;
    if (!c.types.some(([t]) => t === form.type)) form.type = (c.types.find(([t]) => /json/.test(t)) ?? c.types[0])[0];
    const box = h('div', {});
    const draw = () => {
      const type = form.type!;
      const m = c.types.find(([t]) => t === type)![1];
      if (/^(multipart\/|application\/x-www-form)/.test(type)) {
        box.replaceChildren(h('table', {}, ...this.fields(m, c.uri).map(([k, s, must]) => {
          const key = `${type} ${k}`;
          const file = s.format === 'binary' || s.contentMediaType !== undefined || (s.type === 'array' && at(s, '/items/format') === 'binary');
          form.body[key] ??= must && !file ? str(this.sample(s, c.uri)) : '';
          return h('tr', {}, h('td', {}, h('b', {}, k), must ? h('span', { class: 'api-must', title: 'obligatorio' }, '*') : null, h('div', { class: 'muted' }, file ? 'archivo' : this.typeOf(s, c.uri))), h('td', {}, file ? h('input', { type: 'file', 'aria-label': k, onchange: (e: Event) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) form.files[key] = f; else delete form.files[key]; } }) : h('input', { value: form.body[key], 'aria-label': k, oninput: (e: Event) => { form.body[key] = (e.target as HTMLInputElement).value; } }), text(s.description)));
        })));
        return;
      }
      if (form.body[type] === undefined) { const x = this.example(m, c.uri); form.body[type] = typeof x === 'string' ? x : x === undefined ? '' : JSON.stringify(x, null, 2); }
      const area = h('textarea', { class: 'mono', spellcheck: 'false', 'aria-label': 'Cuerpo', rows: String(Math.min(18, Math.max(4, form.body[type].split('\n').length + 1))), oninput: () => { form.body[type] = area.value; } });
      area.value = form.body[type];
      const shape = h('details', {}, h('summary', {}, 'Esquema'));
      shape.addEventListener('toggle', () => { if (shape.open && shape.children.length === 1) shape.append(this.schema(m.schema, c.uri)); });
      box.replaceChildren(area, ...(m.schema === undefined ? [] : [shape]));
    };
    draw();
    return h('div', { class: 'api-body' }, h('h3', {}, 'Cuerpo', c.must ? h('span', { class: 'api-must', title: 'obligatorio' }, '*') : null, h('select', { 'aria-label': 'Tipo de contenido', onchange: (e: Event) => { form.type = (e.target as HTMLSelectElement).value; draw(); } }, ...c.types.map(([t]) => h('option', { value: t, selected: t === form.type }, t)))), text(c.about), box);
  }

  // ---------- Trying it ----------

  private async request(o: Operation, form: Form): Promise<{ method: string; url: string; headers: [string, string][]; body?: Uint8Array; text?: string }> {
    const all = this.parameters(o);
    const query: string[] = [];
    const headers: [string, string][] = [];
    const cookies: string[] = [];
    let path = o.path;
    const enc = encodeURIComponent;
    for (const { p, uri } of all) {
      const name = str(p.name);
      const value = form.values[`${str(p.in)} ${name}`] ?? '';
      if (p.in === 'path') { if (!value) throw new Error(`Falta «${name}», que es obligatorio`); path = path.replaceAll(`{${name}}`, enc(value)); continue; }
      if (!value) { if (p.required && p.in !== 'body' && p.in !== 'formData') throw new Error(`Falta «${name}», que es obligatorio`); continue; }
      if (p.in === 'header') headers.push([name, value]);
      else if (p.in === 'cookie') cookies.push(`${name}=${enc(value)}`);
      else if (p.in === 'query') {
        const s = this.deref(p.schema ?? p, uri).v;
        const multi = this.made!.version === 2 ? p.collectionFormat === 'multi' : p.explode !== false && (p.style ?? 'form') === 'form';
        if (isObj(s) && s.type === 'array' && multi) for (const x of value.split(',')) query.push(`${enc(name)}=${enc(x.trim())}`);
        else if (p.style === 'deepObject') for (const [k, v] of entries(JSON.parse(value) as Value)) query.push(`${enc(name)}[${enc(k)}]=${enc(str(v))}`);
        else query.push(`${enc(name)}=${enc(value)}`);
      }
    }
    const root = this.made!.value as Obj;
    const uri = this.doc!.uri;
    for (const alternative of list(o.op.security ?? root.security)) for (const name of Object.keys(isObj(alternative) ? alternative : {})) {
      const secret = this.state.auth[name];
      const s = this.deref(at(root, `/${this.made!.version === 2 ? 'securityDefinitions' : 'components/securitySchemes'}/${name}`), uri).v;
      if (!secret || !isObj(s)) continue;
      const put = (k: string, v: string) => { if (!headers.some(([x]) => x.toLowerCase() === k.toLowerCase())) headers.push([k, v]); };
      if (s.type === 'apiKey') { if (s.in === 'header') put(str(s.name), secret); else if (s.in === 'cookie') cookies.push(`${str(s.name)}=${enc(secret)}`); else query.push(`${enc(str(s.name))}=${enc(secret)}`); }
      else if (s.type === 'basic' || str(s.scheme).toLowerCase() === 'basic') put('Authorization', `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(secret)))}`);
      else put('Authorization', `Bearer ${secret}`);
    }
    if (cookies.length) headers.push(['Cookie', cookies.join('; ')]);
    if (!headers.some(([k]) => k.toLowerCase() === 'accept')) headers.push(['Accept', 'application/json, */*']);
    const url = `${this.state.server.replace(/\/$/, '')}${path}${query.length ? `${path.includes('?') ? '&' : '?'}${query.join('&')}` : ''}`;
    const method = o.method.toUpperCase();
    const c = this.contents(o, all);
    const type = form.type;
    if (!c?.types.length || !type) return { method, url, headers };
    if (/^(multipart\/|application\/x-www-form)/.test(type)) {
      const multi = type.startsWith('multipart/');
      const data = multi ? new FormData() : new URLSearchParams();
      for (const [k] of this.fields(c.types.find(([t]) => t === type)![1], c.uri)) { const key = `${type} ${k}`; if (form.files[key]) (data as FormData).append(k, form.files[key]); else if (form.body[key]) data.append(k, form.body[key]); }
      const made = new Response(data);
      headers.push(['Content-Type', made.headers.get('content-type')!]);
      const body = new Uint8Array(await made.arrayBuffer());
      return { method, url, headers, body, text: multi ? undefined : new TextDecoder().decode(body) };
    }
    const body = form.body[type] ?? '';
    if (!body && !c.must) return { method, url, headers };
    return { method, url, headers: [...headers, ['Content-Type', type]], body: new TextEncoder().encode(body), text: body };
  }
  private curl(r: { method: string; url: string; headers: [string, string][]; body?: Uint8Array; text?: string }): string {
    const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    return [`curl -X ${r.method} ${q(r.url)}`, ...r.headers.map(([k, v]) => `-H ${q(`${k}: ${v}`)}`), ...(r.body ? [`--data-binary ${q(r.text ?? '@archivo')}`] : [])].join(' \\\n  ');
  }
  private async send(o: Operation, form: Form, button: HTMLElement, out: HTMLElement) {
    if (form.busy) return form.busy.abort();
    const r = await this.request(o, form);
    const busy = (form.busy = new AbortController());
    button.textContent = 'Detener';
    try {
      let b64: string | undefined;
      if (r.body) { let s = ''; for (let i = 0; i < r.body.length; i += 8192) s += String.fromCharCode(...r.body.subarray(i, i + 8192)); b64 = btoa(s); }
      const a = await api.http<Answer>({ method: r.method, url: r.url, headers: r.headers, body: b64 }, busy.signal);
      form.answer = this.answer(a);
    } catch (e) { form.answer = h('p', { class: 'error' }, busy.signal.aborted ? 'Detenido' : `${r.method} ${r.url}: ${(e as Error).message}`); } finally { form.busy = undefined; button.textContent = 'Enviar'; }
    out.replaceChildren(form.answer);
  }
  private answer(a: Answer): HTMLElement {
    const type = a.headers.find(([k]) => k === 'content-type')?.[1] ?? '';
    const data = bytes(a.body);
    let shown: HTMLElement | null = null;
    let raw = '';
    if (/^image\//.test(type)) { const img = h('img', { alt: '' }); img.src = `data:${type.split(';')[0]};base64,${a.body}`; shown = img; } else if (data.length) {
      raw = new TextDecoder(/charset=([\w-]+)/i.exec(type)?.[1] ?? 'utf-8').decode(data);
      if (/json/.test(type)) try { raw = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* as it came */ }
      const pre = h('pre', { 'data-lang': /json/.test(type) ? 'json' : /html/.test(type) ? 'html' : /xml/.test(type) ? 'xml' : '' }, h('code', {}, raw.slice(0, 300_000)));
      if (raw.length < 100_000) void colour(pre).catch(() => {});
      shown = pre;
    }
    return h('div', { class: 'md' }, h('div', { class: 'api-status' }, h('b', { class: `s${String(a.status)[0]}` }, `${a.status} ${a.reason}`), h('span', { class: 'muted' }, `${a.time} ms · ${data.length < 1024 ? `${data.length} B` : `${(data.length / 1024).toFixed(1)} KB`}${a.cut ? ' (cortada)' : ''}`), raw ? iconButton('copy', 'Copiar', () => copy(raw)) : null),
      h('details', {}, h('summary', {}, 'Cabeceras'), ...a.headers.map(([k, v]) => h('div', { class: 'mono' }, h('span', { class: 'muted' }, `${k}: `), v))), shown);
  }

  // ---------- Schemas ----------

  private typeOf(raw: Value | undefined, uri: string): string {
    const { v: s, uri: u, name } = this.deref(raw, uri);
    if (!isObj(s)) return name || (s === true ? 'any' : '');
    const one = (x: Value | undefined) => this.typeOf(x, u);
    if (name) return name;
    for (const k of ['oneOf', 'anyOf'] as const) if (Array.isArray(s[k])) return list(s[k]).map(one).join(' | ');
    if (Array.isArray(s.allOf)) return list(s.allOf).map(one).filter(Boolean).join(' & ');
    const type = Array.isArray(s.type) ? s.type.join(' | ') : str(s.type) || (s.properties ? 'object' : s.enum ? 'enum' : 'any');
    return `${type === 'array' ? `${one(s.items) || 'any'}[]` : type}${s.format ? ` (${str(s.format)})` : ''}${s.nullable ? ' | null' : ''}`;
  }
  private schema(raw: Value | undefined, uri: string, depth = 0): HTMLElement {
    const { v: s, uri: u } = this.deref(raw, uri);
    const box = h('div', { class: 'api-schema' });
    if (!isObj(s) || depth > 30) return box;
    if (!depth && s.description) box.append(text(s.description)!);
    const limits = (x: Obj) => [list(x.enum).length ? list(x.enum).map(str).join(', ') : '', ...(['default', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems'] as const).filter((k) => x[k] !== undefined).map((k) => `${k}: ${str(x[k])}`), x.readOnly ? 'readOnly' : '', x.writeOnly ? 'writeOnly' : ''].filter(Boolean).join(' · ');
    const row = (name: string, v: Value, must: boolean) => {
      const d = this.deref(v, u);
      const x = isObj(d.v) ? d.v : {};
      const deep = [x, this.deref(x.items, d.uri).v].some((y) => isObj(y) && (y.properties || y.allOf || y.oneOf || y.anyOf));
      const head = [h('b', {}, name), must ? h('span', { class: 'api-must', title: 'obligatorio' }, '*') : null, h('span', { class: 'muted' }, this.typeOf(v, u)), limits(x) ? h('span', { class: 'muted mono' }, limits(x)) : null, x.description ? h('span', {}, str(x.description)) : null];
      if (!deep) return h('div', { class: 'api-field' }, ...head);
      const more = h('details', {}, h('summary', {}, ...head));
      more.addEventListener('toggle', () => { if (more.open && more.children.length === 1) more.append(this.schema(x.type === 'array' && x.items !== undefined ? x.items : v, x.type === 'array' ? d.uri : u, depth + 1)); });
      return more;
    };
    for (const [k, v] of entries(s.properties)) box.append(row(k, v, list(s.required).includes(k)));
    if (isObj(s.additionalProperties)) box.append(row('*', s.additionalProperties, false));
    if (s.type === 'array' && s.items !== undefined) box.append(row('[]', s.items, false));
    for (const [k, name] of [['allOf', 'Todos estos'], ['oneOf', 'Uno de estos'], ['anyOf', 'Alguno de estos']] as const) if (Array.isArray(s[k])) box.append(h('div', { class: 'muted' }, name), ...list(s[k]).map((x, i) => row(this.deref(x, u).name || String(i + 1), x, false)));
    if (!box.childElementCount) box.append(h('div', { class: 'api-field' }, h('span', { class: 'muted' }, this.typeOf(s, u)), h('span', { class: 'muted mono' }, limits(s))));
    return box;
  }
  /** Something that could be there, to begin with. */
  private sample(raw: Value | undefined, uri: string, seen: Value[] = []): Value {
    const { v: s, uri: u } = this.deref(raw, uri);
    if (!isObj(s) || seen.includes(s) || seen.length > 12) return null;
    const next = [...seen, s];
    if (s.example !== undefined) return s.example;
    if (list(s.examples).length) return list(s.examples)[0];
    for (const k of ['default', 'const'] as const) if (s[k] !== undefined) return s[k];
    if (list(s.enum).length) return list(s.enum)[0];
    const mine = entries(s.properties).filter(([, v]) => at(this.deref(v, u).v, '/readOnly') !== true).map(([k, v]) => [k, this.sample(v, u, next)] as const);
    if (Array.isArray(s.allOf)) return Object.assign({}, ...list(s.allOf).map((x) => this.sample(x, u, next)).filter(isObj), Object.fromEntries(mine)) as Obj;
    for (const k of ['oneOf', 'anyOf'] as const) if (list(s[k]).length) return this.sample(list(s[k])[0], u, next);
    const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
    if (type === 'object' || s.properties) return Object.fromEntries(mine);
    if (type === 'array') { const x = this.sample(s.items, u, next); return x === null ? [] : [x]; }
    if (type === 'integer' || type === 'number') return typeof s.minimum === 'number' ? s.minimum : 0;
    if (type === 'boolean') return true;
    if (type !== 'string') return null;
    const now = '2027-01-01T12:00:00Z';
    return ({ date: now.slice(0, 10), 'date-time': now, time: '12:00:00Z', email: 'persona@example.com', uuid: '3fa85f64-5717-4562-b3fc-2c963f66afa6', uri: 'https://example.com', ipv4: '192.0.2.1', ipv6: '2001:db8::1', hostname: 'example.com' } as Record<string, string>)[str(s.format)] ?? 'string';
  }
}
