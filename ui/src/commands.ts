import { attempt, iconButton, MenuItem } from './dom';
import { onPrefs, prefs } from './prefs';

export interface Command {
  id: string;
  name: string;
  /** Where the list of shortcuts shows it; the one given to `register`. */
  group?: string;
  /** Default shortcuts, separated by spaces, such as `Ctrl+Shift+F F3`. Ctrl is Cmd on a Mac. `Shift+Shift` is that key twice. */
  key?: string;
  run: () => unknown;
  /** Without it, always available. Two commands can share a key if only one applies. */
  when?: () => boolean;
  /** The browser does it by itself when its default shortcut is pressed. */
  native?: () => boolean;
  /** For options that are on or off. */
  checked?: () => boolean;
  /** It acts on the editor with the focus, also on one inside a dialog. */
  inDialogs?: boolean;
  /** The editor does it by itself while its shortcut is the default one. */
  builtIn?: boolean;
  /** What has the focus looks for this key itself, with `keyIs`; it cannot be run from elsewhere. */
  local?: boolean;
}

const all = new Map<string, Command>();
export function register(group: string, ...list: Command[]) {
  list.forEach((c) => all.set(c.id, { group, ...c }));
  index = null;
}
export const commands = () => [...all.values()];
export const command = (id: string) => all.get(id)!;
export const available = (c: Command) => !c.when || c.when();
const split = (keys: string) => keys.split(' ').filter(Boolean);
export const keysOf = (c: Command, chosen = prefs.keys) => split(chosen[c.id] ?? c.key ?? '');
/** The first shortcut, which is the one shown. */
export const keyOf = (c: Command) => keysOf(c)[0] ?? '';
export const keyText = (id: string) => showKey(keyOf(command(id)));

export function execute(id: string) {
  const c = all.get(id)!;
  if (available(c)) attempt(c.run);
}

// ---------- Names of the keys ----------

const mac = /Mac/.test(navigator.platform);
const NAMES: Record<string, string> = {
  Shift: 'Mayús', Enter: 'Intro', Escape: 'Esc', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Delete: 'Supr', Insert: 'Insert',
  Space: 'Espacio', Slash: '/', Backslash: '\\', BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Comma: ',', Period: '.', Semicolon: ';', Quote: "'", Backquote: '`',
  IntlBackslash: '<', Home: 'Inicio', End: 'Fin', PageUp: 'Re Pág', PageDown: 'Av Pág', Backspace: 'Retroceso', Tab: 'Tab', ContextMenu: 'Menú', Control: '⌃',
  NumDivide: 'Num /', NumMultiply: 'Num *', NumAdd: 'Num +', NumSubtract: 'Num -', NumDecimal: 'Num .',
};
const SIGN = /^(Slash|Backslash|Bracket\w+|Minus|Equal|Comma|Period|Semicolon|Quote|Backquote|IntlBackslash|IntlRo)$/;
// Browsers do not tell the layout of the keyboard over plain http, so the signs are learnt as they are pressed.
const LAYOUT = 'ai-ide.keyboard';
const layout: Record<string, string> = (() => { try { return JSON.parse(localStorage.getItem(LAYOUT) ?? '{}'); } catch { return {}; } })();
function learn(e: KeyboardEvent) {
  if (e.key.length !== 1 || e.shiftKey || e.altKey || !SIGN.test(e.code) || layout[e.code] === e.key) return;
  layout[e.code] = e.key;
  localStorage.setItem(LAYOUT, JSON.stringify(layout));
}
const nameOf = (k: string) => (mac && k === 'Ctrl' ? '⌘' : layout[k] ?? NAMES[k] ?? k.replace(/^Num(\d)$/, 'Num $1'));
export function showKey(key: string) {
  const [a, b] = key.split('+');
  return a && a === b ? `${nameOf(a)} ${nameOf(a)}` : key.split('+').map(nameOf).join('+');
}

/** Names a key press by position on the keyboard, except letters, which follow the layout. */
export function pressed(e: KeyboardEvent): string {
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'Process', 'Unidentified'].includes(e.key) || (e.key === 'Dead' && !e.ctrlKey && !e.metaKey && !e.altKey)) return '';
  const letter = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : /^Key([A-Z])$/.exec(e.code)?.[1];
  // Without NumLock, the keys of the number pad are arrows, Supr and so on.
  const pad = e.code.startsWith('Numpad') && e.key.length > 1 ? e.key : undefined;
  const key = letter ?? pad ?? /^Digit(\d)$/.exec(e.code)?.[1] ?? (e.code.replace(/^Numpad/, 'Num') || e.key);
  return [(e.ctrlKey || e.metaKey) && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key].filter(Boolean).join('+');
}

