// What is said and done in a conversation, as it is shown.
import * as monaco from 'monaco-editor';
import { copy, h, icon, iconButton, attempt } from '../dom';
import { openBrowser } from '../browser';
import { absolute } from '../docs';
import { $s } from '../i18n';
import { openUri } from '../tabs';
import { desktop } from '../windows';
import type { Diff, Item, Tool } from './api';

const preview = () => import('../preview');
const isWeb = (href: string) => /^(https?:|mailto:|\/\/)/i.test(href);

/** Opens what the agent names: `path`, `path:12`, `file:///path#L12`. */
function openPath(ref: string) {
  const [, path, line] = /^(?:file:\/\/)?(.*?)(?:(?::|#L)(\d+)(?:[:-]L?\d+)*)?$/.exec(ref)!;
  const whole = /^(\/|[a-z]:[\\/])/i.test(path) ? path : absolute(path.replace(/^\.\//, ''));
  const n = Number(line) || 0;
  return openUri(monaco.Uri.file(decodeURIComponent(whole)).toString(), n ? new monaco.Range(n, 1, n, 1) : undefined);
}
export function click(e: MouseEvent) {
  const at = e.target as Element;
  const a = at.closest('a[href]');
  if (a) {
    e.preventDefault();
    const href = a.getAttribute('href')!;
    if (isWeb(href)) { if (desktop() && !href.startsWith('mailto:')) attempt(() => openBrowser(href)); else window.open(href, '_blank', 'noopener'); } else attempt(() => openPath(href));
    return;
  }
  const code = at.closest('.agent-text code');
  // Something like src/main.rs:12, and not a piece of code.
  if (code && !code.closest('pre') && /^[\w@.\-/\\]*[\w-]\.\w{1,8}(:\d+(:\d+)?)?$/.test(code.textContent!) && !getSelection()?.toString()) void openPath(code.textContent!).catch(() => {});
}

/** Writes a text as the page it makes. While it grows it is not done every time. */
class Text {
  readonly el = h('div', { class: 'agent-text md' });
  private timer = 0;
  private cost = 0;
  private text = '';
  constructor(text: string) { this.set(text); }
  set(text: string) {
    if (text === this.text) return;
    this.text = text;
    if (!this.el.childNodes.length) this.el.textContent = text;
    if (!this.timer) this.timer = window.setTimeout(() => { this.timer = 0; void this.draw(); }, this.cost ? Math.min(600, 40 + this.cost * 6) : 0);
  }
  private async draw() {
    const { page, colour } = await preview();
    const start = performance.now();
    const made = page(this.text);
    const blocks = [...made.querySelectorAll('pre')];
    for (const pre of blocks) pre.append(iconButton('copy', 'Copiar', () => attempt(() => copy(pre.firstElementChild!.textContent ?? ''))));
    this.el.replaceChildren(made);
    this.cost = performance.now() - start + 1;
    for (const pre of blocks) void colour(pre);
  }
}

export function diffView(d: Diff, head: boolean, compare?: () => unknown) {
  const body = h('div', { class: 'agent-diff-body mono' });
  d.hunks.forEach((hunk, i) => {
    if (i) body.append(h('div', { class: 'gap' }, '⋯'));
    let [a, b] = [hunk.old, hunk.new];
    for (const l of hunk.lines) {
      const sign = l[0];
      body.append(h('div', { class: sign === '+' ? 'add' : sign === '-' ? 'del' : '' }, h('span', { class: 'n' }, String(sign === '-' ? a : b)), h('span', { class: 'l' }, l)));
      if (sign !== '+') a++;
      if (sign !== '-') b++;
    }
  });
  return h('div', { class: 'agent-diff' },
    !head ? null : h('div', { class: 'agent-diff-head' }, h('button', { class: 'link', title: d.path, onclick: () => attempt(() => openPath(d.path)) }, d.path), counts(d), h('span', { class: 'spacer' }), compare ? iconButton('diff', 'Comparar con el original', () => attempt(compare)) : null),
    d.hunks.length ? body : null);
}
export const counts = (d: { added: number; removed: number }) => h('span', { class: 'agent-counts' }, d.added ? h('span', { class: 'add' }, `+${d.added}`) : null, d.removed ? h('span', { class: 'del' }, `−${d.removed}`) : null);

const NOTES: Record<string, string> = {
  compacted: 'La conversación se ha resumido para dejar sitio', max_tokens: 'La respuesta ha llegado al máximo y se ha cortado',
  max_turn_requests: 'Ha llegado al máximo de pasos seguidos', refusal: 'El modelo no quiere responder a esto.',
};
export const said = (text: string) => NOTES[text] ?? $s(text);

const SIGNS: Record<string, string> = { read: 'view', edit: 'diff', delete: 'close', move: 'forward', search: 'search', execute: 'terminal', think: 'agent', fetch: 'browser', other: 'evaluate' };
/** What the IDE lets them use, by the name of each tool. */
const OURS: Record<string, string> = { overview: 'Mirar qué hay en el IDE', database: 'Base de datos', kubernetes: 'Kubernetes', docker: 'Docker', cloud: 'Nube', terminal: 'Terminal', browser: 'Navegador', window: 'Ventana del IDE' };
function verb(t: Tool) {
  switch (t.kind) {
    case 'read': return 'Leer';
    case 'edit': return t.diffs?.[0]?.created ? 'Crear' : 'Editar';
    case 'delete': return 'Borrar';
    case 'move': return 'Mover';
    case 'search': return 'Buscar';
    case 'execute': return 'Ejecutar';
    case 'fetch': return 'Consultar';
    default: return t.name === 'AskUserQuestion' ? 'Preguntarte' : t.name === 'ExitPlanMode' ? 'Proponer un plan' : OURS[/ide_(\w+)$/.exec(t.name)?.[1] ?? ''] ?? t.name;
  }
}

/** One thing of a conversation. */
export class Entry {
  readonly el: HTMLElement;
  /** What the agents that this one starts do. */
  readonly kids = h('div', { class: 'agent-kids' });
  private text?: Text;
  private plain?: HTMLElement;
  private body = h('div', { class: 'agent-tool-body' });
  private shown = '';
  private touched = false;

  constructor(private item: Item, private compare: (path: string) => unknown) {
    const kind = item.kind;
    if (kind === 'tool') {
      this.el = h('details', { class: 'agent-tool' }, h('summary', {}), this.body, this.kids);
      this.el.querySelector('summary')!.addEventListener('click', () => { this.touched = true; });
    } else if (kind === 'text') {
      this.text = new Text(item.text ?? '');
      this.el = this.text.el;
    } else if (kind === 'thought' || kind === 'summary') {
      this.plain = h('div', { class: 'agent-plain' });
      this.el = h('details', { class: 'agent-thought' }, h('summary', {}, icon('chevron'), kind === 'thought' ? 'Lo que ha pensado' : 'Resumen de lo anterior'), this.plain);
    } else if (kind === 'user') {
      this.plain = h('div', { class: 'agent-plain' });
      this.el = h('div', { class: 'agent-user' }, this.plain, item.images ? h('span', { class: 'muted' }, item.images === 1 ? '1 imagen' : `${item.images} imágenes`) : null);
    } else {
      this.plain = h('span');
      this.el = h('div', { class: kind === 'error' ? 'agent-error' : 'agent-note', role: kind === 'error' ? 'alert' : undefined }, this.plain);
    }
    this.update(item);
  }

  update(item: Item) {
    this.item = item;
    if (item.tool) return this.tool(item.tool);
    this.text?.set(item.text ?? '');
    if (this.plain) this.plain.textContent = ['note', 'error'].includes(item.kind) ? said(item.text ?? '') : item.text ?? '';
  }
  add(text: string) {
    if (this.text) this.text.set(this.item.text ?? '');
    else this.plain?.append(text);
  }

  private tool(t: Tool) {
    const el = this.el as HTMLDetailsElement;
    el.dataset.status = t.status;
    const head = JSON.stringify([t.kind, t.name, t.target, t.status, t.diffs?.map((d) => [d.added, d.removed])]);
    if (head !== this.shown) {
      this.shown = head;
      const d = t.diffs?.[0];
      el.querySelector('summary')!.replaceChildren(icon(SIGNS[t.kind] ?? 'evaluate'), h('b', {}, verb(t)), h('span', { class: t.kind === 'execute' ? 'target mono' : 'target', title: t.target }, t.target),
        d ? counts(d) : '', h('span', { class: 'agent-state', 'aria-label': { pending: 'Esperando', running: 'En marcha', done: 'Hecho', failed: 'No se ha hecho' }[t.status] }));
    }
    // A change is to be seen; the rest, if the user wants.
    if (!this.touched) el.open = !!t.diffs?.length || (t.kind === 'execute' && t.status === 'running' && !!t.output);
    const draw = () => {
      if (!el.open) return;
      const input = t.input && Object.keys(t.input).length && !['read', 'execute'].includes(t.kind) ? JSON.stringify(t.input, null, 2) : '';
      this.body.replaceChildren(
        ...(t.diffs ?? []).map((d) => diffView(d, t.status === 'done' || t.diffs!.length > 1, t.status === 'done' ? () => this.compare(d.path) : undefined)),
        ...(t.kind === 'execute' ? [h('pre', { class: 'agent-command mono' }, `$ ${t.target}`)] : input ? [h('pre', { class: 'mono' }, input)] : []),
        ...(t.output ? [h('pre', { class: 'mono agent-output' }, t.output)] : []));
      const out = this.body.querySelector('.agent-output');
      if (out && t.status === 'running') out.scrollTop = out.scrollHeight;
    };
    el.ontoggle = draw;
    draw();
  }
}
