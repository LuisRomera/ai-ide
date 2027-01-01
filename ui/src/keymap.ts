import { available, Command, commands, keysOf, pressed, showKey, twice, writes } from './commands';
import { h } from './dom';
import { keysInUse } from './editorkeys';

/** The page of the settings where every shortcut can be changed. `chosen` holds only those that are not the original. */
export function keymapPage(chosen: Record<string, string>): HTMLElement {
  const search = h('input', { type: 'search', placeholder: 'Buscar una acción o un atajo', 'aria-label': 'Buscar atajo', oninput: () => { byKey = ''; fill(); } });
  const which = h('select', { 'aria-label': 'Cuáles se ven', onchange: () => fill() },
    h('option', { value: '' }, 'Todos'), h('option', { value: 'set' }, 'Con atajo'), h('option', { value: 'free' }, 'Sin atajo'), h('option', { value: 'changed' }, 'Cambiados'), h('option', { value: 'clash' }, 'Repetidos'));
  const list = h('div', { class: 'keymap' });
  const note = h('p', { class: 'muted', role: 'status' });
  let byKey = '';
  let stop = () => {};

  /** Waits for a key and hands it over. Esc leaves it as it was, and so does going elsewhere. */
  function record(button: HTMLButtonElement, done: (key: string) => void, typing: boolean) {
    stop();
    const before = button.textContent;
    const taps = twice();
    button.textContent = 'Pulsa las teclas…';
    button.classList.add('recording');
    const end = () => { removeEventListener('keydown', down, true); removeEventListener('keyup', up, true); button.removeEventListener('blur', end); button.textContent = before; button.classList.remove('recording'); stop = () => {}; };
    const accept = (key: string) => { end(); done(key); };
    const down = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      taps.down(e);
      if (e.key === 'Escape') return end();
      const key = pressed(e);
      if (!key || e.getModifierState('AltGraph')) return;
      // Where one writes, a key by itself has to keep writing or moving the cursor.
      if (!typing && (writes(e) || (!/\+|^F\d+$/.test(key)))) { button.textContent = 'Añade Ctrl, Alt o Mayús…'; return; }
      accept(key);
    };
    const up = (e: KeyboardEvent) => { const key = taps.up(e); if (key) accept(key); };
    addEventListener('keydown', down, true);
    addEventListener('keyup', up, true);
    button.addEventListener('blur', end);
    button.focus();
    stop = end;
  }

  const set = (c: Command, keys: string[]) => {
    const now = keys.join(' ');
    if (now === (c.key ?? '')) delete chosen[c.id]; else chosen[c.id] = now;
  };
  /** The IDE has several that share a key because only one applies each time; those it brings are fine. */
  const clashes = (c: Command, key: string, use: Map<string, Command[]>) => use.get(key)!.filter((x) => x !== c && !(x.local && c.local) && (chosen[x.id] !== undefined || chosen[c.id] !== undefined));

  const row = (c: Command, use: Map<string, Command[]>) => {
    const keys = keysOf(c, chosen);
    const others = [...new Set(keys.flatMap((k) => clashes(c, k, use)))];
    const add = h('button', { type: 'button', title: `Añadir un atajo a «${c.name}»`, 'aria-label': `Añadir un atajo a «${c.name}»`, onclick: () => record(add, (key) => { set(c, [...keys.filter((k) => k !== key), key]); fill(); }, !!c.local) }, keys.length ? '+' : 'Poner atajo');
    return h('div', { class: 'key-row', 'data-id': c.id }, h('span', { class: 'name' }, c.name, others.length ? h('span', { class: 'clash' }, 'También en: ', ...others.flatMap((x) => [
      `${x.name} `, h('button', { type: 'button', class: 'link', onclick: () => { set(x, keysOf(x, chosen).filter((k) => !keys.includes(k))); fill(); } }, 'quitárselo'), ' '])) : null),
    ...keys.map((k) => {
      const b: HTMLButtonElement = h('button', { type: 'button', class: 'key', title: 'Haz clic para cambiarlo', onclick: () => record(b, (key) => { set(c, [...new Set(keys.map((x) => (x === k ? key : x)))]); fill(); }, !!c.local) }, showKey(k));
      return h('span', { class: 'key-chip' }, b, h('button', { type: 'button', title: 'Quitar este atajo', 'aria-label': `Quitar ${showKey(k)}`, onclick: () => { set(c, keys.filter((x) => x !== k)); fill(); } }, '×'));
    }), add, chosen[c.id] !== undefined ? h('button', { type: 'button', title: 'Volver al que trae el IDE', onclick: () => { delete chosen[c.id]; fill(); } }, 'Original') : null);
  };

  const fill = () => {
    stop();
    const use = keysInUse(chosen);
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = commands().filter((c) => {
      const keys = keysOf(c, chosen);
      if (byKey) return keys.includes(byKey);
      const text = `${c.name} ${c.group} ${keys.map(showKey).join(' ')}`.toLowerCase();
      if (!words.every((w) => text.includes(w))) return false;
      switch (which.value) {
        case 'set': return keys.length > 0;
        case 'free': return !keys.length;
        case 'changed': return chosen[c.id] !== undefined;
        case 'clash': return keys.some((k) => clashes(c, k, use).length);
        default: return true;
      }
    });
    const groups = [...new Set(shown.map((c) => c.group!))];
    const at = list.scrollTop;
    list.replaceChildren(...groups.flatMap((g) => [h('h3', {}, g), ...shown.filter((c) => c.group === g).map((c) => row(c, use))]));
    list.scrollTop = at;
    reset.disabled = !Object.keys(chosen).length;
    note.textContent = byKey ? `${showKey(byKey)}: ${shown.length ? 'lo usa' : 'está libre'}` : shown.length ? '' : 'No hay ninguno así.';
  };
  const find: HTMLButtonElement = h('button', { type: 'button', onclick: () => record(find, (key) => { byKey = key; search.value = ''; which.value = ''; fill(); }, true) }, 'Buscar por tecla');
  const reset = h('button', { type: 'button', onclick: () => { for (const id of Object.keys(chosen)) delete chosen[id]; fill(); } }, 'Restaurar todos');
  fill();
  return h('div', { class: 'keymap-page' }, h('div', { class: 'keymap-tools' }, search, find, which, reset),
    h('p', { class: 'muted' }, 'Haz clic en un atajo para cambiarlo o en + para añadir otro. También vale pulsar Mayús, Ctrl o Alt dos veces. El navegador se reserva Ctrl+W, Ctrl+T y Ctrl+N; en la app de escritorio funcionan todos. En un terminal, Ctrl o Alt con una letra son del terminal.'),
    note, list);
}

/** Those that have a shortcut now, by group. */
export const keymapText = () => {
  const own = commands().filter((c) => keysOf(c).length && (available(c) || c.when || c.local));
  return [...new Set(own.map((c) => c.group!))].map((g) => [g, own.filter((c) => c.group === g).map((c) => [c.name, keysOf(c).map(showKey)] as const)] as const);
};
