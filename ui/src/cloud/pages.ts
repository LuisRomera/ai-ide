import { api, project } from '../api';
import { keyIs, keyText } from '../commands';
import { attempt, copy, dialog, h, iconButton, menuUnder, MenuItem, toast } from '../dom';
import { ago } from '../live/common';
import { LogView } from '../live/logs';
import { hooks as live } from '../live/remedy';
import { LiveTable } from '../live/table';
import { area, button, facts, field, input, section, select, text } from '../services/common';
import { openPage, Page } from '../tabs';
import { about, Act, At, CLOUDS, feed, Given, guided, idOf, inTerminal, More, Param, placeOf, plan, portal, Row, run, Service, showSecret, troubleView, Vars, visit } from './engine';
import { locale, $s } from '../i18n';

const childrenOf = (at: At, s: Service) => at.services.filter((x) => x.up === s.id);
const varsOf = (r: Row, up?: Vars): Vars => ({ ...r.more.vars, ...(up ? { up } : {}) });
/** What is proposed, when all it names is known here. Empty, the engine puts its own. */
function proposed(at: At, p: Param, vars: Vars): string {
  const known: Record<string, unknown> = { ...vars, project: project.root, account: at.account.id, base: String(vars.name ?? '').split(/[/:]/).pop(), month: `${new Date().toISOString().slice(0, 8)}01` };
  let whole = true;
  const out = (p.value ?? '').replace(/\{([a-z]+)\}/g, (_, k: string) => { if (typeof known[k] !== 'string') whole = false; return String(known[k] ?? ''); });
  return whole ? out : '';
}

/** Fields for what a command needs. */
class Fields {
  private readonly all: { p: Param; el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }[];
  readonly els: HTMLElement[];
  constructor(at: At, params: Param[], vars: Vars, changed: () => unknown) {
    this.all = params.map((p) => {
      const value = proposed(at, p, vars);
      const hint = p.hint || (p.many ? 'Uno en cada línea' : p.free ? 'Opcional' : '');
      const el = p.options.length ? select(p.options.map((o) => [o, o]), value, { onchange: changed })
        : p.many || /JSON/.test(p.label) || p.secret ? area(value, p.secret && !p.many && !/JSON/.test(p.label) ? 1 : 3, { placeholder: hint, class: p.secret ? 'mono live-masked' : 'mono', oninput: changed })
          : input({ value, placeholder: hint, oninput: changed });
      return { p, el };
    });
    this.els = this.all.map(({ p, el }) => field($s(p.label), el));
  }
  read(): Record<string, string | string[]> {
    return Object.fromEntries(this.all.flatMap(({ p, el }): [string, string | string[]][] => (p.many ? [[p.label, el.value.split('\n').map((l) => l.trim()).filter(Boolean)]] : el.value === '' && p.value && !p.free ? [] : [[p.label, el.value]])));
  }
  missing() { const p = this.all.find(({ p, el }) => !el.value.trim() && !p.free && !p.value)?.p; return p && $s(p.label); }
}

