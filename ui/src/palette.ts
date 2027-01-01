import { api, basename, dirname } from './api';
import { attempt, fileIcon, h, icon } from './dom';
import { available, Command, commands, keyOf, showKey } from './commands';
import { uriOf } from './docs';
import { openBeside, openFile, recentPaths } from './tabs';
import { symbols } from './usages';

type Item = { score: number; el: () => HTMLElement; run: () => unknown; /** Set for files, which can also open in the other half. */ path?: string };

/** Scores a subsequence match; higher is better, null is no match. */
export function fuzzy(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const name = t.lastIndexOf('/') + 1;
  const whole = t.indexOf(q, name);
  if (whole >= 0) return 1000 - (whole - name) * 5 - (t.length - q.length) * 0.5 + (whole === name ? 200 : 0);
  let score = 0;
  let last = -1;
  for (const c of q) {
    const at = t.indexOf(c, last + 1);
    if (at < 0) return null;
    const start = at === 0 || /[/_\-. ]/.test(t[at - 1]) || (text[at] !== t[at] && text[at - 1] === t[at - 1]);
    score += (at === last + 1 ? 8 : 0) + (start ? 10 : 0) + (at >= name ? 5 : 0) - Math.min(at - last, 10) * 0.3;
    last = at;
  }
  return score - t.length * 0.1;
}

let open = false;

export function palette(mode: 'all' | 'actions' | 'recent' | 'files' | 'symbols', beside?: 'row' | 'column') {
  if (open) return;
  open = true;
  // Decided now: opening this box takes the focus from the editor.
  const actions = commands().filter((c) => !c.local && (available(c) || c.when));
  let files: string[] = [];
  let items: Item[] = [];
  let at = 0;
  const input = h('input', {
    placeholder: { all: 'Buscar archivos y acciones', actions: 'Buscar acciones', recent: 'Archivos recientes', files: beside === 'column' ? 'Abrir un archivo abajo' : beside ? 'Abrir un archivo a la derecha' : 'Ir a un archivo', symbols: 'Ir a una clase, función o símbolo' }[mode],
    'aria-label': 'Buscar', spellcheck: 'false', autocomplete: 'off',
  });
  const list = h('div', { class: 'palette-list', role: 'listbox' });
  const el = h('dialog', { class: 'palette', onclose: () => { open = false; el.remove(); } }, input, list);

  const fileItem = (path: string, score: number): Item => ({
    score, path, run: () => (beside ? openBeside(uriOf(path), beside) : openFile(path)),
    el: () => h('div', {}, fileIcon(path), h('span', { class: 'name' }, basename(path)), h('span', { class: 'dir' }, dirname(path))),
  });
  const actionItem = (a: Command, score: number): Item => ({
    score, run: a.run, el: () => h('div', {}, h('span', { class: 'name' }, a.name), keyOf(a) ? h('kbd', {}, showKey(keyOf(a))) : null),
  });

  const highlight = () => {
    [...list.children].forEach((c, i) => c.setAttribute('aria-selected', String(i === at)));
    list.children[at]?.scrollIntoView({ block: 'nearest' });
  };
  const choose = (i: number, side = false) => {
    const item = items[i];
    if (!item) return;
    el.close();
    attempt(side && item.path ? () => openBeside(uriOf(item.path!), 'row') : item.run);
  };
  /** Classes and functions arrive later, from the language server. */
  let asked = 0;
  const askSymbols = async (q: string) => {
    const mine = ++asked;
    await new Promise((r) => setTimeout(r, 150));
    if (mine !== asked) return;
    const found = await symbols(q).catch(() => []);
    if (mine !== asked || !el.open) return;
    const fresh = found.map((s): Item => ({ score: 0, run: s.open, el: () => h('div', {}, icon('usages'), h('span', { class: 'name' }, s.name), h('span', { class: 'dir' }, s.place)) }));
    items = [...items.slice(0, mode === 'all' ? 25 : 0), ...fresh];
    paint();
  };
  const paint = () => {
    at = Math.min(at, Math.max(0, items.length - 1));
    list.replaceChildren(...items.map((item, i) => {
      const row = item.el();
      row.setAttribute('role', 'option');
      row.addEventListener('click', () => choose(i));
      return row;
    }));
    if (!items.length) list.append(h('p', { class: 'hint' }, 'Sin resultados'));
    highlight();
  };
  const update = () => {
    // "file:120" jumps to a line.
    const [, q, line] = /^(.*?)(?::(\d+))?$/.exec(input.value.trim())!;
    items = [];
    if (!q) {
      if (mode !== 'actions' && mode !== 'symbols') items = recentPaths().slice(1).map((p) => fileItem(p, 0));
      if (mode === 'all' || mode === 'actions') items.push(...actions.map((a) => actionItem(a, 0)));
    } else {
      if (mode !== 'actions' && mode !== 'symbols') {
        for (const p of mode === 'recent' ? recentPaths() : files) {
          const s = fuzzy(q, p);
          if (s !== null) {
            const item = fileItem(p, s);
            if (line && !beside) item.run = () => openFile(p, { startLineNumber: +line, startColumn: 1, endLineNumber: +line, endColumn: 1 });
            items.push(item);
          }
        }
      }
      if (mode === 'all' || mode === 'actions') {
        for (const a of actions) {
          const s = fuzzy(q, a.name);
          if (s !== null) items.push(actionItem(a, s));
        }
      }
      items.sort((a, b) => b.score - a.score);
    }
    items = items.slice(0, 60);
    at = 0;
    paint();
    if (q && (mode === 'all' || mode === 'symbols')) void askSymbols(q);
  };
  input.addEventListener('input', update);
  el.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') at = Math.min(at + 1, items.length - 1);
    else if (e.key === 'ArrowUp') at = Math.max(at - 1, 0);
    else if (e.key === 'Enter') choose(at, e.shiftKey);
    else return;
    e.preventDefault();
    highlight();
  });
  el.addEventListener('pointerdown', (e) => { if (e.target === el) el.close(); });
  document.body.append(el);
  el.showModal();
  input.focus();
  update();
  if (mode === 'all' || mode === 'files') attempt(async () => { files = await api.files(); if (input.value) update(); });
}
