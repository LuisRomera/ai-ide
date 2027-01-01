// A conversation with an agent: what is said, what it asks, what it changes and how much it uses.
import * as monaco from 'monaco-editor';
import { api, basename, project } from '../api';
import { attempt, confirm, copy, debounce, dialog, h, icon, iconButton, menu, toast } from '../dom';
import { saveAll } from '../docs';
import { $s, locale } from '../i18n';
import { fuzzy } from '../palette';
import { activeDoc, activeEditor, compareTexts, compareWithFile } from '../tabs';
import { agents, type Ask, type Agent, type Choice, type Item, Talk } from './api';
import { click, counts, Entry } from './items';

// ---------- What is remembered ----------

const KEY = 'ai-ide.agents';
export const memory: { agent?: string; choices: Record<string, Record<string, string>>; warned?: boolean } = { choices: {}, ...(() => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; } })() };
export const remember = () => localStorage.setItem(KEY, JSON.stringify(memory));
/** What has been written and not sent, by conversation. */
const drafts = new Map<string, string>();

const MODES: Record<string, [string, string]> = {
  default: ['Preguntar', 'Pregunta antes de cada cambio y de cada comando'],
  acceptEdits: ['Aceptar los cambios', 'Cambia los archivos del proyecto sin preguntar; para los comandos pregunta'],
  plan: ['Planificar', 'Lee y propone un plan, sin cambiar nada hasta que lo apruebes'],
  auto: ['Automático con revisión', 'Trabaja solo; otro modelo revisa cada paso y para lo que parezca peligroso'],
  bypassPermissions: ['Automático sin preguntas', 'Hace cambios y ejecuta comandos sin preguntar nada'],
};
MODES['accept-edits'] = MODES.acceptEdits;
const EFFORTS: Record<string, string> = { minimal: 'Mínimo', low: 'Bajo', medium: 'Medio', high: 'Alto', xhigh: 'Muy alto', max: 'Máximo' };
const PARTS: Record<string, string> = {
  'System prompt': 'Instrucciones del agente', 'System tools': 'Herramientas', 'MCP tools': 'Herramientas MCP', 'Memory files': 'Archivos de instrucciones', Skills: 'Habilidades', 'MCP server instructions': 'Instrucciones de los servidores MCP', Messages: 'Conversación', 'Custom agents': 'Agentes propios',
  'Free space': 'Libre', 'Autocompact buffer': 'Reservado para resumir',
};
const free = (name: string) => /^(Free space|Autocompact buffer)$/.test(name);
const valueName = (c: Choice, v = c.value) => {
  if (v === 'true') return 'Sí';
  if (v === 'false') return 'No';
  const a = c.values.find((x) => x.value === v);
  return c.kind === 'mode' && MODES[v] ? MODES[v][0] : c.kind === 'effort' && EFFORTS[v] ? EFFORTS[v] : a?.name || v || 'Por defecto';
};
const short = (n: number) => (n >= 1e6 ? `${(n / 1e6).toLocaleString(locale, { maximumFractionDigits: 1 })} M` : n >= 1000 ? `${Math.round(n / 1000).toLocaleString(locale)} k` : String(n));
const percent = (n: number) => `${Math.round(n).toLocaleString(locale)} %`;

/** Where the cursor is, as agents understand it: `@src/main.rs#L10-20`. */
function selection(): { ref: string; label: string; some: boolean } | null {
  const d = activeDoc();
  if (!d || !d.uri.startsWith('file:')) return null;
  const s = activeEditor().getModel() === d.model ? activeEditor().getSelection() : null;
  const some = !!s && !s.isEmpty();
  const last = some ? (s.endColumn === 1 && s.endLineNumber > s.startLineNumber ? s.endLineNumber - 1 : s.endLineNumber) : 0;
  const lines = !some ? '' : last === s!.startLineNumber ? `#L${last}` : `#L${s!.startLineNumber}-${last}`;
  return { ref: `@${d.external ? monaco.Uri.parse(d.uri).fsPath : d.path}${lines}`, label: `${d.name}${lines.replace('#L', ':')}`, some };
}

