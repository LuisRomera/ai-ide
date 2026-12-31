import * as monaco from 'monaco-editor';
import { breakpoints, edit, goTo, muted, onBreakpoints, remove, removeAll, setEnabled } from './breakpoints';
import { execute, keyOf, commands, showKey } from './commands';
import { Dap } from './dap';
import {
  canSet, chooseFilters, chosenFilters, children, evaluate, exceptionFilters, frameLanguage, onOutput, onStart, onState, scopes, selectFrame, selectThread, setInlineValues,
  setValue, state, Value, watches,
} from './debug';
import { getDoc } from './docs';
import { expression } from './expression';
import { ask, attempt, copy, dialog, h, icon, iconButton, menu } from './dom';
import { prefs } from './prefs';
import { activeEditor } from './tabs';

// ---------- Values as a tree ----------

/** Paths left open, so that they stay open after each step. */
const open = new Set<string>();

function valueRow(v: Value, path: string, dap: Dap | null, onRemove?: () => void): HTMLElement {
  const kids = h('div', { class: 'kids', role: 'group', hidden: true });
  const show = async () => {
    const list = await children(v.ref, dap);
    kids.replaceChildren(...list.map((c) => valueRow(c, `${path}/${c.name}`, dap)));
    kids.hidden = false;
    row.classList.add('open');
  };
  const toggle = () => attempt(async () => {
    if (kids.hidden) { open.add(path); await show(); } else { open.delete(path); kids.hidden = true; row.classList.remove('open'); }
  });
  const row = h('div', {
    class: 'value', role: 'treeitem', tabindex: '0', title: `${v.type ? `${v.type}\n` : ''}${v.value.slice(0, 2000)}`,
    onclick: () => { if (v.ref) toggle(); },
    ondblclick: () => { if (!v.ref && canSet(v)) change(); },
    onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' && v.ref) toggle(); },
    oncontextmenu: (e: MouseEvent) => {
      e.preventDefault();
      menu(e.clientX, e.clientY, [
        { label: 'Copiar valor', run: () => copy(v.value) },
        ...(canSet(v) ? [{ label: 'Cambiar valor…', run: change }] : []),
        ...(v.evaluateName && !onRemove ? [{ label: 'Añadir a observados', run: () => addWatch(v.evaluateName!) }] : []),
        ...(onRemove ? [{ label: 'Quitar', run: onRemove }] : []),
      ]);
    },
  }, h('span', { class: 'twist' }, v.ref ? icon('chevron') : null), h('span', { class: 'var' }, v.name), v.value || !v.ref ? ' = ' : '', h('span', { class: `val ${kindOf(v)}` }, v.value.length > 300 ? `${v.value.slice(0, 300)}…` : v.value));
  const change = () => ask(`Cambiar ${v.name}`, 'Valor nuevo', v.value, (x) => setValue(v, x), 'Cambiar');
  if (v.ref && open.has(path)) show().catch(() => {});
  return h('div', {}, row, kids);
}
const kindOf = (v: Value) => (/^['"`]/.test(v.value) ? 'string' : /^-?\d/.test(v.value) ? 'number' : /^(true|false|null|None|True|False|undefined|nil)$/.test(v.value) ? 'keyword' : '');

// ---------- Panel ----------

const frames = h('div', { class: 'frames' });
const variables = h('div', { class: 'variables', role: 'tree', 'aria-label': 'Variables' });
const watchList = h('div', { class: 'watch-list', role: 'tree', 'aria-label': 'Expresiones observadas' });
const output = h('div', { class: 'output', role: 'log' });
const repl = expression({ label: 'Evaluar una expresión', hint: 'Evaluar una expresión', lines: 1, onEnter: () => attempt(submit), onUp: () => { if (at > 0) repl.set(past[--at]); }, onDown: () => { if (at < past.length) repl.set(past[++at] ?? ''); } });
const status = h('span', { class: 'debug-status' });
const tools = h('div', { class: 'debug-tools', role: 'toolbar', 'aria-label': 'Depuración' });

export const debugPanel = h('div', { class: 'debug' }, tools,
  h('div', { class: 'debug-columns' },
    h('section', {}, h('h3', {}, 'Llamadas'), frames),
    h('section', {}, h('h3', {}, 'Variables'), variables,
      h('h3', {}, 'Observadas', h('span', { class: 'spacer' }), iconButton('plus', 'Añadir expresión', () => attempt(() => ask('Observar una expresión', 'Expresión', '', addWatch, 'Añadir')))), watchList),
    h('section', { class: 'console' }, h('h3', {}, 'Consola', h('span', { class: 'spacer' }), iconButton('close', 'Vaciar la consola', () => output.replaceChildren())), output, h('div', { class: 'repl' }, icon('chevron'), repl.el))));

export function buildTools(ids: [string, string][]) {
  const buttons = ids.map(([id, name]) => {
    const c = commands().find((x) => x.id === id)!;
    const b = iconButton(name, `${c.name}${keyOf(c) ? ` (${showKey(keyOf(c))})` : ''}`, () => execute(id));
    return { b, c };
  });
  tools.replaceChildren(...buttons.map((x) => x.b), status);
  const update = () => { for (const { b, c } of buttons) { b.disabled = !!c.when && !c.when(); if (c.checked) b.setAttribute('aria-pressed', String(c.checked())); } };
  onState.push(update);
  onBreakpoints.push(update);
  update();
}

let turn = 0;
onState.push(() => { void draw(); });

async function draw() {
  const mine = ++turn;
  status.textContent = !state.running ? 'Sin depuración en marcha' : state.frame ? `${state.title}: ${state.reason}` : `${state.title}: en ejecución`;
  status.classList.toggle('paused', !!state.frame);
  const { dap, frame } = state;
  frames.replaceChildren(
    ...(state.threads.length > 1 ? [h('select', { 'aria-label': 'Hilo', onchange: (e: Event) => attempt(() => selectThread(state.threads[(e.target as HTMLSelectElement).selectedIndex])) },
      ...state.threads.map((t) => h('option', { selected: t === state.thread }, `${t.name}${t.stopped ? '' : ' (en ejecución)'}`)))] : []),
    ...state.frames.map((f) => h('button', { class: `frame${f === frame ? ' active' : ''}${f.uri ? '' : ' muted'}`, onclick: () => attempt(() => selectFrame(f)) },
      h('span', { class: 'name' }, f.name), h('span', { class: 'dir' }, f.place))));
  if (!frame) {
    setInlineValues(null);
    if (!state.running) { variables.replaceChildren(); void drawWatches(); }
    else setTimeout(() => { if (mine === turn) variables.replaceChildren(); }, 250); // no flicker on quick steps
    return;
  }
  try {
    const all = await scopes();
    const parts = await Promise.all(all.map(async (s, i) => {
      // Large scopes, such as globals, only load when asked.
      if (i > 0) return { el: valueRow({ name: s.name, value: '', ref: s.ref }, `scope:${s.name}`, dap), list: [] as Value[] };
      const list = await children(s.ref);
      return { el: h('div', {}, ...list.map((v) => valueRow(v, `scope:${s.name}/${v.name}`, dap))), list };
    }));
    if (mine !== turn) return;
    variables.replaceChildren(...parts.map((p) => p.el));
    if (prefs.inlineValues) showInline(parts[0]?.list ?? []);
    await drawWatches();
  } catch (e) {
    if (mine === turn && state.frame) variables.replaceChildren(h('p', { class: 'hint' }, (e as Error).message));
  }
}

/** Writes each local variable's value at the end of the last line that used it. */
function showInline(list: Value[]) {
  const f = state.frame;
  const model = f?.uri ? getDoc(f.uri)?.model : null;
  if (!f || !model || f.line > model.getLineCount()) return;
  const lines = new Map<number, string>();
  for (const v of list) {
    if (!/^[\w$]+$/.test(v.name) || /^(special|function|class) variables$/.test(v.name)) continue;
    const word = new RegExp(`(?<![\\w$.])${v.name.replaceAll('$', '\\$')}(?![\\w$])`);
    for (let n = f.line; n > Math.max(0, f.line - 60); n--) {
      if (!word.test(model.getLineContent(n))) continue;
      const text = `${v.name} = ${v.value.replace(/\s+/g, ' ').slice(0, 60)}`;
      lines.set(n, [lines.get(n), text].filter(Boolean).join('   '));
      break;
    }
  }
  setInlineValues(lines);
}

// ---------- Watches ----------

function addWatch(expression: string) { watches.push(expression); void drawWatches(); }
export const watchSelection = () => { const s = selected(); if (s) addWatch(s); else return ask('Observar una expresión', 'Expresión', '', addWatch, 'Añadir'); };

async function drawWatches() {
  const rows = await Promise.all(watches.map(async (w, i) => {
    const drop = () => { watches.splice(i, 1); void drawWatches(); };
    let v: Value = { name: w, value: '—', ref: 0 };
    if (state.frame) v = await evaluate(w, 'watch').catch((e: Error) => ({ name: w, value: e.message.split('\n').at(-1)!, ref: 0 }));
    return valueRow(v, `watch:${w}`, state.dap, drop);
  }));
  watchList.replaceChildren(...rows);
}

// ---------- Console ----------

function add(el: Node) {
  const bottom = output.scrollTop + output.clientHeight > output.scrollHeight - 30;
  output.append(el);
  while (output.childElementCount > 3000) output.firstElementChild!.remove();
  if (bottom) output.scrollTop = output.scrollHeight;
}
onStart.push(() => output.replaceChildren());
onOutput.push((text, kind, dap, ref) => {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  if (ref && dap) add(valueRow({ name: '', value: clean.trim(), ref }, `out:${ref}`, dap));
  else if (clean) add(h('span', { class: `out ${kind}` }, clean));
});

const past: string[] = [];
let at = 0;
async function submit() {
  const text = repl.get();
  if (!text) return;
  past.push(text);
  at = past.length;
  repl.set('');
  add(h('div', { class: 'out input' }, `> ${text}`));
  try {
    const v = await evaluate(text);
    if (v.value !== '' && v.value !== undefined) add(v.ref ? valueRow({ ...v, name: '→' }, `repl:${text}`, state.dap) : h('div', { class: `out result ${kindOf(v)}` }, v.value));
    void draw(); // it may have changed variables
  } catch (e) {
    add(h('div', { class: 'out stderr' }, (e as Error).message));
  }
  output.scrollTop = output.scrollHeight;
}

export const focusConsole = () => repl.editor.focus();

const selected = () => {
  const editor = activeEditor();
  const range = editor.getSelection();
  const text = range ? editor.getModel()?.getValueInRange(range) : '';
  return text || editor.getModel()?.getWordAtPosition(editor.getPosition()!)?.word || '';
};

export async function evaluateDialog() {
  const { name } = frameLanguage();
  const run = () => input.el.closest('form')!.requestSubmit();
  const input = expression({ label: 'Expresión', hint: 'Una expresión o varias líneas de código', value: selected(), lines: 4, onEnter: run });
  const result = h('div', { class: 'evaluate-result', role: 'tree' });
  const done = dialog({
    title: name ? `Evaluar código ${name}` : 'Evaluar expresión', ok: 'Evaluar', cancel: 'Cerrar', wide: true,
    body: [input.el, h('p', { class: 'hint' }, 'Intro evalúa; Mayús+Intro añade una línea.'), result],
    submit: async () => {
      if (!input.get()) throw new Error('Escribe qué quieres evaluar');
      result.replaceChildren();
      const v = await evaluate(input.get());
      result.replaceChildren(valueRow({ ...v, name: 'resultado' }, 'evaluate', state.dap), v.type ? h('p', { class: 'muted' }, `Tipo: ${v.type}`) : '');
      void draw();
      return false;
    },
  });
  input.editor.focus();
  input.editor.setSelection(input.editor.getModel()!.getFullModelRange());
  await done;
  input.dispose();
}

// ---------- List of breakpoints ----------

export async function breakpointsDialog() {
  const list = h('div', { class: 'breakpoints' });
  const fill = () => {
    list.replaceChildren(...breakpoints().map((b) => h('div', { class: 'row' },
      h('input', { type: 'checkbox', checked: b.enabled, 'aria-label': 'Activo', onchange: (e: Event) => setEnabled(b, (e.target as HTMLInputElement).checked) }),
      h('button', { type: 'button', class: 'link', onclick: () => { list.closest('dialog')!.close(); attempt(() => goTo(b)); } },
        h('span', { class: 'name' }, `${monaco.Uri.parse(b.uri).path.split('/').pop()}:${b.line}`), h('span', { class: 'dir' }, b.condition ?? b.log ?? '')),
      iconButton('settings', 'Condición', () => attempt(async () => { await edit(b); fill(); })),
      iconButton('close', 'Quitar', () => { remove(b); fill(); }))));
    if (!breakpoints().length) list.append(h('p', { class: 'hint' }, 'No hay puntos de interrupción. Haz clic a la izquierda de una línea para añadir uno.'));
  };
  fill();
  const chosen = chosenFilters();
  const filters = exceptionFilters.map((f) => ({ f, box: h('input', { type: 'checkbox', checked: chosen ? chosen.includes(f.filter) : !!f.default }) }));
  await dialog({
    title: 'Puntos de interrupción', ok: 'Cerrar', cancel: '', wide: true,
    body: [list, h('button', { type: 'button', onclick: () => { removeAll(); fill(); } }, 'Quitar todos'),
      muted ? h('p', { class: 'hint' }, 'Ahora están todos silenciados.') : null,
      filters.length ? h('fieldset', {}, h('legend', {}, 'Parar en excepciones'), ...filters.map(({ f, box }) => h('label', { class: 'check' }, box, f.label))) : null],
    submit: () => { if (filters.length) chooseFilters(filters.filter((x) => x.box.checked).map((x) => x.f.filter)); },
  });
}