/** Tells when Shift, Ctrl or Alt is pressed twice by itself, as `Shift+Shift`. */
export function twice() {
  let last = '';
  let at = 0;
  return {
    clear: () => { last = ''; },
    down: (e: KeyboardEvent) => { if (e.key !== last) last = ''; },
    up: (e: KeyboardEvent) => {
      const again = e.key === last && e.timeStamp - at < 350;
      last = again || !['Shift', 'Control', 'Alt'].includes(e.key) ? '' : e.key;
      at = e.timeStamp;
      const name = e.key === 'Control' ? 'Ctrl' : e.key;
      return again ? `${name}+${name}` : '';
    },
  };
}
/** Pressing it writes something, so it cannot be a shortcut where one can type. */
export const writes = (e: KeyboardEvent) => e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;

// ---------- Running them ----------

/** The commands of each key, those the user gave it first. */
let index: Map<string, Command[]> | null = null;
onPrefs.push(() => { index = null; });
function findKey(key: string): Command[] {
  if (!index) {
    index = new Map();
    const changed = (c: Command) => prefs.keys[c.id] !== undefined;
    for (const c of [...commands().filter(changed), ...commands().filter((c) => !changed(c) && !c.builtIn)]) {
      if (!c.local) for (const k of keysOf(c)) index.set(k, [...(index.get(k) ?? []), c]);
    }
  }
  return index.get(key) ?? [];
}
/** Whether the key pressed is the one of a command that is handled where the focus is. */
export const keyIs = (e: KeyboardEvent, id: string) => keysOf(command(id)).includes(pressed(e));

function press(e: KeyboardEvent, key: string) {
  const target = e.target as HTMLElement;
  // Global shortcuts must not act behind a dialog.
  const dialog = !!document.querySelector('dialog[open]');
  // Ctrl+letter and Alt+letter belong to the shell.
  if (target.closest?.('.term-body') && /^(Ctrl|Alt)\+([A-Z]|Arrow\w+)$/.test(key)) return;
  const c = findKey(key).find((x) => (!dialog || x.inDialogs) && available(x));
  if (!c) {
    // What the browser does by itself with a key that the user took away.
    const was = commands().find((x) => x.native && prefs.keys[x.id] !== undefined && split(x.key ?? '').includes(key));
    if (was && target.closest?.('.monaco-editor, .tree')) { e.preventDefault(); e.stopPropagation(); }
    return;
  }
  // A web page may have shortcuts of its own; only the function keys, which control the debugger, are the IDE's.
  if (target.closest?.('.web-keys') && !split(c.key ?? '').some((k) => /^Alt\+F\d+$|^(Alt\+|Shift\+)*F(7|8|9|10)$|^Ctrl\+F(2|4|8)$|^F11$|^Shift\+Shift$/.test(k))) return;
  if (c.native?.() && split(c.key ?? '').includes(key)) {
    // The terminal would keep it for the shell, and the browser would not get it.
    if (/^F\d+$/.test(key) && target.closest?.('.term-body')) e.stopPropagation();
    return;
  }
  e.stopPropagation();
  e.preventDefault();
  attempt(c.run);
}

export function listenKeys() {
  const taps = twice();
  window.addEventListener('keydown', (e) => {
    taps.down(e);
    learn(e);
    // AltGr types characters on many layouts; it must not run commands.
    if (e.getModifierState('AltGraph') || writes(e)) return;
    const key = pressed(e);
    if (key) press(e, key);
  }, true);
  window.addEventListener('keyup', (e) => { const key = taps.up(e); if (key) press(e, key); }, true);
  window.addEventListener('pointerdown', taps.clear, true);
}

/** Places with several lines to write, where Enter does not accept but the command `submit` does. */
const submitters = new Map<HTMLElement, () => unknown>();
export function onSubmit(el: HTMLElement, run: () => unknown) {
  submitters.set(el, run);
  return () => submitters.delete(el);
}
export const submitter = () => [...submitters].find(([el]) => el.contains(document.activeElement))?.[1];

// ---------- Showing them ----------

const tips = new Map<HTMLElement, () => void>();
onPrefs.push(() => tips.forEach((f, el) => (el.isConnected ? f() : tips.delete(el))));
/** Gives an element a hint with the shortcut of a command, which the user can change. */
export function tip<T extends HTMLElement>(el: T, label: string, id: string): T {
  const write = () => {
    const c = all.get(id);
    const key = c && keyOf(c);
    el.title = key ? `${label} (${showKey(key)})` : label;
    el.setAttribute('aria-label', label);
  };
  write();
  // Not in the page yet, and its command may not be registered either.
  setTimeout(() => { write(); tips.set(el, write); });
  return el;
}
export const commandButton = (icon: string, label: string, id: string, onclick: () => void = () => execute(id)) => tip(iconButton(icon, label, onclick), label, id);

/** A menu entry for a command; `-` is a separator. */
export function item(id: string): MenuItem | null {
  if (id === '-') return null;
  const c = all.get(id);
  if (!c) throw new Error(`Unknown command ${id}`);
  return { label: c.name, key: showKey(keyOf(c)), run: c.run, disabled: !available(c), checked: c.checked?.() };
}
export const items = (ids: string) => ids.split(/\s+/).filter(Boolean).map(item);