interface Picture { mime: string; data: string; url: string }
/** What the model takes: at most 2000 points a side. */
async function picture(file: Blob): Promise<Picture> {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  try { await img.decode(); } catch { throw new Error('No se puede leer esa imagen'); } finally { URL.revokeObjectURL(url); }
  const scale = Math.min(1, 2000 / Math.max(img.width, img.height));
  let whole: string;
  if (scale === 1 && /^image\/(png|jpeg|gif|webp)$/.test(file.type) && file.size < 3_500_000) {
    whole = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result as string); r.onerror = no; r.readAsDataURL(file); });
  } else {
    const canvas = h('canvas', { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    whole = canvas.toDataURL('image/jpeg', 0.88);
  }
  const [head, data] = whole.split(',');
  return { mime: /:(.*?);/.exec(head)![1], data, url: whole };
}

export class Chat {
  readonly talk: Talk;
  private entries = new Map<string, Entry>();
  private log = h('div', { class: 'agent-log' });
  private scroll = h('div', { class: 'agent-scroll', tabindex: '0', 'aria-label': 'Conversación' }, this.log);
  private busy = h('div', { class: 'agent-busy', hidden: true });
  private asks = h('div', { class: 'agent-asks' });
  private plan = h('details', { class: 'agent-plan', hidden: true });
  private changes = h('details', { class: 'agent-changes', hidden: true });
  private queue = h('div', { class: 'agent-queue' });
  private details = h('div', { class: 'agent-details', hidden: true });
  readonly box = h('textarea', { rows: '2', spellcheck: 'false', 'aria-label': 'Mensaje para el agente' });
  private pictures: Picture[] = [];
  private shelf = h('div', { class: 'agent-shelf' });
  private choices = h('div', { class: 'agent-choices' });
  private meter = h('button', { class: 'agent-meter', 'aria-expanded': 'false', onclick: () => this.showDetails(!!this.details.hidden) });
  private send = h('button', { class: 'primary agent-send', onclick: () => attempt(() => (this.sends() ? this.submit() : this.stop())) });
  private tips = h('div', { class: 'agent-tips', role: 'listbox', hidden: true });
  private picked = 0;
  private offers: { label: string; about: string; take: () => void }[] = [];
  /** Whether the file being seen goes with the message; undecided, it goes if something is selected. */
  private attach: boolean | null = null;
  private sent = '';
  private follows = true;
  private files: string[] | null = null;
  private timer = 0;
  private shownAsks = '';
  private ready = false;
  readonly el: HTMLElement;

  constructor(id: string, private agent: Agent, private hooks: { head: () => void; gone: () => void; signIn: () => void; again: () => void }) {
    this.talk = new Talk(id);
    this.box.value = drafts.get(id) ?? '';
    this.el = h('div', { class: 'agent-chat' }, this.scroll, this.plan, this.asks, this.changes, this.queue, this.details,
      h('div', { class: 'agent-composer' }, this.tips, this.shelf, this.box, h('div', { class: 'agent-foot' }, this.choices, this.meter, this.send)));
    this.log.addEventListener('click', click);
    this.scroll.addEventListener('scroll', () => { this.follows = this.scroll.scrollHeight - this.scroll.scrollTop - this.scroll.clientHeight < 40; });
    new ResizeObserver(() => this.stick()).observe(this.log);
    new ResizeObserver(() => this.stick()).observe(this.scroll);
    this.compose();
    this.talk.onAll = () => this.drawAll();
    this.talk.onItem = (i) => this.draw(i);
    this.talk.onAdd = (i, text) => this.entries.get(i)?.add(text);
    this.talk.onMeta = (m) => this.drawMeta(Object.keys(m));
    this.talk.onGone = () => hooks.gone();
    this.talk.listen();
    this.timer = window.setInterval(() => this.tick(), 1000);
    this.drawFoot();
    this.drawShelf();
  }
  get meta() { return this.talk.meta; }
  close() { clearInterval(this.timer); this.talk.close(); }

  // ---------- What is said ----------

  private stick() { if (this.follows) this.scroll.scrollTop = this.scroll.scrollHeight; }
  private drawAll() {
    this.ready = true;
    this.entries.clear();
    this.log.replaceChildren(this.busy);
    for (const i of this.talk.items.values()) this.draw(i);
    if (!this.talk.items.size) this.log.prepend(h('div', { class: 'agent-hello' }, h('p', {}, `Pide a ${this.agent.name} que explique, cambie o pruebe algo de ${project.name}.`),
      h('p', { class: 'muted' }, 'Escribe @ para nombrar un archivo y / para ver las órdenes. Puedes pegar imágenes.')));
    this.drawMeta(['all']);
    this.follows = true;
    this.stick();
  }
  private draw(i: Item) {
    const old = this.entries.get(i.id);
    if (old) return old.update(i);
    this.log.querySelector('.agent-hello')?.remove();
    const e = new Entry(i, (path) => this.compare(path));
    this.entries.set(i.id, e);
    const parent = i.parent ? this.entries.get(i.parent)?.kids : null;
    if (parent) parent.append(e.el); else this.log.insertBefore(e.el, this.busy);
    if (i.kind === 'user') { this.follows = true; this.stick(); }
  }

  private async compare(path: string) {
    const [before, after] = await agents<[string, string]>('compare', { id: this.talk.id, path });
    const gone = this.meta.changes.find((c) => c.path === path)?.deleted;
    if (gone || /^(\/|\w:)/.test(path)) compareTexts(path, 'agente', before, after); else await compareWithFile(path, 'agente', before);
  }

  // ---------- What is known ----------

  private since = 0;
  private drawMeta(keys: string[]) {
    const m = this.meta;
    const has = (...k: string[]) => keys[0] === 'all' || k.some((x) => keys.includes(x));
    if (has('state')) {
      const works = ['working', 'starting'].includes(m.state);
      if (works && !this.since) this.since = Date.now(); else if (!works) this.since = 0;
    }
    if (has('state', 'note', 'sign_in')) { this.tick(); this.drawEnd(); }
    if (has('title', 'state')) this.hooks.head();
    if (has('asks')) this.drawAsks();
    if (has('plan')) this.drawPlan();
    if (has('changes')) this.drawChanges();
    if (has('queued')) this.queue.replaceChildren(...m.queued.map((text, at) => h('div', {}, icon('queue'), h('span', { class: 'name', title: text }, text), iconButton('close', 'No enviarlo', () => attempt(() => this.talk.do({ do: 'unqueue', at }))))));
    if (has('choices', 'state')) this.drawFoot();
    if (has('usage', 'limits', 'account')) { this.drawMeter(); if (!this.details.hidden) this.drawDetails(); }
  }
  private tick() {
    const m = this.meta;
    const works = ['working', 'starting'].includes(m.state);
    this.busy.hidden = !works;
    if (!works) return;
    const s = this.since ? Math.floor((Date.now() - this.since) / 1000) : 0;
    const what = m.state === 'starting' ? 'Arrancando…' : m.note === 'compacting' ? 'Resumiendo la conversación…' : m.note?.startsWith('retrying') ? `El servicio no responde bien, reintentando…${m.note.slice(8).replace(/^: /, ' ')}` : 'Trabajando…';
    this.busy.textContent = s > 2 ? `${what} ${s >= 60 ? `${Math.floor(s / 60)} min ` : ''}${s % 60} s` : what;
  }
  private end: HTMLElement | null = null;
  private drawEnd() {
    this.end?.remove();
    this.end = null;
    const m = this.meta;
    if (m.sign_in && this.agent.login) this.end = h('div', { class: 'agent-end' }, h('p', {}, `${this.agent.name} necesita que entres en tu cuenta. Se hace en un terminal, una sola vez.`), h('button', { class: 'primary', onclick: this.hooks.signIn }, 'Entrar'));
    else if (m.state === 'ended') this.end = h('div', { class: 'agent-end' }, h('p', {}, 'El agente ha terminado.'), h('button', { onclick: this.hooks.again }, 'Seguir con la conversación'));
    if (this.end) this.el.insertBefore(this.end, this.asks);
  }

  private drawPlan() {
    const all = this.meta.plan;
    const done = all.filter((p) => p.status === 'completed').length;
    this.plan.hidden = !all.length || done === all.length;
    const now = all.find((p) => p.status === 'in_progress');
    this.plan.replaceChildren(h('summary', {}, icon('todo'), `${done}/${all.length}`, h('span', { class: 'name' }, now?.text ?? 'Lista de tareas')),
      h('ul', {}, ...all.map((p) => h('li', { class: p.status }, p.text))));
  }

  private drawChanges() {
    const all = this.meta.changes;
    this.changes.hidden = !all.length;
    const settle = (paths: string[], keep: boolean) => attempt(async () => {
      if (!keep) await saveAll();
      await agents('settle', { id: this.talk.id, paths, keep });
    });
    const total = all.reduce((t, c) => ({ added: t.added + c.added, removed: t.removed + c.removed }), { added: 0, removed: 0 });
    const act = (label: string, run: () => unknown) => h('button', { type: 'button', onclick: (e: Event) => { e.preventDefault(); attempt(run); } }, label);
    this.changes.replaceChildren(h('summary', {}, icon('chevron'), h('span', { class: 'name' }, all.length === 1 ? '1 archivo cambiado' : `${all.length} archivos cambiados`), counts(total), h('span', { class: 'spacer' }),
      act('Deshacer', async () => { if (await confirm('Deshacer los cambios', all.length === 1 ? `${all[0].path} volverá a estar como antes de esta conversación.` : `${all.length} archivos volverán a estar como antes de esta conversación.`, 'Deshacer')) settle([], false); }), act('Aceptar', () => settle([], true))),
    ...all.map((c) => h('div', { class: 'agent-changed' }, h('button', { class: 'link', title: 'Comparar con el original', onclick: () => attempt(() => this.compare(c.path)) }, h('span', { class: 'name' }, basename(c.path)), h('span', { class: 'dir' }, c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/')) : '')),
      c.created ? h('span', { class: 'muted' }, 'nuevo') : c.deleted ? h('span', { class: 'muted' }, 'borrado') : null, counts(c),
      iconButton('undo', `Deshacer los cambios de ${c.path}`, () => settle([c.path], false)), iconButton('check', `Aceptar los cambios de ${c.path}`, () => settle([c.path], true)))));
  }

  // ---------- What it asks ----------

  private drawAsks() {
    const all = this.meta.asks;
    const now = JSON.stringify(all);
    if (now === this.shownAsks) return; // what is being written in the answer stays
    this.shownAsks = now;
    this.asks.replaceChildren(...all.slice(0, 1).map((a) => this.question(a)), ...(all.length > 1 ? [h('p', { class: 'hint' }, all.length === 2 ? 'Después hay otra pregunta' : `Después hay otras ${all.length - 1} preguntas`)] : []));
  }
  private question(a: Ask): HTMLElement {
    const answer = (option: string, say = '', answers?: object) => this.talk.do({ do: 'answer', ask: a.id, option, say, ...(answers ? { answers } : {}) });
    if (a.questions?.length) return this.form(a, answer);
    const yes = a.options.find((o) => o.kind === 'allow_once');
    const no = a.options.find((o) => o.kind.startsWith('reject'));
    const label = (o: Ask['options'][number]) => {
      const mode = /^mode:(.*)/.exec(o.id)?.[1] ?? (MODES[o.name] ? o.name : '');
      if (a.plan && mode) return mode === 'default' ? 'Sí, preguntando cada cambio' : 'Sí, y aceptar los cambios';
      // The usual names are said in the language of the IDE.
      if (o.kind === 'allow_once') return !o.name || /^(allow|yes|approve|accept)( once)?$/i.test(o.name) ? 'Sí' : o.name;
      if (o.kind === 'reject_once') return !o.name || /^(reject|no|deny|decline)( once)?$/i.test(o.name) ? 'No' : o.name;
      if (o.kind === 'allow_always') return /^acceptEdits$|^accept-edits$/.test(mode) ? 'Sí, y no preguntar más por los cambios' : !o.name || /^(always allow|allow always)$/i.test(o.name) ? 'Siempre' : /always/i.test(o.name) ? o.name : `Siempre: ${o.name}`;
      return o.name || 'Nunca';
    };
    const say = h('input', { placeholder: a.plan ? 'O di qué cambiar del plan' : 'O di qué hacer en su lugar', 'aria-label': 'Qué hacer en su lugar', spellcheck: 'false',
      onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' && !e.isComposing && say.value.trim()) { e.preventDefault(); attempt(() => answer(no?.id ?? 'no', say.value.trim())); } } });
    const tool = this.talk.items.get(a.item)?.tool;
    // What the IDE itself asks, before it does something for the agent.
    const ours = a.id.startsWith('ide-');
    const title = ours ? '¿Dejar que lo haga?' : { edit: '¿Hacer este cambio?', delete: '¿Borrar esto?', move: '¿Mover esto?', execute: '¿Ejecutar este comando?', read: '¿Leer esto?', fetch: '¿Consultar esto?' }[tool?.kind ?? ''] ?? '¿Dejar que lo haga?';
    const el = h('div', { class: 'agent-ask', role: 'group', 'aria-label': a.plan ? 'Plan' : title },
      h('b', {}, a.plan ? '¿Seguir este plan?' : title), a.plan ? null : h('div', { class: tool?.kind === 'execute' || ours ? 'agent-what mono' : 'agent-what' }, (!ours && tool?.target) || a.title), a.reason ? h('p', { class: 'muted' }, $s(a.reason)) : null);
    if (a.plan) {
      const text = h('div', { class: 'agent-text md agent-plan-text' }, a.plan);
      void import('../preview').then(({ page }) => text.replaceChildren(page(a.plan!)));
      el.append(text);
    }
    el.append(h('div', { class: 'buttons' }, ...a.options.map((o) => h('button', { class: o === yes || (a.plan && o === a.options[0]) ? 'primary' : '', title: label(o), onclick: () => attempt(() => answer(o.id)) }, label(o)))), ...(no && (ours || this.agent.kind !== 'acp') ? [say] : []));
    return el;
  }
  private form(a: Ask, answer: (o: string, say?: string, answers?: object) => unknown) {
    const given = a.questions!.map((q, n) => {
      const other = h('input', { placeholder: 'Otra respuesta', 'aria-label': `Otra respuesta: ${q.question}`, spellcheck: 'false' });
      const marks = q.options.map((o) => h('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: `q${n}-${a.id}`, value: o.label }));
      other.oninput = () => { if (!q.multiSelect && other.value) marks.forEach((m) => { m.checked = false; }); };
      if (!q.multiSelect) marks.forEach((m) => { m.onchange = () => { other.value = ''; }; });
      return { q, value: () => [...marks.filter((m) => m.checked).map((m) => m.value), other.value.trim()].filter(Boolean).join(', '),
        el: h('fieldset', {}, h('legend', {}, q.question), ...q.options.map((o, i) => h('label', {}, marks[i], h('span', {}, o.label, o.description ? h('small', {}, o.description) : null))), other) };
    });
    return h('form', { class: 'agent-ask', onsubmit: (e: Event) => {
      e.preventDefault();
      const missing = given.find((g) => !g.value());
      if (missing) return toast(`Falta responder: ${missing.q.question}`, 'error');
      attempt(() => answer('yes', '', Object.fromEntries(given.map((g) => [g.q.question, g.value()]))));
    } }, ...given.map((g) => g.el), h('div', { class: 'buttons' }, h('button', { class: 'primary', type: 'submit' }, 'Responder'), h('button', { type: 'button', onclick: () => attempt(() => answer('no')) }, 'No responder')));
  }

  // ---------- What is written ----------

  private sends() { return !!this.box.value.trim() || !!this.pictures.length || !['working', 'waiting'].includes(this.meta.state ?? ''); }
  private drawSend() {
    const stops = !this.sends();
    this.send.replaceChildren(icon(stops ? 'stop' : 'send'));
    this.send.title = stops ? 'Parar' : ['working', 'waiting'].includes(this.meta.state ?? '') ? 'Enviar cuando termine' : 'Enviar';
    this.send.setAttribute('aria-label', this.send.title);
    this.send.disabled = !stops && !this.box.value.trim() && !this.pictures.length;
  }
  private drawFoot() {
    this.drawSend();
    this.box.placeholder = ['working', 'waiting'].includes(this.meta.state ?? '') ? 'Añade algo para cuando termine…' : 'Pide algo…';
    const order = ['mode', 'model', 'effort'];
    const all = [...(this.meta.choices ?? [])].filter((c) => c.values.length > 1 || c.kind === 'model').sort((a, b) => (order.indexOf(a.kind) + 9) % 9 - (order.indexOf(b.kind) + 9) % 9);
    this.choices.replaceChildren(...all.map((c) => {
      const name = { mode: 'Modo', model: 'Modelo', effort: 'Esfuerzo' }[c.kind] ?? c.name;
      const b = h('button', { class: c.kind === 'mode' && c.value === 'bypassPermissions' ? 'agent-choice alert' : 'agent-choice', title: `${name}: ${valueName(c)}`, 'aria-haspopup': 'menu', onclick: () => this.choose(c, b) }, h('span', { class: 'name' }, /^(true|false)$/.test(c.value) ? `${name}: ${valueName(c)}` : c.value ? valueName(c) : name), icon('down'));
      return b;
    }));
  }
  private async set(c: Choice, value: string) {
    if (value === 'bypassPermissions' && c.kind === 'mode' && !memory.warned) {
      if (!await confirm('Automático sin preguntas', `${this.agent.name} cambiará archivos y ejecutará cualquier comando en esta máquina sin preguntarte. Úsalo con proyectos en los que confíes y que tengas en Git.`, 'Activar')) return;
      memory.warned = true;
    }
    await this.talk.do({ do: 'set', choice: c.id, value });
    // The modes that ask nothing, or change nothing, are for one conversation.
    if (['model', 'effort'].includes(c.kind) || (c.kind === 'mode' && ['default', 'acceptEdits', 'accept-edits'].includes(value))) (memory.choices[this.agent.id] ??= {})[c.kind] = value;
    remember();
  }
  private choose(c: Choice, at: HTMLElement) {
    if (c.values.length > 14) return void this.chooseLong(c);
    const r = at.getBoundingClientRect();
    menu(r.left, r.top - c.values.length * 27 - 16, c.values.map((v) => ({ label: c.kind === 'mode' && MODES[v.value] ? `${MODES[v.value][0]} — ${MODES[v.value][1]}` : valueName(c, v.value), checked: v.value === c.value, run: () => this.set(c, v.value) })));
  }
  /** Some providers have hundreds of models. */
  private async chooseLong(c: Choice) {
    const filter = h('input', { type: 'search', placeholder: 'Buscar', 'aria-label': 'Buscar', spellcheck: 'false' });
    const list = h('div', { class: 'agent-models', role: 'listbox' });
    const first = () => list.querySelector<HTMLButtonElement>('button');
    const pick = (v: string) => { el()?.close(); attempt(() => this.set(c, v)); };
    const el = () => list.closest('dialog');
    const draw = () => {
      const q = filter.value.trim();
      const found = c.values.map((v) => ({ v, score: q ? fuzzy(q, `${v.name} ${v.value}`) : 0 })).filter((x) => x.score !== null);
      if (q) found.sort((a, b) => b.score! - a.score!);
      list.replaceChildren(...found.slice(0, 300).map(({ v }) => h('button', { type: 'button', role: 'option', 'aria-selected': v.value === c.value, onclick: () => pick(v.value) }, h('span', { class: 'name' }, v.name || v.value), h('small', { class: 'muted' }, v.about || v.value))),
        ...(found.length ? [] : [h('p', { class: 'hint' }, 'No hay ninguno con ese nombre')]));
    };
    filter.oninput = draw;
    draw();
    await dialog({ title: c.kind === 'model' ? 'Modelo' : c.name, ok: 'Usar', wide: true, body: [filter, list], submit: () => { const b = filter.value.trim() ? first() : null; if (b) b.click(); } });
  }

  private compose() {
    const box = this.box;
    box.addEventListener('input', () => { drafts.set(this.talk.id, box.value); this.fit(); this.drawSend(); this.suggest(); });
    box.addEventListener('blur', () => setTimeout(() => { this.tips.hidden = true; }, 150));
    box.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (!this.tips.hidden) {
        const n = this.offers.length;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') this.picked = (this.picked + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        else if (e.key === 'Enter' && !e.shiftKey || e.key === 'Tab') { e.preventDefault(); return this.offers[this.picked].take(); }
        else if (e.key === 'Escape') this.tips.hidden = true;
        else return;
        e.preventDefault();
        e.stopPropagation();
        return this.drawTips();
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { e.preventDefault(); attempt(() => this.submit()); }
      else if (e.key === 'Escape' && ['working', 'waiting'].includes(this.meta.state)) { e.preventDefault(); e.stopPropagation(); attempt(() => this.stop()); }
      else if (e.key === 'Tab' && e.shiftKey) {
        // As in Claude Code: the next mode, leaving out the one that asks nothing.
        const c = this.meta.choices?.find((x) => x.kind === 'mode');
        const values = c?.values.map((v) => v.value).filter((v) => v !== 'bypassPermissions') ?? [];
        if (c && values.length > 1) { e.preventDefault(); attempt(() => this.set(c, values[(values.indexOf(c.value) + 1) % values.length])); }
      }
    });
    const take = (data: DataTransfer | null) => {
      const images = [...(data?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (images.length) attempt(async () => { for (const f of images) this.pictures.push(await picture(f)); this.drawShelf(); this.drawSend(); });
      return !!images.length;
    };
    box.addEventListener('paste', (e) => { if (take(e.clipboardData)) e.preventDefault(); });
    box.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
    box.addEventListener('drop', (e) => { if (take(e.dataTransfer)) { e.preventDefault(); e.stopPropagation(); } });
  }
  private fit() { this.box.style.height = 'auto'; this.box.style.height = `${Math.min(this.box.scrollHeight + 2, 260)}px`; }
  focus() { this.fit(); this.box.focus(); }
  /** Writes something to be sent, without sending it. */
  write(text: string) { this.box.value = text; drafts.set(this.talk.id, text); this.drawSend(); this.focus(); }
  /** What is selected goes with the next message. */
  withSelection() { this.attach = true; this.drawShelf(); this.focus(); }

  /** What has been sent already does not go again unless it is asked for. */
  private goes(s: { ref: string; some: boolean }) { return this.attach ?? (s.some && s.ref !== this.sent); }
  readonly drawShelf = debounce(60, () => {
    const s = selection();
    const on = s && this.goes(s);
    this.shelf.replaceChildren(...this.pictures.map((p, i) => h('span', { class: 'agent-picture' }, h('img', { src: p.url, alt: `Imagen ${i + 1}` }), iconButton('close', 'Quitar la imagen', () => { this.pictures.splice(i, 1); this.drawShelf(); this.drawSend(); }))),
      ...(s ? [h('button', { class: 'agent-chip', 'aria-pressed': String(!!on), title: on ? 'Se enviará con el mensaje. Pulsa para no enviarlo.' : 'Enviarlo con el mensaje', onclick: () => { this.attach = !on; this.drawShelf(); } }, icon(on ? 'view' : 'plus'), h('span', { class: 'name' }, s.label))] : []));
  });

  /** Files after `@`, orders after `/` at the beginning. */
  private async suggest() {
    const upTo = this.box.value.slice(0, this.box.selectionStart);
    const order = /^\/([\w:.-]*)$/.exec(upTo);
    const file = /(?:^|\s)@([^\s@]*)$/.exec(upTo);
    const put = (text: string, back: number) => {
      const at = this.box.selectionStart;
      this.box.setRangeText(text, at - back, at, 'end');
      this.box.dispatchEvent(new Event('input'));
      this.tips.hidden = true;
    };
    if (order) {
      this.offers = this.meta.orders.map((o) => ({ o, score: order[1] ? fuzzy(order[1], o.name) : 0 })).filter((x) => x.score !== null).sort((a, b) => b.score! - a.score!).slice(0, 50)
        .map(({ o }) => ({ label: `/${o.name}`, about: [o.hint, $s(o.about)].filter(Boolean).join(' · '), take: () => put(`/${o.name} `, order[1].length + 1) }));
    } else if (file) {
      this.files ??= await api.files();
      if (!this.box.value.slice(0, this.box.selectionStart).endsWith(file[0])) return; // something else has been written meanwhile
      this.offers = this.files.map((f) => ({ f, score: file[1] ? fuzzy(file[1], f) : 0 })).filter((x) => x.score !== null).sort((a, b) => b.score! - a.score!).slice(0, 50)
        .map(({ f }) => ({ label: basename(f), about: f, take: () => put(`@${f} `, file[1].length + 1) }));
    } else { this.offers = []; this.files = null; }
    this.picked = 0;
    this.tips.hidden = !this.offers.length;
    this.drawTips();
  }
  private drawTips() {
    if (this.tips.hidden) return;
    this.tips.replaceChildren(...this.offers.map((o, i) => h('button', { type: 'button', role: 'option', 'aria-selected': String(i === this.picked), onpointerdown: (e: Event) => { e.preventDefault(); o.take(); } }, h('b', {}, o.label), h('span', { class: 'muted name' }, o.about))));
    this.tips.children[this.picked]?.scrollIntoView({ block: 'nearest' });
  }

  async submit() {
    const written = this.box.value.trim();
    if (!written && !this.pictures.length) return;
    if (!this.ready) throw new Error('El agente todavía está arrancando');
    const s = selection();
    const text = s && this.goes(s) && !written.startsWith('/') ? `${written}\n\n${s.ref}` : written;
    if (text !== written) this.sent = s!.ref;
    // The agent reads the files from the disk.
    await saveAll();
    const images = this.pictures.map((p) => [p.mime, p.data]);
    await this.talk.do({ do: 'prompt', text, images });
    this.box.value = '';
    drafts.delete(this.talk.id);
    this.pictures = [];
    this.attach = null;
    this.tips.hidden = true;
    this.fit();
    this.drawShelf();
    this.drawSend();
  }
  async stop() { await this.talk.do({ do: 'stop' }); }

  // ---------- How much it uses ----------

  private drawMeter() {
    const u = this.meta.usage;
    const part = u?.size ? Math.min(100, u.used / u.size * 100) : 0;
    this.meter.hidden = !u || (!u.used && !u.size);
    this.meter.style.setProperty('--part', `${part}%`);
    this.meter.classList.toggle('high', part >= 75);
    this.meter.replaceChildren(h('i'), u?.size ? percent(part) : short(u?.used ?? 0));
    this.meter.title = u?.size ? `Contexto: ${short(u.used)} de ${short(u.size)} tokens` : `Contexto: ${short(u?.used ?? 0)} tokens`;
  }
  private showDetails(on: boolean) {
    this.details.hidden = !on;
    this.meter.setAttribute('aria-expanded', String(on));
    if (!on) return;
    this.drawDetails();
    attempt(() => this.talk.do({ do: 'refresh' }));
  }
  private drawDetails() {
    const { usage: u, limits, account, orders } = this.meta;
    const bar = (part: number) => h('div', { class: part >= 75 ? 'agent-bar high' : 'agent-bar' }, h('i', { style: `width:${Math.min(100, part)}%` }));
    const row = (name: string, value: string) => h('div', { class: 'agent-row' }, h('span', { class: 'name' }, name), h('span', {}, value));
    const when = (ms: string) => { const d = new Date(Number(ms)); return Number(ms) > 0 ? `se renueva ${d.toLocaleString(locale, d.getTime() - Date.now() < 86_400_000 ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''; };
    const names: Record<string, string> = { '5h': 'Sesión de 5 horas', '7d': 'Semana', '7d Opus': 'Semana, Opus', '7d Sonnet': 'Semana, Sonnet' };
    const compact = orders.find((o) => o.name === 'compact');
    this.details.replaceChildren(h('div', { class: 'agent-row' }, h('b', { class: 'name' }, 'Contexto'), iconButton('close', 'Cerrar', () => this.showDetails(false))),
      bar(u.size ? u.used / u.size * 100 : 0), h('p', {}, u.size ? `${short(u.used)} de ${short(u.size)} tokens (${percent(u.used / u.size * 100)})` : `${short(u.used)} tokens`),
      ...u.parts.filter(([, n]) => n > 0).sort((a, b) => Number(free(a[0])) - Number(free(b[0])) || b[1] - a[1]).map(([n, v]) => row(PARTS[n] ?? n, short(v))),
      u.input || u.output ? h('b', {}, 'Esta conversación') : '', ...(u.input || u.output ? [row('Tokens leídos', short(u.input)), ...(u.cached ? [row('Tokens leídos de la caché', short(u.cached))] : []), row('Tokens escritos', short(u.output))] : []),
      ...(u.cost ? [row(account && this.agent.kind === 'claude' ? 'Lo que costaría por API' : 'Coste', `${u.cost.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: u.cost < 1 ? 4 : 2 })} $`)] : []),
      limits.length ? h('b', {}, 'Límites de la cuenta') : '', ...limits.flatMap((l) => [row(names[l.name] ?? l.name, [percent(l.percent), when(l.resets)].filter(Boolean).join(' · ')), bar(l.percent)]),
      account ? row('Cuenta', account) : '', compact ? h('button', { onclick: () => attempt(async () => { await this.talk.do({ do: 'prompt', text: '/compact', images: [] }); this.showDetails(false); }) }, 'Resumir ahora para dejar sitio') : '');
  }

  /** As Markdown, to keep it or take it somewhere else. */
  copyAll() {
    const out = [...this.talk.items.values()].filter((i) => !i.parent).flatMap((i) => (i.kind === 'user' ? [`## ${i.text}`] : i.kind === 'text' ? [i.text] : i.tool ? [`- ${i.tool.name} \`${i.tool.target}\``] : []));
    return copy(out.join('\n\n'));
  }
}
