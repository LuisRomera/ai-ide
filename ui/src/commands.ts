import { attempt, MenuItem } from './dom';
import { prefs } from './prefs';

export interface Command {
  id: string;
  name: string;
  /** Default shortcut, such as `Ctrl+Shift+F`. Ctrl is Cmd on a Mac. */
  key?: string;
  run: () => unknown;
  /** Without it, always available. Two commands can share a key if only one applies. */
  when?: () => boolean;
  /** The browser does it by itself when its default shortcut is pressed. */
  native?: () => boolean;
  /** For options that are on or off. */
  checked?: () => boolean;
}

const all = new Map<string, Command>();
export const register = (...list: Command[]) => list.forEach((c) => all.set(c.id, c));
export const commands = () => [...all.values()];
export const available = (c: Command) => !c.when || c.when();
export const keyOf = (c: Command) => prefs.keys[c.id] ?? c.key ?? '';

export function execute(id: string) {
  const c = all.get(id)!;
  if (available(c)) attempt(c.run);
}

const mac = /Mac/.test(navigator.platform);
const NAMES: Record<string, string> = {
  Shift: 'Mayús', Enter: 'Intro', Escape: 'Esc', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Delete: 'Supr', Insert: 'Insert',
  Space: 'Espacio', Slash: '/', Backslash: '\\', BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Comma: ',', Period: '.', Home: 'Inicio', End: 'Fin',
};
export const showKey = (key: string) => key.split('+').map((k) => (mac && k === 'Ctrl' ? '⌘' : NAMES[k] ?? k)).join('+');

/** Names a key press by position on the keyboard, except letters, which follow the layout. */
export function pressed(e: KeyboardEvent): string {
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'Dead'].includes(e.key)) return '';
  const letter = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : /^Key([A-Z])$/.exec(e.code)?.[1];
  const key = letter ?? /^Digit(\d)$/.exec(e.code)?.[1] ?? e.code.replace(/^Numpad/, 'Num');
  return [(e.ctrlKey || e.metaKey) && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key].filter(Boolean).join('+');
}

export function handleKey(e: KeyboardEvent) {
  // AltGr types characters on many layouts; it must not run commands.
  if (document.querySelector('dialog[open]') || e.getModifierState('AltGraph')) return;
  const key = pressed(e);
  if (!key || (!/Ctrl|Alt/.test(key) && !/F\d/.test(key))) return;
  // A web page may have shortcuts of its own; only the function keys, which control the debugger, are the IDE's.
  if ((e.target as HTMLElement).closest?.('.web-keys') && !/^Alt\+F\d+$|^(Alt\+|Shift\+)*F(7|8|9|10)$|^Ctrl\+F(2|4|8)$|^F11$/.test(key)) return;
  // Ctrl+letter and Alt+letter belong to the shell.
  if ((e.target as HTMLElement).closest?.('.term-body') && /^(Ctrl|Alt)\+([A-Z]|Arrow\w+)$/.test(key)) return;
  const c = commands().find((x) => keyOf(x) === key && available(x));
  if (!c) return;
  e.stopPropagation();
  if (key === c.key && c.native?.()) return;
  e.preventDefault();
  attempt(c.run);
}

/** A menu entry for a command; `-` is a separator. */
export function item(id: string): MenuItem | null {
  if (id === '-') return null;
  const c = all.get(id);
  if (!c) throw new Error(`Unknown command ${id}`);
  return { label: c.name, key: showKey(keyOf(c)), run: c.run, disabled: !available(c), checked: c.checked?.() };
}
export const items = (ids: string) => ids.split(/\s+/).filter(Boolean).map(item);