/** Asks what the command needs, shows it as it would be written, and runs it. */
async function act(at: At, s: Service, a: Act, rows: Row[], up?: Vars) {
  const vars = rows.map((r) => varsOf(r, up));
  const first = vars[0] ?? (up ? { up } : {});
  const many = rows.length > 1;
  const about_ = many ? `${rows.length} (${rows.slice(0, 6).map((r) => r.name).join(', ')}${rows.length > 6 ? '…' : ''})` : rows[0]?.name ?? '';
  const shown = h('pre', { class: 'live-plan', title: 'La orden que se ejecutará' });
  let wait = 0;
  const preview = () => {
    clearTimeout(wait);
    wait = window.setTimeout(() => void plan(at, s, a, { vars: first, params: fields.read() }).then((t) => { shown.textContent = t + (many ? `\n…y lo mismo con los otros ${rows.length - 1}` : ''); }, () => { shown.textContent = ''; }), 200);
  };
  const fields = new Fields(at, a.params, first, preview);
  preview();
  const danger = a.does === 'del';
  // A slip here deletes something for real.
  const word = many ? String(rows.length) : rows[0]?.name ?? '';
  const sure = input({ placeholder: word });
  let answer: unknown;
  let failed = '';
  const ok = await dialog({ title: `${a.label}${about_ ? `: ${about_}` : ''}`, ok: danger ? 'Borrar' : a.does === 'term' ? 'Continuar' : a.label.length < 18 ? a.label : 'Hacerlo', danger: danger || a.danger, wide: true, body: [h('div', { class: 'db-form' },
    ...fields.els, danger ? field(`Escribe ${word} para confirmar`, sure) : null, h('p', { class: 'muted' }, `En ${placeOf(at)}.${['new', 'do'].includes(a.does) ? ' Puede cambiar lo que pagas.' : ''}`), shown)],
  submit: async () => {
    const miss = fields.missing();
    if (miss) throw new Error(`Falta: ${miss}`);
    if (danger && sure.value.trim() !== word) throw new Error('El nombre no coincide');
    const params = fields.read();
    if (a.does === 'term') { attempt(() => guided(() => inTerminal(at.cloud, at.account.id, rows[0]?.name ?? s.name, 'act', { service: s.id, act: s.acts.indexOf(a), vars: first, params }), at)); return; }
    await guided(async () => {
      if (!many) { answer = await run(at, s, a, { vars: first, params }); return; }
      const done = await Promise.allSettled(vars.map((v) => run(at, s, a, { vars: v, params })));
      const bad = done.flatMap((d, i) => (d.status === 'rejected' ? [`${rows[i].name}: ${(d.reason as Error).message}`] : []));
      if (bad.length === rows.length) throw done.find((d) => d.status === 'rejected')!.reason;
      failed = bad.join('\n');
    }, at);
  } });
  clearTimeout(wait);
  if (!ok || a.does === 'term') return;
  if (failed) return toast(failed, 'error');
  if (a.does === 'tell') return void showSecret(a.label, typeof answer === 'string' ? answer : JSON.stringify(answer, null, 2));
  toast(`Hecho: ${a.label}${about_ ? `, ${about_}` : ''}. Puede tardar un poco en verse.`);
}

export function actions(at: At, s: Service, rows: Row[], up?: Vars, full = true): (MenuItem | null)[] {
  const one = rows.length === 1 ? rows[0] : null;
  const vars = one ? varsOf(one, up) : {};
  const out: (MenuItem | null)[] = [];
  const line = () => { if (out.length && out.at(-1)) out.push(null); };
  if (one && full) tabsOf(at, s).forEach((t, i) => out.push({ label: t.name, key: i ? undefined : 'Intro', run: () => objectPage(at, s, one, up, t.id) }));
  line();
  if (one) {
    for (const [k, v] of Object.entries(one.more.secret ?? {})) out.push({ label: `Ver ${$s(k).toLowerCase()}…`, run: () => showSecret(`${one.name}: ${$s(k).toLowerCase()}`, v) });
    for (const a of s.acts.filter((x) => x.does === 'hidden')) out.push({ label: `${a.label}…`, run: async () => { const v = await guided(() => run(at, s, a, { vars }), at); showSecret(`${one.name}: ${a.label.toLowerCase()}`, typeof v === 'string' ? v : JSON.stringify(v, null, 2)); } });
    const url = s.web.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));
    if (s.web && !/^\w+:\/\/$|^$/.test(url)) out.push({ label: 'Abrir en el navegador del IDE', run: () => live.openLink(url) });
    if (s.k8s) out.push({ label: 'Abrir en el panel de Kubernetes', run: () => live.cluster({ provider: s.k8s, name: String(vars.name), group: String(vars.group ?? ''), account: at.cloud === 'aws' ? '' : at.account.id, profile: at.cloud === 'aws' ? at.account.id : '', region: String(vars.region ?? at.account.region) }) });
  }
  line();
  const off = at.account.read_only;
  for (const a of s.acts) {
    // With several, only what is the same for all.
    if (['do', 'del'].includes(a.does) ? !one && a.params.length : !one || !['tell', 'term'].includes(a.does)) continue;
    if (a.does === 'del') line();
    out.push({ label: `${a.label}${one ? '' : ` ${rows.length}`}…`, danger: a.does === 'del', key: a.does === 'del' && a === s.acts.find((x) => x.does === 'del') ? 'Supr' : undefined, disabled: off, run: () => act(at, s, a, rows, up) });
  }
  line();
  out.push({ label: one ? 'Copiar el nombre' : 'Copiar los nombres', key: keyText('list-copy'), run: () => copy(rows.map((r) => r.name).join('\n')) });
  if (one) {
    const id = one.more.vars.id;
    if (id && id !== one.name) out.push({ label: 'Copiar el identificador', run: () => copy(id) });
    const url = portal(at, id || '-');
    if (url && (at.cloud !== 'azure' || id.startsWith('/subscriptions/'))) out.push(visit(`Abrir en la web de ${CLOUDS[at.cloud].name}`, url));
  }
  while (out.length && !out.at(-1)) out.pop();
  return out;
}

