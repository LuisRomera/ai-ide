/** The panels around the editor, and the bars with their buttons: each one can go on any side, or be hidden. */
import { Command, commandButton, keyText } from './commands';
import { attempt, h, icon, iconButton, menu, MenuItem, resizer, toast } from './dom';
import { applyPrefs, onPrefs, prefs } from './prefs';
import { activeEditor } from './tabs';
import { solo } from './windows';

export interface Panel {
  /** What only does something when it is clicked has no element. */
  el?: HTMLElement;
  icon: string; label: string; key: string; command: string;
  /** Loads what it shows. */
  open?: () => unknown;
  focus?: () => void;
  run?: () => unknown;
}
/** Where a button can be. Below, its panel opens under the editor. */
export type Place = 'left' | 'leftBottom' | 'right' | 'rightBottom';
type Dock = 'side' | 'bottom' | 'right';
const PLACES: { id: Place; name: string; dock: Dock }[] = [
  { id: 'left', name: 'Izquierda, arriba', dock: 'side' }, { id: 'leftBottom', name: 'Izquierda, abajo', dock: 'bottom' },
  { id: 'right', name: 'Derecha, arriba', dock: 'right' }, { id: 'rightBottom', name: 'Derecha, abajo', dock: 'bottom' },
];
const DOCKS: Dock[] = ['side', 'bottom', 'right'];

const layout = { side: 'project', sideWidth: 270, bottom: '', bottomHeight: 260, right: '', rightWidth: 420, ...stored() };
function stored() { try { return JSON.parse(localStorage.getItem('ai-ide.layout') ?? '{}'); } catch { return {}; } }
if (solo) Object.assign(layout, { side: '', bottom: '', right: '' });
function remember() { if (!solo) localStorage.setItem('ai-ide.layout', JSON.stringify(layout)); }

let panels: Record<string, Panel> = {};
let home: Record<Place, string[]>;
const buttons = new Map<string, HTMLButtonElement>();

const docks: Record<Dock, HTMLElement> = { side: h('aside', { class: 'side' }), bottom: h('section', { class: 'bottom' }), right: h('aside', { class: 'side' }) };
const resizers: Record<Dock, HTMLElement> = {
  side: resizer('x', () => docks.side.offsetWidth, (w) => { layout.sideWidth = Math.max(160, Math.min(w, innerWidth - 300)); arrange(); }, remember),
  right: resizer('x', () => -docks.right.offsetWidth, (w) => { layout.rightWidth = Math.max(280, Math.min(-w, innerWidth - 300)); arrange(); }, remember),
  bottom: resizer('y', () => docks.bottom.offsetHeight, (x) => { layout.bottomHeight = Math.max(90, Math.min(x, innerHeight - 200)); arrange(); }, remember),
};
const group = () => h('div', { class: 'strip-group' });
const groups: Record<Place, HTMLElement> = { left: group(), leftBottom: group(), right: group(), rightBottom: group() };
const more = iconButton('more', 'Botones ocultos', () => hiddenButtons());
const strip = (label: string, side: string, top: Place, below: Place) => h('nav', { class: `strip ${side}`, 'aria-label': label }, groups[top], h('span', { class: 'spacer' }), groups[below]);
const leftStrip = strip('Paneles', 'at-left', 'left', 'leftBottom');
const rightStrip = strip('Paneles de la derecha', 'at-right', 'right', 'rightBottom');
let body: HTMLElement;

/** Puts the editor among the panels. */
export function docksAround(editor: HTMLElement): HTMLElement {
  body = h('div', { class: 'body' }, leftStrip, docks.side, resizers.side, h('div', { class: 'center' }, editor, resizers.bottom, docks.bottom), resizers.right, docks.right, rightStrip);
  settle();
  onPrefs.push(settle);
  return body;
}

export function setPanels(all: Record<string, Panel>, where: Record<Place, string[]>) {
  panels = all;
  home = where;
  for (const [id, p] of Object.entries(all)) {
    const b = commandButton(p.icon, p.label, p.command, p.run ?? (() => show(id, true)));
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); menu(e.clientX, e.clientY, buttonMenu(id)); });
    draggable(id, b);
    buttons.set(id, b);
  }
  for (const s of [leftStrip, rightStrip]) s.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(e.clientX, e.clientY, barMenu()); });
}
export const addBadge = (id: string, badge: HTMLElement) => buttons.get(id)!.append(badge);

// ---------- What is open ----------

const dockOf = (id: string): Dock => { const o = order(); return PLACES.find((p) => o[p.id].includes(id))!.dock; };
export const isOpen = (id: string) => DOCKS.some((d) => layout[d] === id);

