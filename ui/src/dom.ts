type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

/** Creates an element: `on*` props are listeners, known properties are set, the rest are attributes. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'value' || k === 'checked' || k === 'disabled') (el as unknown as Props)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  el.append(...children.filter((c): c is Node | string => !!c));
  return el;
}

const PATHS: Record<string, string> = {
  folder: 'M2 4.5h4l1.5 2H14v6.5H2z',
  commit: 'M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM8 1.5v4M8 10.5v4',
  search: 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.5 10.5l3.5 3.5',
  terminal: 'M2 3h12v10H2zM4.5 6l2 2-2 2M8.5 10.5h3',
  problems: 'M8 2.5l6 11H2zM8 6.5v3.5M8 11.6v.4',
  run: 'M4.5 3l8 5-8 5z',
  stop: 'M4 4h8v8H4z',
  settings: 'M2.5 5h7M12.5 5h1M2.5 11h1M6.5 11h7M11 3.5v3M5 9.5v3',
  close: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  chevron: 'M6 4l4 4-4 4',
  down: 'M4 6l4 4 4-4',
  up: 'M4 10l4-4 4 4',
  plus: 'M8 3.5v9M3.5 8h9',
  refresh: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3',
  branch: 'M4.5 3v10M4.5 10c0-3 7-1.5 7-5M11.5 3v2',
  minus: 'M3.5 8h9',
  diff: 'M3 5h7M7 2.5L10 5 7 7.500M13 11H6M9 8.500L6 11l3 2.500',
  debug: 'M5 6.500h6v3.500a3 3 0 0 1-6 0zM6 6.500a2 2 0 0 1 4 0M2.500 5l2.500 2M13.500 5L11 7M2 9.500h3M11 9.500h3M3 14l2.500-2M13 14l-2.500-2',
  resume: 'M3 3v10M6.500 3.500l7 4.500-7 4.500z',
  pause: 'M5.500 3.500v9M10.500 3.500v9',
  over: 'M2.500 8.500a5.500 5.500 0 0 1 10.500-1M13.500 3.500V8H9M8 13h.1',
  into: 'M8 2.500v7M5 7l3 3 3-3M8 13.500h.1',
  out: 'M8 10V3M5 5.500l3-3 3 3M8 13.500h.1',
  cursor: 'M2.500 4h5M2.500 12h5M2.500 8h9M9 5.500L11.500 8 9 10.500M13.500 3v10',
  restart: 'M12.500 8A4.500 4.500 0 1 1 11 4.600M11.500 2v3h-3',
  mute: 'M8 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM3 13L13 3',
  points: 'M5 3.500a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM9.500 5.500H14M5 9.500a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM9.500 11.500H14',
  evaluate: 'M3 2.500h10v11H3zM5 5h6M5 8h1M8 8h.1M10.500 8h.5M5 11h1M8 11h.1M10.500 11h.5',
  library: 'M3 3v10M6 3v10M8.500 3.500l3.500 9.500',
  todo: 'M2.500 4.500l1 1 2-2M2.500 10.500l1 1 2-2M8 4.500h6M8 11h6',
  usages: 'M2.500 3h11M5 6.500h8.500M5 10h8.500M7.500 13.500h6',
  split: 'M2 3h12v10H2zM8 3v10',
  database: 'M3 4c0-1 2.200-1.800 5-1.800S13 3 13 4v8c0 1-2.200 1.800-5 1.800S3 13 3 12zM3 4c0 1 2.200 1.800 5 1.800S13 5 13 4M3 8c0 1 2.200 1.800 5 1.800S13 9 13 8',
  table: 'M2 3h12v10H2zM2 6.500h12M6.500 6.500V13',
  view: 'M1.500 8S4 3.800 8 3.800 14.500 8 14.500 8 12 12.200 8 12.200 1.500 8 1.500 8zM8 6.200a1.800 1.800 0 1 0 0 3.600 1.800 1.800 0 0 0 0-3.600z',
  column: 'M5.500 3h5v10h-5z',
  key: 'M5 5.500a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5zM7.500 8H14v2.500M11.500 8v2',
  schema: 'M8 2.500L2.500 5.500 8 8.500l5.500-3zM2.500 8.500l5.500 3 5.500-3',
  copy: 'M6 5.500h7.500v8H6zM10.500 5.500v-3H3v8h3',
  topic: 'M2.500 4h11M2.500 8h11M2.500 12h7',
  group: 'M5.500 3.500a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM2 13c0-2.500 1.500-3.800 3.500-3.800S9 10.500 9 13M10.500 4a1.800 1.800 0 1 1 0 3.600M11 9.300c1.800.200 3 1.500 3 3.700',
  server: 'M2.500 3h11v4h-11zM2.500 9h11v4h-11zM5 5h.1M5 11h.1',
  queue: 'M2.500 3h11v3h-11zM2.500 8h11M2.500 10.500h11M2.500 13h11',
  back: 'M10 3.500L5.500 8l4.500 4.500',
  forward: 'M6 3.500L10.500 8 6 12.500',
  more: 'M8 3.500h.1M8 8h.1M8 12.500h.1',
  'md-code': 'M5.5 4.5L2 8l3.5 3.5M10.500 4.5L14 8l-3.500 3.500',
  'md-both': 'M2 3h12v10H2zM8 3v10M4 6h2M4 8h2M4 10h2M10 6h2M10 8h2',
  'md-preview': 'M1.500 8c3-5.300 10-5.300 13 0-3 5.300-10 5.300-13 0zM8 6.200a1.800 1.800 0 1 0 0 3.600 1.800 1.800 0 0 0 0-3.600z',
  fullscreen: 'M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10',
  kubernetes: 'M8 1.500l5.200 2.500 1.300 5.600-3.600 4.500H5.100L1.500 9.600 2.800 4zM8 6.200a1.800 1.800 0 1 0 0 3.600 1.800 1.800 0 0 0 0-3.600zM8 3.500v2.700M8 9.800v2.400M4.200 6l2.200 1.200M9.600 8.800l2.200 1.200M11.800 6L9.600 7.200M6.400 8.800L4.200 10',
  docker: 'M1.500 8.500h11.700c1 0 1.300-.8 1.300-1.500-1 .2-1.700-.3-2-1.500M1.500 8.500c.2 3 2 5 5 5 3.200 0 5.500-1.700 6.500-5M3 8.500v-2h6.500v2M5.200 6.500v2M7.400 6.500v2M5.200 6.500v-2h4.300v2M7.400 4.500v2M7.400 4.500v-2h2.100v2',
  person: 'M8 8a2.700 2.700 0 1 0 0-5.400A2.700 2.700 0 0 0 8 8zM2.800 13.500c.5-2.700 2.600-4 5.200-4s4.700 1.300 5.200 4',
  cloud: 'M4.500 12.500a3 3 0 0 1-.3-6 4 4 0 0 1 7.600.8 2.600 2.600 0 0 1-.3 5.200z',
  browser: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM2 8h12M8 2c-4 4-4 8 0 12M8 2c4 4 4 8 0 12',
  save: 'M8 2.500v7M5 7l3 3 3-3M3 13h10',
  palette: 'M8 2a6 6 0 1 0 0 12c1.200 0 1.600-.8 1.300-1.700-.4-1.100.2-2.100 1.400-2.100H12a2 2 0 0 0 2-2A6 6 0 0 0 8 2zM5 8h.1M6.500 5h.1M9.800 5h.1',
  check: 'M3 8.500l3.500 3.500L13 4.500',
  agent: 'M7 2.500l1.300 3.700L12 7.500 8.300 8.800 7 12.500 5.700 8.800 2 7.500l3.700-1.300zM12.500 10.500v3.500M10.800 12.200h3.500',
  send: 'M8 13V3.500M4 7.500l4-4 4 4',
  undo: 'M5.500 3.500L3 6l2.500 2.500M3 6h6a3.500 3.500 0 0 1 0 7H6',
};

export function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}

export function iconButton(name: string, label: string, onclick: (e: MouseEvent) => void): HTMLButtonElement {
  return h('button', { class: 'icon-button', title: label, 'aria-label': label, onclick }, icon(name));
}

const BADGES: [string, string, string][] = [
  ['rs', 'Rs', '#e08855'], ['py', 'Py', '#5c9fd6'], ['js mjs cjs jsx', 'JS', '#d9b84a'], ['ts mts cts tsx', 'TS', '#4f8fdb'],
  ['java', 'J', '#e0705a'], ['kt kts', 'K', '#a97bff'], ['go', 'Go', '#4fb8d4'], ['c h', 'C', '#7a9fd0'], ['cpp cc cxx hpp', 'C+', '#7a9fd0'],
  ['cs', 'C#', '#9a75d6'], ['rb', 'Rb', '#d6605a'], ['php', 'Ph', '#8c93d0'], ['swift', 'Sw', '#ee7d50'], ['html htm', '<>', '#e07a50'],
  ['css scss less', '#', '#5a9be0'], ['json jsonc', '{}', '#c9a94f'], ['md mdx', 'M', '#7fa7c9'], ['toml yaml yml ini cfg conf lock', '≡', '#8f98a3'],
  ['sh bash zsh fish ps1 bat', '$', '#7cb37a'], ['sql ddl dml pgsql', 'Db', '#c98ac0'], ['mongo', 'Mg', '#7cb37a'], ['redis', 'Re', '#d6605a'], ['elastic', 'Es', '#5c9fd6'], ['svg png jpg jpeg gif webp ico', '▣', '#7cb37a'], ['xml', '<>', '#c99a5a'],
  ['csv tsv', '▦', '#7cb37a'], ['txt log', '≡', '#8f98a3'], ['vue', 'V', '#7cb37a'], ['svelte', 'Sv', '#ee7d50'], ['astro', 'As', '#a97bff'], ['graphql', 'Gq', '#c98ac0'], ['ipynb', 'Ju', '#ee7d50'],
  ['drl rdrl dslr rdslr drlx dsl gdst', 'Dr', '#5c9fd6'], ['scala', 'Sc', '#d6605a'], ['dart', 'Da', '#4fb8d4'], ['lua', 'Lu', '#5a9be0'], ['r', 'R', '#5c9fd6'], ['tf', 'Tf', '#a97bff'], ['zig', 'Zg', '#d9b84a'], ['ex exs', 'Ex', '#a97bff'], ['jl', 'Jl', '#a97bff'], ['hs', 'Hs', '#8c93d0'],
];

export function fileIcon(name: string): HTMLElement {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const [, text, color] = BADGES.find(([exts]) => exts.split(' ').includes(ext)) ?? ['', '·', '#8f98a3'];
  return h('span', { class: 'badge', style: `color:${color}`, 'aria-hidden': 'true' }, text);
}

/** Where things that go over the rest are put: what is outside a dialog cannot be seen nor clicked. */
const front = () => [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;
export function toast(message: string, kind: 'info' | 'error' = 'info', action?: { label: string; run: () => unknown }) {
  const box = document.querySelector('.toasts') ?? h('div', { class: 'toasts', role: 'status' });
  if (box.parentElement !== front()) front().append(box);
  const el = h('div', { class: `toast ${kind}` }, h('div', { class: 'message' }, message,
    action ? h('button', { onclick: () => { el.remove(); attempt(action.run); } }, action.label) : null), iconButton('close', 'Cerrar aviso', () => el.remove()));
  box.append(el);
  while (box.children.length > 4) box.firstChild!.remove();
  setTimeout(() => el.remove(), action ? 30_000 : kind === 'error' ? 10_000 : 4_000);
}

/** Runs an action started by the user and reports its failure. */
export function attempt(action: () => unknown): void {
  Promise.resolve().then(action).catch((e: Error) => toast(e.message, 'error'));
}

export interface MenuItem {
  label: string; key?: string; run?: () => unknown; danger?: boolean; disabled?: boolean; checked?: boolean;
  sub?: () => (MenuItem | null)[] | Promise<(MenuItem | null)[]>;
}

export let closeMenu = () => {};
/** Lets the menu bar move to the neighbouring menu with the arrow keys. */
let onSide: ((step: number) => void) | null = null;

export function menu(x: number, y: number, items: (MenuItem | null)[], sideways: ((step: number) => void) | null = null) {
  closeMenu();
  onSide = sideways;
  const back = document.activeElement as HTMLElement | null;
  const levels: HTMLElement[] = [];
  const away = (e: Event) => { if (!levels.some((l) => l.contains(e.target as Node)) && !(e.target as HTMLElement).closest?.('.menubar')) closeMenu(); };
  const blur = () => closeMenu();
  // With every entry disabled nothing inside the menu has the focus.
  const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); back?.focus(); } };
  closeMenu = () => {
    closeMenu = () => {};
    levels.forEach((l) => l.remove());
    document.removeEventListener('pointerdown', away, true);
    window.removeEventListener('blur', blur);
    document.removeEventListener('keydown', escape, true);
    document.dispatchEvent(new Event('menu-closed'));
  };
  const trim = (depth: number) => levels.splice(depth).forEach((l) => l.remove());

  const show = (list: (MenuItem | null)[], depth: number, at: (el: HTMLElement) => [number, number], focus: boolean) => {
    trim(depth);
    const el = h('div', { class: 'menu', role: 'menu' });
    const openSub = async (item: MenuItem, button: HTMLElement, focusIt: boolean) => {
      const sub = await item.sub!();
      if (!el.isConnected || (!focusIt && !button.matches(':hover'))) return;
      const r = button.getBoundingClientRect();
      show(sub, depth + 1, (m) => [r.right + m.offsetWidth > innerWidth ? r.left - m.offsetWidth : r.right, r.top - 5], focusIt);
    };
    const subs = new Map<HTMLElement, MenuItem>();
    for (const item of list) {
      if (!item) { el.append(h('hr')); continue; }
      const button = h('button', {
        role: item.checked === undefined ? 'menuitem' : 'menuitemcheckbox', 'aria-checked': item.checked, 'aria-haspopup': item.sub ? 'menu' : undefined,
        class: item.danger ? 'danger' : '', disabled: item.disabled,
        onclick: () => {
          if (item.sub) return attempt(() => openSub(item, button, true));
          closeMenu();
          back?.focus();
          attempt(item.run!);
        },
        onpointerenter: () => { if (item.sub) attempt(() => openSub(item, button, false)); else trim(depth + 1); },
      }, h('span', { class: 'check' }, item.checked ? '✓' : ''), h('span', { class: 'label' }, item.label), item.sub ? icon('chevron') : item.key ? h('kbd', {}, item.key) : null);
      if (item.sub) subs.set(button, item);
      el.append(button);
    }
    el.addEventListener('keydown', (e) => {
      const buttons = [...el.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const sub = subs.get(document.activeElement as HTMLElement);
      if (e.key === 'ArrowDown') buttons[(at + 1) % buttons.length]?.focus();
      else if (e.key === 'ArrowUp') buttons.at(at - 1)?.focus();
      else if (e.key === 'ArrowRight' && sub) attempt(() => openSub(sub, document.activeElement as HTMLElement, true));
      else if (e.key === 'ArrowLeft' && depth) { trim(depth); [...levels[depth - 1].querySelectorAll('button')].find((b) => subs.has(b) || b.matches('[aria-haspopup]'))?.focus(); }
      else if (e.key === 'ArrowLeft') onSide?.(-1);
      else if (e.key === 'ArrowRight') onSide?.(1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    front().append(el);
    levels.push(el);
    const [px, py] = at(el);
    el.style.left = `${Math.max(4, Math.min(px, innerWidth - el.offsetWidth - 4))}px`;
    el.style.top = `${Math.max(4, Math.min(py, innerHeight - el.offsetHeight - 4))}px`;
    if (focus) el.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
  };
  show(items, 0, () => [x, y], true);
  document.addEventListener('pointerdown', away, true);
  window.addEventListener('blur', blur);
  document.addEventListener('keydown', escape, true);
}

export function menuUnder(anchor: HTMLElement, items: (MenuItem | null)[]) {
  const r = anchor.getBoundingClientRect();
  menu(r.left, r.bottom + 4, items);
}

/** A modal dialog. `submit` may throw to keep it open and show why. */
export function dialog(opts: { title: string; body: Child[]; ok?: string; cancel?: string; danger?: boolean; /** Another way to go on, which also closes the dialog. */ other?: { label: string; run: () => void }; /** Returning false keeps the dialog open. */ submit?: () => unknown; wide?: boolean; size?: string }): Promise<boolean> {
  return new Promise((resolve) => {
    const error = h('p', { class: 'error', role: 'alert' });
    const ok = h('button', { class: opts.danger ? 'primary danger' : 'primary', type: 'submit' }, opts.ok ?? 'Aceptar');
    let result = false;
    const form = h('form', {
      onsubmit: async (e: Event) => {
        e.preventDefault();
        ok.disabled = true;
        error.textContent = '';
        try {
          if ((await opts.submit?.()) !== false) {
            result = true;
            el.close();
          }
        } catch (err) {
          error.textContent = (err as Error).message;
        }
        ok.disabled = false;
      },
    }, h('h2', {}, opts.title), ...opts.body, error,
      h('div', { class: 'buttons' },
        opts.cancel === '' ? null : h('button', { type: 'button', onclick: () => el.close() }, opts.cancel ?? 'Cancelar'),
        opts.other ? h('button', { type: 'button', onclick: () => { opts.other!.run(); el.close(); } }, opts.other.label) : null, ok));
    const el = h('dialog', { class: opts.size ?? (opts.wide ? 'wide' : ''), onclose: () => { el.remove(); const notices = el.querySelector('.toasts'); if (notices) front().append(notices); resolve(result); } }, form);
    // Global shortcuts must not act behind a dialog.
    el.addEventListener('keydown', (e) => e.stopPropagation());
    document.body.append(el);
    el.showModal();
    const first = el.querySelector<HTMLInputElement>('input, textarea, select');
    (first ?? ok).focus();
  });
}

export async function ask(title: string, label: string, value: string, submit: (v: string) => unknown, ok = "Aceptar", select?: number, allowEmpty = false): Promise<void> {
  const input = h('input', { value, 'aria-label': label, spellcheck: 'false' });
  queueMicrotask(() => input.setSelectionRange(0, select ?? value.length));
  await dialog({
    title, ok, body: [h('label', {}, label, input)],
    submit: () => {
      const v = input.value.trim();
      if (!v && !allowEmpty) throw new Error("Este campo no puede quedar vacío");
      return submit(v);
    },
  });
}

export const confirm = (title: string, text: string, ok: string) => dialog({ title, body: [h('p', {}, text)], ok, danger: true });

/** Makes a bar drag-resize something; double-click is left to the browser. */
export function resizer(axis: 'x' | 'y', get: () => number, set: (px: number) => void, done: () => void): HTMLElement {
  const bar = h('div', { class: `resizer ${axis}` });
  bar.addEventListener('pointerdown', (e) => {
    const start = axis === 'x' ? e.clientX : e.clientY;
    const size = get();
    bar.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => set(axis === 'x' ? size + m.clientX - start : size - (m.clientY - start));
    bar.addEventListener('pointermove', move);
    bar.addEventListener('lostpointercapture', () => { bar.removeEventListener('pointermove', move); done(); }, { once: true });
    e.preventDefault();
  });
  return bar;
}

export function debounce(ms: number, f: () => void): () => void {
  let t = 0;
  return () => { clearTimeout(t); t = window.setTimeout(f, ms); };
}

export async function copy(text: string) {
  // The clipboard API does not exist on plain http from another machine.
  if (navigator.clipboard) await navigator.clipboard.writeText(text);
  else {
    const area = h('textarea', { value: text, style: 'position:fixed;opacity:0' });
    (document.querySelector('dialog[open]') ?? document.body).append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast('Copiado');
}