// ---------- A list ----------

class ListView {
  private readonly filter = input({ placeholder: 'Filtrar', 'aria-label': 'Filtrar', oninput: () => this.table.setFilter(this.filter.value) });
  private readonly does = h('span', { class: 'k8s-does' });
  readonly table: LiveTable<More>;
  readonly el: HTMLElement;
  private readonly fields: Fields;
  private sign = '';

  constructor(at: At, private readonly s: Service, private readonly up?: Vars) {
    const news = s.acts.filter((a) => a.does === 'new');
    this.table = new LiveTable<More>(feed(at), { open: (r) => objectPage(at, s, r, up), menu: (rows) => actions(at, s, rows, up), changed: () => this.changed() });
    // Written ones are asked for when they are finished, not letter by letter.
    this.fields = new Fields(at, s.params, up ? { up } : {}, () => {});
    this.fields.els.forEach((x) => x.addEventListener('change', () => this.read()));
    this.el = h('div', { class: 'page k8s-page', onkeydown: (e: KeyboardEvent) => {
      const del = s.acts.find((a) => a.does === 'del');
      const rows = this.table.picked();
      if (keyIs(e, 'list-delete') && !(e.target as HTMLElement).closest('input, textarea') && del && rows.length && !at.account.read_only) attempt(() => act(at, s, del, rows, up));
    } }, h('div', { class: 'page-tools' }, up ? null : h('strong', {}, s.name), ...this.fields.els, this.filter, this.does,
      at.account.read_only || !news.length ? null : news.length === 1 ? button(`${news[0].label}…`, () => act(at, s, news[0], [], up)) : h('button', { 'aria-haspopup': 'menu', onclick: (e: MouseEvent) => menuUnder(e.currentTarget as HTMLElement, news.map((a) => ({ label: `${a.label}…`, run: () => act(at, s, a, [], up) }))) }, 'Crear ▾'),
      iconButton('refresh', 'Volver a leer', () => this.read())),
    h('div', { class: 'page-body' }, this.table.el), h('div', { class: 'result-foot' }, this.table.status, h('span', { class: 'muted' }, `${placeOf(at)}${at.account.region ? ` · ${at.account.region}` : ''}${at.account.read_only ? ' · Solo lectura' : ''}`)));
    this.read();
  }
  private read() { this.table.watch({ kind: this.s.id, filter: JSON.stringify({ vars: this.up ? { up: this.up } : {}, params: this.fields.read(), project: project.root }) }); }
  private changed() {
    const rows = this.table.picked();
    const sign = rows.map((r) => r.key + r.state).join();
    if (sign === this.sign) return;
    this.sign = sign;
    this.does.replaceChildren(...(rows.length ? [h('button', { 'aria-haspopup': 'menu', onclick: (e: MouseEvent) => menuUnder(e.currentTarget as HTMLElement, this.table.items()) }, rows.length > 1 ? `Acciones (${rows.length}) ▾` : 'Acciones ▾')] : []));
  }
  close() { this.table.stop(); }
}
export async function listPage(at: At, s: Service) {
  const id = `${idOf(at.cloud, at.account.id)}/list/${s.id}`;
  if (at.cloud === 'aws' && s.id === 'cost' && !(await dialog({ title: 'Consultar el gasto', ok: 'Consultar', body: [h('p', {}, 'AWS cobra 0,01 dólares por cada consulta del gasto. El IDE solo la hace ahora y cuando pulses «Volver a leer».')] }))) return;
  openPage(id, `${s.name} · ${at.account.name}`, 'table', () => new ListView(at, s));
}