function arrange() {
  for (const d of DOCKS) docks[d].hidden = resizers[d].hidden = !layout[d];
  docks.side.style.width = `${layout.sideWidth}px`;
  docks.right.style.width = `${layout.rightWidth}px`;
  docks.bottom.style.height = `${layout.bottomHeight}px`;
  // What is written to an agent is not to be covered by the notices.
  const bar = rightStrip.classList.contains('empty') || !prefs.bars || solo ? 0 : 40;
  document.documentElement.style.setProperty('--right', `${bar + (layout.right && innerWidth > 900 ? layout.rightWidth : 0)}px`);
  for (const [id, p] of Object.entries(panels)) {
    if (!p.el) continue;
    p.el.hidden = !isOpen(id);
    buttons.get(id)!.setAttribute('aria-pressed', String(isOpen(id)));
  }
}
/** Opens a panel, without loading anything. */
export function reveal(id: string) {
  if (isOpen(id)) return;
  layout[dockOf(id)] = id;
  arrange();
  remember();
}
export function show(id: string, toggle = false) {
  if (toggle && isOpen(id)) {
    layout[dockOf(id)] = '';
    arrange();
    remember();
    return activeEditor().focus();
  }
  reveal(id);
  attempt(() => panels[id].open?.());
  panels[id].focus?.();
}
/** A command for each panel, except those that have their own. */
export const panelCommands = (except: string[]): Command[] => Object.entries(panels).filter(([id]) => !except.includes(id)).map(([id, p]) => ({
  id: p.command, name: `Panel ${p.label}`, key: p.key, checked: () => isOpen(id),
  // Beside the editor, the first time it goes to the panel, and hides it when already there.
  run: () => show(id, dockOf(id) === 'bottom' || p.el!.contains(document.activeElement)),
}));
/** Loads what was open the last time. */
export async function loadOpen() { for (const d of DOCKS) await panels[layout[d]]?.open?.(); }

let hidden = { side: 'project', bottom: '', right: '' };
export function hidePanels() {
  if (DOCKS.some((d) => layout[d])) {
    hidden = { side: layout.side, bottom: layout.bottom, right: layout.right };
    Object.assign(layout, { side: '', bottom: '', right: '' });
  } else Object.assign(layout, hidden);
  seat();
  arrange();
  remember();
}

// ---------- Where the buttons are ----------

/** As the user has left them; those that are new since then go where they come. */
function order(): Record<Place, string[]> {
  const saved = prefs.buttons;
  const known = new Set(PLACES.flatMap((p) => saved[p.id] ?? []));
  return Object.fromEntries(PLACES.map(({ id }) => [id, [...(saved[id] ?? []).filter((b) => panels[b]), ...home[id].filter((b) => !known.has(b))]])) as Record<Place, string[]>;
}
const isHidden = (id: string) => !!prefs.buttons.hidden?.includes(id);
const hiddenOnes = () => { const o = order(); return PLACES.flatMap((p) => o[p.id]).filter(isHidden); };
const visible = (place: Place) => order()[place].filter((id) => !isHidden(id));

/** Each open panel, in the place where its button is now. */
function seat() {
  const moved: string[] = [];
  for (const d of DOCKS) {
    const id = layout[d];
    if (!id || (panels[id]?.el && dockOf(id) === d)) continue;
    layout[d] = '';
    if (panels[id]?.el) moved.push(id);
  }
  for (const id of moved) layout[dockOf(id)] = id;
}
let settled = '';
function settle() {
  const now = order();
  const key = JSON.stringify([now, prefs.buttons.hidden, prefs.bars]);
  if (key === settled) return;
  settled = key;
  for (const p of PLACES) {
    groups[p.id].replaceChildren(...now[p.id].map((id) => buttons.get(id)!));
    for (const id of now[p.id]) {
      buttons.get(id)!.hidden = isHidden(id);
      const el = panels[id].el;
      if (el && el.parentElement !== docks[p.dock]) docks[p.dock].append(el);
    }
  }
  const [left, right] = [visible('left').length + visible('leftBottom').length, visible('right').length + visible('rightBottom').length];
  leftStrip.classList.toggle('empty', !left && !!right);
  rightStrip.classList.toggle('empty', !right);
  groups[left || !right ? 'left' : 'right'].after(more);
  more.hidden = !hiddenOnes().length;
  body.classList.toggle('bare', !prefs.bars);
  seat();
  arrange();
  remember();
}

function place(id: string, where: Place, before?: string) {
  const o = order();
  for (const p of PLACES) o[p.id] = o[p.id].filter((x) => x !== id);
  const at = before ? o[where].indexOf(before) : -1;
  o[where].splice(at < 0 ? o[where].length : at, 0, id);
  applyPrefs({ buttons: { ...o, hidden: prefs.buttons.hidden } });
}
function setHidden(id: string, hide: boolean) {
  applyPrefs({ buttons: { ...prefs.buttons, hidden: [...(prefs.buttons.hidden ?? []).filter((x) => x !== id), ...(hide ? [id] : [])] } });
}
export function toggleBars() {
  applyPrefs({ bars: !prefs.bars });
  if (!prefs.bars) toast('Las barras de botones se recuperan en Ver, Paneles.');
}

