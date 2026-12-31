import './style.css';
import { basename, dirname } from './api';
import { attempt, h, icon, iconButton, menu } from './dom';
import { innerOf, offerShell, projectWindow } from './windows';

/** The projects open in this window. Each one keeps running in its frame while another is shown. */
interface Tab { /** Empty while a project is being chosen. */ root: string; frame: HTMLIFrameElement | null; el: HTMLElement }

const KEY = 'ai-ide.projects';
const tabs: Tab[] = [];
let current: Tab | null = null;
const strip = h('div', { class: 'projects-tabs', role: 'tablist', 'aria-label': 'Proyectos' });
const bar = h('div', { class: 'projects' }, strip, iconButton('plus', 'Abrir otro proyecto', () => activate(tabs.find((t) => !t.root) ?? add(''))));
const frames = h('div', { class: 'projects-frames' });

const slashes = (root: string) => root.replaceAll('\\', '/').replace(/(.)\/$/, '$1');
function label(t: Tab) {
  if (!t.root) return 'Nuevo';
  const path = slashes(t.root);
  const name = basename(path) || path;
  return tabs.some((x) => x !== t && x.root && basename(slashes(x.root)) === name) ? `${name} (${basename(dirname(path))})` : name;
}

function draw() {
  // With nothing open there is nothing to switch.
  bar.hidden = tabs.length === 1 && !tabs[0].root;
  for (const t of tabs) {
    const name = label(t);
    t.el.querySelector('.name')!.textContent = name;
    t.el.title = t.root;
    t.el.classList.toggle('active', t === current);
    t.el.setAttribute('aria-selected', String(t === current));
    t.el.querySelector('.icon-button')!.setAttribute('aria-label', `Cerrar ${name}`);
    if (t.frame) t.frame.title = name;
  }
  document.title = current?.root ? `${label(current)} – AI IDE` : 'AI IDE';
  history.replaceState(null, '', current?.root ? `#${encodeURI(current.root)}` : location.pathname);
  sessionStorage.setItem(KEY, JSON.stringify({ roots: tabs.map((t) => t.root).filter(Boolean), active: current?.root }));
}

function add(root: string, at = tabs.length): Tab {
  const el = h('div', {
    class: 'project-tab', role: 'tab', tabindex: '0', draggable: 'true',
    onclick: () => activate(t),
    onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(t); } },
    onauxclick: (e: MouseEvent) => { if (e.button === 1) attempt(() => close(t)); },
    onmousedown: (e: MouseEvent) => { if (e.button === 1) e.preventDefault(); }, // no scrolling mark
    oncontextmenu: (e: MouseEvent) => {
      e.preventDefault();
      menu(e.clientX, e.clientY, [
        { label: 'Cerrar', run: () => close(t) },
        { label: 'Cerrar los demás', disabled: tabs.length < 2, run: async () => { for (const x of [...tabs]) if (x !== t) await close(x); } },
        ...(t.root ? [null, { label: 'Pasar a una ventana nueva', run: async () => { projectWindow(t.root); if (tabs.length > 1) await close(t); } }] : []),
      ]);
    },
    ondragstart: (e: DragEvent) => { dragged = t; e.dataTransfer!.effectAllowed = 'move'; },
    ondragend: () => { dragged = null; },
    ondragover: (e: DragEvent) => {
      if (!dragged) return;
      e.preventDefault();
      if (dragged === t) return;
      const box = el.getBoundingClientRect();
      const after = e.clientX > box.left + box.width / 2;
      tabs.splice(tabs.indexOf(dragged), 1);
      tabs.splice(tabs.indexOf(t) + Number(after), 0, dragged);
      strip.replaceChildren(...tabs.map((x) => x.el));
      draw();
    },
  }, icon('folder'), h('span', { class: 'name' }), iconButton('close', 'Cerrar', (e) => { e.stopPropagation(); attempt(() => close(t)); }));
  const t: Tab = { root, frame: null, el };
  tabs.splice(at, 0, t);
  strip.replaceChildren(...tabs.map((x) => x.el));
  return t;
}
let dragged: Tab | null = null;

function load(t: Tab) {
  t.frame?.remove();
  t.frame = h('iframe', { src: `/?ide#${encodeURI(t.root)}` });
  frames.append(t.frame);
}

function activate(t: Tab) {
  if (!t.frame) load(t);
  current = t;
  // Out of sight, but with its size: editors and terminals would adapt to having none.
  for (const x of tabs) x.frame?.classList.toggle('away', x !== t);
  t.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  draw();
  t.frame!.contentWindow?.focus();
}

async function close(t: Tab) {
  const inner = innerOf(t.frame?.contentWindow ?? null);
  if (inner && !(await inner.leave())) return activate(t);
  const at = tabs.indexOf(t);
  if (at < 0) return;
  tabs.splice(at, 1);
  t.el.remove();
  t.frame?.remove();
  if (t === current || !tabs.length) activate(tabs[at] ?? tabs[at - 1] ?? add('')); else draw();
}

const tabOf = (w: Window) => tabs.find((t) => t.frame?.contentWindow === w);
function open(root: string, from?: Tab) {
  const there = tabs.find((t) => t.root === root);
  if (there && there !== from) {
    if (from && !from.root) void close(from);
    return activate(there);
  }
  // The page to choose a project becomes that project.
  if (from && !from.root) { from.root = root; load(from); return activate(from); }
  activate(add(root, from ? tabs.indexOf(from) + 1 : undefined));
}

offerShell({
  open: (root, from) => open(root, tabOf(from)),
  close: (from) => { const t = tabOf(from); if (t) attempt(() => close(t)); },
  ready: (from, root) => { const t = tabOf(from); if (t) { t.root = root; draw(); if (t === current) from.focus(); } },
  step: (by) => { if (current) activate(tabs[(tabs.indexOf(current) + by + tabs.length) % tabs.length]); },
});
window.addEventListener('hashchange', () => { const root = decodeURI(location.hash.slice(1)); if (root) open(root); });
// The keyboard is for the project, also after using the menu of a tab.
document.addEventListener('menu-closed', () => setTimeout(() => current?.frame?.contentWindow?.focus()));
window.addEventListener('focus', () => { if (document.activeElement === document.body) current?.frame?.contentWindow?.focus(); });

// The theme, before any project has loaded and sets it.
try {
  const chosen = JSON.parse(localStorage.getItem('ai-ide.prefs') ?? '{}').theme ?? 'dark';
  document.documentElement.dataset.theme = chosen === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : chosen;
} catch { /* the usual one */ }

document.getElementById('app')!.replaceChildren(h('div', { class: 'shell' }, bar, frames));
// A window opened from another starts with a copy of its storage.
if (new URLSearchParams(location.search).has('new')) sessionStorage.removeItem(KEY);
let saved: { roots?: string[]; active?: string } = {};
try { saved = JSON.parse(sessionStorage.getItem(KEY) ?? '{}'); } catch { /* start afresh */ }
for (const root of saved.roots ?? []) add(root);
// The others load when they are first shown.
const wanted = decodeURI(location.hash.slice(1)) || saved.active || '';
history.replaceState(null, '', `/${location.hash}`);
if (wanted) open(wanted); else activate(tabs[0] ?? add(''));