// ---------- A thing ----------

const SECRET = /pass|secret|token|credential|clave|connectionstring|sharedaccess|primarykey|secondarykey|^key[12]?$|accesskey(?!id)/i;
const LONG = /^[A-Za-z0-9+/=_-]{40,}$|:\/\/[^/\s:]+:[^@\s]+@|AccountKey=|SharedAccessKey=|Password=/i;
const hidden = (value: string) => { const el = h('span', {}, h('button', { class: 'live-hidden', title: 'Mostrar', onclick: () => el.replaceChildren(value) }, '•••••• Mostrar')); return el; };
const title = (k: string) => { const t = k.replace(/_/g, ' ').replace(/([a-z\d])([A-Z])/g, '$1 $2'); return t[0].toUpperCase() + t.slice(1); };
function cell(k: string, v: unknown, all: boolean): HTMLElement | string {
  const t = v === true ? 'Sí' : v === false ? 'No' : typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v) && Date.parse(v) ? `${new Date(v).toLocaleString(locale)}${Date.parse(v) < Date.now() ? ` (hace ${ago(v)})` : ''}` : String(v);
  return typeof v === 'string' && (SECRET.test(k) && v.length > 3 || LONG.test(v) && (all || !/^[a-f0-9]+$/i.test(v)) || all && v.length > 24) ? hidden(v) : t;
}
/** Anything that a cloud answers, to be read by a person. `all` when it is about secrets. */
function sheet(v: unknown, all = false, depth = 0): HTMLElement[] {
  const none = (x: unknown) => x === null || x === '' || x === undefined || typeof x === 'object' && !Object.keys(x as object).length;
  const flat = (x: unknown) => typeof x !== 'object' || Array.isArray(x) && x.every((y) => typeof y !== 'object');
  if (none(v)) return depth ? [] : [h('p', { class: 'hint' }, 'No hay nada.')];
  if (typeof v !== 'object') return typeof v === 'string' && !(all && v.length > 24) ? [h('pre', { class: 'text-view', tabindex: '0' }, v)] : [h('p', {}, cell('', v, all))];
  if (Array.isArray(v)) {
    if (v.every(flat)) return [h('p', {}, v.join(', '))];
    const keys = [...new Set(v.slice(0, 200).flatMap((x) => Object.keys(x ?? {}).filter((k) => !none((x as Record<string, unknown>)[k]) && flat((x as Record<string, unknown>)[k]))))].slice(0, 9);
    const some = v.slice(0, 500);
    return [h('div', { class: 'live-scroll' }, h('table', { class: 'k8s-disk' }, h('tr', {}, ...keys.map((k) => h('th', {}, title(k)))), ...some.map((x) => h('tr', {}, ...keys.map((k) => h('td', {}, none(x?.[k]) ? '' : cell(k, Array.isArray(x[k]) ? x[k].join(', ') : x[k], all))))))), ...(v.length > some.length ? [h('p', { class: 'muted' }, `Y ${v.length - some.length} más, en «JSON».`)] : [])];
  }
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => !none(o[k]));
  // An answer that only wraps a list.
  if (keys.length === 1 && !flat(o[keys[0]]) && !depth) return sheet(o[keys[0]], all, depth);
  const plain = keys.filter((k) => flat(o[k]));
  const out: HTMLElement[] = plain.length ? [h('dl', { class: 'facts' }, ...plain.flatMap((k) => [h('dt', {}, title(k)), h('dd', {}, cell(k, Array.isArray(o[k]) ? (o[k] as unknown[]).join(', ') : o[k], all))]))] : [];
  for (const k of keys.filter((x) => !flat(o[x]))) out.push(depth < 4 ? section(title(k), ...sheet(o[k], all, depth + 1)) : section(title(k), text(JSON.stringify(o[k]))));
  return out;
}