function buttonMenu(id: string): (MenuItem | null)[] {
  const here = PLACES.find((p) => order()[p.id].includes(id))!.id;
  const near = visible(here);
  const at = near.indexOf(id);
  return [
    { label: 'Ocultar este botón', run: () => setHidden(id, true) },
    { label: 'Llevar a', sub: () => PLACES.map((p) => ({ label: p.name, checked: p.id === here, run: () => { if (p.id !== here) place(id, p.id); } })) },
    { label: 'Más arriba', disabled: at <= 0, run: () => place(id, here, near[at - 1]) },
    { label: 'Más abajo', disabled: at === near.length - 1, run: () => place(id, here, near[at + 2]) },
    null, ...barMenu(),
  ];
}

/** The hidden buttons, to bring them back. It stays open while there are more. */
function hiddenMenu(x: number, y: number, at = 0) {
  const ids = hiddenOnes();
  if (!ids.length) return;
  menu(x, y, ids.map((id, i) => ({ label: panels[id].label, key: keyText(panels[id].command), run: () => { setHidden(id, false); hiddenMenu(x, y, i); } })));
  if (at) document.querySelectorAll<HTMLElement>('.menu button')[Math.min(at, ids.length - 1)]?.focus();
}
export function hiddenButtons() {
  if (!hiddenOnes().length) return toast('No hay botones ocultos.');
  const r = more.getBoundingClientRect();
  if (r.width) hiddenMenu(r.left < innerWidth / 2 ? r.right + 4 : r.left - 4, r.top); else hiddenMenu(60, 80);
}
/** What concerns all the buttons. */
export const barMenu = (): MenuItem[] => [
  ...(hiddenOnes().length ? [{ label: 'Botones ocultos', sub: () => hiddenOnes().map((id) => ({ label: panels[id].label, key: keyText(panels[id].command), run: () => setHidden(id, false) })) }] : []),
  { label: 'Barras de botones', checked: prefs.bars, run: toggleBars },
  { label: 'Dejar los botones como venían', disabled: prefs.bars && !Object.keys(prefs.buttons).length, run: () => applyPrefs({ buttons: {}, bars: true }) },
];

// ---------- Moving them with the mouse ----------

/** The place that is under the pointer, and the button that would be next. */
function spot(x: number, y: number, id: string): { where: Place; before?: string } | null {
  for (const [el, top, below] of [[leftStrip, 'left', 'leftBottom'], [rightStrip, 'right', 'rightBottom']] as const) {
    const r = el.getBoundingClientRect();
    if (x < r.left - 30 || x > r.right + 30 || y < r.top || y > r.bottom) continue;
    const boxes = (p: Place) => visible(p).filter((b) => b !== id).map((b) => ({ id: b, box: buttons.get(b)!.getBoundingClientRect() }));
    const [above, under] = [boxes(top), boxes(below)];
    const inTop = y < ((above.at(-1)?.box.bottom ?? r.top) + (under[0]?.box.top ?? r.bottom)) / 2;
    return { where: inTop ? top : below, before: (inTop ? above : under).find((b) => y < b.box.top + b.box.height / 2)?.id };
  }
  return null;
}
// With pointer events, as Firefox does not let drag a button.
function draggable(id: string, b: HTMLButtonElement) {
  b.addEventListener('pointerdown', (e) => {
    if (e.button || e.pointerType === 'touch') return;
    const ghost = h('div', { class: 'strip-ghost' }, icon(panels[id].icon));
    const mark = h('div', { class: 'strip-mark' });
    let moving = false;
    let at: ReturnType<typeof spot> = null;
    const move = (m: PointerEvent) => {
      if (!moving) {
        if (Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 6) return;
        moving = true;
        document.body.classList.add('moving-button');
        document.body.append(ghost);
        b.classList.add('moved');
      }
      ghost.style.translate = `${m.clientX - 15}px ${m.clientY - 15}px`;
      at = spot(m.clientX, m.clientY, id);
      if (at) groups[at.where].insertBefore(mark, at.before ? buttons.get(at.before)! : null); else mark.remove();
    };
    const end = (drop: boolean) => {
      b.removeEventListener('pointermove', move);
      b.removeEventListener('pointerup', up);
      b.removeEventListener('lostpointercapture', cancel);
      window.removeEventListener('keydown', escape, true);
      if (!moving) return;
      ghost.remove();
      mark.remove();
      b.classList.remove('moved');
      document.body.classList.remove('moving-button');
      // Letting it go is not a click.
      const quiet = (c: Event) => { c.stopImmediatePropagation(); c.preventDefault(); };
      window.addEventListener('click', quiet, { capture: true, once: true });
      const loud = () => setTimeout(() => window.removeEventListener('click', quiet, true));
      if (drop) loud(); else window.addEventListener('pointerup', loud, { capture: true, once: true });
      if (drop && at) place(id, at.where, at.before);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const escape = (k: KeyboardEvent) => { if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); end(false); } };
    b.setPointerCapture(e.pointerId);
    b.addEventListener('pointermove', move);
    b.addEventListener('pointerup', up);
    b.addEventListener('lostpointercapture', cancel);
    window.addEventListener('keydown', escape, true);
  });
}
