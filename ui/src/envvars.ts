import { h, iconButton } from './dom';

type Row = [name: string, value: string];

/** `A=1;B=2`. A `;` inside a value is written `\;`, and a `\` just before a `;` is doubled. */
export const format = (rows: Row[]) => rows.filter(([k]) => k).map(([k, v], i, all) => {
  const text = v.replace(/(\\*);/g, '$1$1\\;');
  return `${k}=${i < all.length - 1 ? text.replace(/\\+$/, '$&$&') : text}`;
}).join(';');

export function parse(text: string): Row[] {
  const parts = [''];
  for (const m of text.matchAll(/(\\*);|[^;\\]+|\\+/g)) {
    const slashes = m[1];
    if (slashes === undefined) { parts[parts.length - 1] += m[0]; continue; }
    parts[parts.length - 1] += '\\'.repeat(slashes.length >> 1);
    if (slashes.length % 2) parts[parts.length - 1] += ';'; else parts.push('');
  }
  return parts.map(pair).filter(([k, v]) => k || v);
}
const pair = (s: string): Row => { const at = s.indexOf('='); return at < 0 ? [s.trim(), ''] : [s.slice(0, at).trim(), s.slice(at + 1).trim()]; };

/** The lines of a `.env` file. */
export const parseLines = (text: string): Row[] => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  .map((l) => pair(l.replace(/^export\s+/, ''))).map(([k, v]) => [k, v.replace(/^(["'])(.*)\1$/, '$2')]);

/** Later ones win. */
const merge = (rows: Row[], more: Row[]): Row[] => [...rows.filter(([k]) => k && !more.some(([m]) => m === k)), ...more];

let expanded = false; // the same for every configuration

/** Environment variables, on a line or in a table. Both are always the same. */
export function envEditor(env: Record<string, string>, set: (env: Record<string, string>) => void) {
  let rows: Row[] = Object.entries(env);
  const give = () => set(Object.fromEntries(rows.filter(([k]) => k)));

  const line = h('input', {
    class: 'mono', 'aria-label': 'Variables de entorno', placeholder: 'CLAVE=valor;OTRA=valor', spellcheck: 'false', autocomplete: 'off', value: format(rows),
    oninput: () => { rows = parse(line.value); draw(); give(); },
  });
  const table = h('div', { class: 'env-table', role: 'table', 'aria-label': 'Tabla de variables de entorno' });
  const toggle = iconButton('table', 'Editar en una tabla', () => {
    expanded = !expanded;
    show();
    if (expanded) table.querySelector<HTMLElement>('.env-row:last-child input')?.focus();
  });
  toggle.type = 'button';
  const show = () => { table.hidden = !expanded; toggle.setAttribute('aria-pressed', String(expanded)); };

  const wrong = ([k, v]: Row, i: number) => (!k ? (v ? 'Falta el nombre de la variable' : '')
    : /[=;\s]/.test(k) ? `El nombre «${k}» no puede llevar espacios, = ni ;`
    : rows.some(([o], j) => j < i && o === k) ? `La variable ${k} está repetida` : '');
  const check = () => table.querySelectorAll<HTMLInputElement>('.env-key').forEach((el, i) => {
    const text = rows[i] ? wrong(rows[i], i) : '';
    el.toggleAttribute('aria-invalid', !!text);
    el.title = text;
  });

  function rowOf(row: Row | null): HTMLElement {
    // The last one is empty, to add another; it counts when something is written in it.
    let own = row;
    const cell = (at: 0 | 1, label: string, cls: string) => {
      const el = h('input', {
        class: `mono ${cls}`, value: own?.[at] ?? '', 'aria-label': `${label} de la variable`, placeholder: own ? undefined : label, spellcheck: 'false', autocomplete: 'off',
        oninput: () => {
          if (!own) { rows.push(own = ['', '']); table.append(rowOf(null)); remove.disabled = false; }
          own[at] = at ? el.value : el.value.trim();
          line.value = format(rows);
          check();
          give();
        },
        onkeydown: (e: KeyboardEvent) => {
          const step = { ArrowDown: 1, ArrowUp: -1, Enter: 1 }[e.key];
          if (!step) return;
          e.preventDefault(); // Enter would save
          if (e.key === 'Enter' && !at) return value.focus();
          const next = (step > 0 ? box.nextElementSibling : box.previousElementSibling)?.querySelectorAll('input')[e.key === 'Enter' ? 0 : at];
          next?.focus();
        },
      });
      return el;
    };
    const key = cell(0, 'Nombre', 'env-key');
    const value = cell(1, 'Valor', '');
    const remove = iconButton('close', 'Quitar esta variable', () => {
      const next = box.nextElementSibling?.querySelector('input');
      rows.splice(rows.indexOf(own!), 1);
      box.remove();
      line.value = format(rows);
      check();
      give();
      next?.focus();
    });
    remove.type = 'button';
    remove.disabled = !own;
    const box = h('div', { class: 'env-row', role: 'row' }, key, value, remove);
    return box;
  }
  function draw() { table.replaceChildren(...rows.map(rowOf), rowOf(null)); check(); }

  const el = h('div', { class: 'env-vars' }, h('div', { class: 'env-line' }, line, toggle), table);
  // A box of one line would join the lines of a file.
  el.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!/\n/.test(text.trim())) return;
    e.preventDefault();
    rows = merge(rows, parseLines(text));
    line.value = format(rows);
    draw();
    give();
  });
  draw();
  show();
  return { el, /** What prevents saving. */ problem: () => rows.map(wrong).find(Boolean) ?? '' };
}