interface Tab { id: string; name: string; act?: Act; child?: Service }
function tabsOf(at: At, s: Service): Tab[] {
  const kids = childrenOf(at, s).map((c) => ({ id: `kid-${c.id}`, name: c.name, child: c }));
  const acts = s.acts.filter((a) => ['show', 'tab', 'follow'].includes(a.does)).map((a) => ({ id: `act-${s.acts.indexOf(a)}`, name: a.label, act: a }));
  return [...kids, ...acts.filter((t) => t.act.does === 'show'), ...(acts.some((t) => t.act.does === 'show') ? [] : [{ id: 'facts', name: 'Resumen' }]), ...acts.filter((t) => t.act.does !== 'show')];
}
interface View { el: HTMLElement; show?: () => unknown; close?: () => void }

class ObjectPage implements Page {
  private readonly nav = h('nav', {});
  private readonly views = new Map<string, View>();
  private readonly buttons = new Map<string, HTMLButtonElement>();
  readonly el = h('div', { class: 'page-tabs k8s-page' }, this.nav);
  private readonly tabs: Tab[];
  private readonly vars: Vars;

  constructor(private readonly at: At, private readonly s: Service, private readonly r: Row, up?: Vars) {
    this.vars = varsOf(r, up);
    this.tabs = tabsOf(at, s);
    for (const t of this.tabs) this.buttons.set(t.id, h('button', { 'aria-pressed': 'false', onclick: () => this.show(t.id) }, t.name));
    this.nav.append(...this.buttons.values(), h('span', { class: 'spacer' }), h('span', { class: 'muted k8s-where' }, placeOf(at)), h('button', { 'aria-haspopup': 'menu', onclick: (e: MouseEvent) => menuUnder(e.currentTarget as HTMLElement, actions(at, s, [r], up, false)) }, 'Acciones ▾'));
  }
  show(id = this.tabs[0].id) {
    let v = this.views.get(id);
    if (!v) { v = this.make(this.tabs.find((t) => t.id === id)!); this.views.set(id, v); this.el.append(v.el); }
    for (const [t, x] of this.views) x.el.hidden = t !== id;
    for (const [t, b] of this.buttons) b.setAttribute('aria-pressed', String(t === id));
    void v.show?.();
  }
  private make(t: Tab): View {
    const { at, s, r, vars } = this;
    if (t.child) { const v = new ListView(at, t.child, vars); return { el: v.el, close: () => v.close() }; }
    if (t.act?.does === 'follow') {
      const act = String(s.acts.indexOf(t.act));
      const v = new LogView({ open: () => api.socket('/ws/cloud/logs', { cloud: at.cloud, account: at.account.id, service: s.id, act, given: JSON.stringify({ vars } satisfies Given) }), whole: true }, r.name);
      return { el: v.el, show: () => attempt(() => v.show()), close: () => v.close() };
    }
    const body = h('div', { class: 'k8s-text' });
    const fields = new Fields(at, t.act?.params ?? [], vars, () => {});
    let raw = false;
    let last: unknown;
    const json = h('button', { 'aria-pressed': 'false', onclick: () => { raw = !raw; json.setAttribute('aria-pressed', String(raw)); draw(); } }, 'JSON');
    const draw = () => body.replaceChildren(...(raw && typeof last === 'object' ? [text(JSON.stringify(last))] : sheet(last, !!t.act?.secret)));
    const read = async () => {
      if (!t.act) return body.replaceChildren(facts(['Nombre', r.name], ...Object.entries(r.more.vars).filter(([k, v]) => k !== 'name' && v !== r.name).map(([k, v]) => [k === 'id' ? 'Identificador' : title(k), v] as [string, string]), ['Creado', r.created ? `${new Date(r.created).toLocaleString(locale)} (hace ${ago(r.created)})` : '']));
      if (!body.children.length) body.replaceChildren(h('p', { class: 'hint' }, 'Leyendo…'));
      try { last = await run(at, s, t.act, { vars, params: fields.read() }); draw(); } catch (e) { body.replaceChildren(troubleView(e as Error, read, at.cloud, at)); }
    };
    fields.els.forEach((x) => x.addEventListener('change', () => void read()));
    return { el: h('div', { class: 'page' }, h('div', { class: 'page-tools' }, ...fields.els, iconButton('refresh', 'Volver a leer', () => attempt(read)), t.act ? json : null, t.act ? iconButton('copy', 'Copiar todo', () => attempt(() => copy(typeof last === 'string' ? last : JSON.stringify(last, null, 2)))) : null), body), show: () => { if (last === undefined) void read(); } };
  }
  close() { for (const v of this.views.values()) v.close?.(); }
}
export function objectPage(at: At, s: Service, r: Row, up?: Vars, tab?: string) {
  const chain = (v?: Vars): string => (v ? `${chain(v.up as Vars | undefined)}/${String(v.id)}` : '');
  openPage(`${idOf(at.cloud, at.account.id)}/${s.id}${chain(up)}/${r.key}`, r.name, 'cloud', () => new ObjectPage(at, s, r, up)).show(tab);
}

// ---------- Anything else ----------

const KEPT = 'ai-ide.cloud.orders';
class FreePage implements Page {
  readonly el: HTMLElement;
  constructor(at: At) {
    const { program, name } = CLOUDS[at.cloud];
    const past = (): string[] => { try { return JSON.parse(localStorage.getItem(`${KEPT}.${at.cloud}`) ?? '[]'); } catch { return []; } };
    const list = h('datalist', { id: `cloud-orders-${at.cloud}` });
    const fill = () => list.replaceChildren(...past().map((o) => h('option', { value: o })));
    const order = input({ class: 'mono', placeholder: ({ azure: 'network vnet list', aws: 'ec2 describe-vpcs', google: 'compute networks list' } as const)[at.cloud], 'aria-label': 'Orden', list: `cloud-orders-${at.cloud}`, onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') go.click(); } });
    const body = h('div', { class: 'k8s-text' }, h('p', { class: 'hint' }, `Aquí se puede usar todo lo que sabe hacer ${program}, también lo que no está en el panel. La cuenta y el formato se añaden solos. Lo que escribas se ejecuta de verdad.`));
    const go = button('Ejecutar', async () => {
      const t = order.value.trim();
      if (!t) return;
      go.disabled = true;
      body.replaceChildren(h('p', { class: 'hint' }, 'Ejecutando…'));
      try {
        const v = await about<unknown>(at, 'free', { text: t });
        localStorage.setItem(`${KEPT}.${at.cloud}`, JSON.stringify([t, ...past().filter((x) => x !== t)].slice(0, 30)));
        fill();
        body.replaceChildren(v === null || v === '' ? h('p', { class: 'hint' }, 'Hecho, sin respuesta.') : typeof v === 'string' ? h('pre', { class: 'text-view', tabindex: '0' }, v) : text(JSON.stringify(v)));
      } catch (e) { body.replaceChildren(troubleView(e as Error, () => go.click(), at.cloud, at)); } finally { go.disabled = false; }
    }, { class: 'primary' });
    fill();
    this.el = h('div', { class: 'page k8s-page' }, h('div', { class: 'page-tools' }, h('strong', { class: 'mono' }, program), order, list, go, iconButton('copy', 'Copiar la respuesta', () => attempt(() => copy(body.textContent ?? '')))), body, h('div', { class: 'result-foot' }, h('span', { class: 'muted' }, `${name} · ${at.account.name}`)));
  }
}
export const freePage = (at: At) => openPage(`${idOf(at.cloud, at.account.id)}/free`, `${CLOUDS[at.cloud].program} · ${at.account.name}`, 'terminal', () => new FreePage(at));
