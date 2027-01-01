import * as monaco from 'monaco-editor';
import { ask, attempt, confirm, copy, h, iconButton, menu, MenuItem } from './dom';
import { applyPrefs, editorOptions, look, onPrefs, prefs } from './prefs';
import { openPage, Page } from './tabs';
import { allThemes, contrast, derive, fields, isColor, readTheme, SEEDS, Theme, themeById, THEMES } from './themes';
import { $s } from './i18n';

const SAMPLE = `import { api } from './api';

/** Un comentario que explica la clase. */
@Injectable()
export class Store<T> extends Base {
  private total = 42;

  async load(name: string): Promise<T | null> {
    // Pide los datos
    const list = await api.get(\`/items/\${name}\`);
    if (/^[a-z]+$/.test(name) && list.length > 0) {
      return list.map((x) => new Item(x, 'texto', true));
    }
    return null;
  }
}`;
const SEED_NAMES: Record<typeof SEEDS[number], string> = { bg: 'Fondo', panel: 'Paneles', text: 'Texto', muted: 'Texto secundario', accent: 'Principal', red: 'Rojo', green: 'Verde', yellow: 'Amarillo', blue: 'Azul', purple: 'Morado', cyan: 'Cian', orange: 'Naranja' };
const SEED_FROM: Record<typeof SEEDS[number], string> = { bg: 'bg', panel: 'panel', text: 'text', muted: 'muted', accent: 'accent', red: 'term-red', green: 'term-green', yellow: 'term-yellow', blue: 'term-blue', purple: 'term-magenta', cyan: 'term-cyan', orange: 'code-number' };
/** What has to be readable over what. */
const READ: [string, string, number][] = [['text', 'bg', 4.5], ['text', 'panel', 4.5], ['text', 'menu', 4.5], ['text', 'selected', 4.5], ['muted', 'panel', 3], ['accent-text', 'accent', 3], ['code-text', 'edit-bg', 4.5], ['code-text', 'edit-selection', 3], ...['keyword', 'string', 'number', 'function', 'class', 'type', 'comment'].map((k): [string, string, number] => [`code-${k}`, 'edit-bg', 2.5])];
const FIELDS = fields();
const LABELS = Object.fromEntries(FIELDS.flatMap(([, list]) => list));

const isOwn = (id: string) => prefs.themes.some((t) => t.id === id);
const freeName = (name: string) => { for (let n = 1; ; n++) { const x = n === 1 ? name : `${name} ${n}`; if (!allThemes(prefs).some((t) => t.name === x)) return x; } };
function keep(t: Omit<Theme, 'id'>): Theme {
  const made = { ...t, id: `own-${Date.now().toString(36)}`, name: freeName(t.name) };
  applyPrefs({ themes: [...prefs.themes, made], theme: made.id });
  return made;
}

/** A small drawing of what the IDE looks like with a theme. */
function card(t: Theme): HTMLElement {
  const c = t.colors;
  const line = (...bits: [string, number][]) => h('span', {}, ...bits.map(([k, w]) => h('i', { style: `background:${c[k]};width:${w}px` })));
  const on = look().id === t.id;
  return h('button', { type: 'button', class: 'theme-card', role: 'radio', 'aria-checked': String(on), 'data-id': t.id, onclick: () => applyPrefs({ theme: t.id }), oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu(e.clientX, e.clientY, actions(t)); } },
    h('span', { class: 'theme-draw', style: `background:${c['edit-bg']};border-color:${c['input-border']}` }, h('b', { style: `background:${c.panel}` }, h('i', { style: `background:${c.accent}` }), h('i', { style: `background:${c.muted}` })),
      h('span', {}, line(['code-keyword', 18], ['code-function', 30]), line(['code-type', 12], ['code-text', 20], ['code-string', 28]), line(['code-comment', 46]), line(['code-keyword', 14], ['code-number', 10], ['code-class', 24]))),
    h('span', { class: 'theme-name' }, $s(t.name)));
}
const actions = (t: Theme): (MenuItem | null)[] => [
  { label: 'Usar', run: () => applyPrefs({ theme: t.id }) },
  { label: 'Duplicar', run: () => keep({ ...structuredClone(t), from: t.from ?? t.id, name: `${$s(t.name)} (copia)` }) },
  { label: 'Guardar en un archivo', run: () => save(t) }, { label: 'Copiar como texto', run: () => copy(text(t)) },
  ...(isOwn(t.id) ? [null, { label: 'Cambiar nombre…', run: () => rename(t) }, { label: 'Borrar…', danger: true, run: () => remove(t) }] : []),
];
const text = (t: Theme) => JSON.stringify({ name: t.name, dark: t.dark, colors: t.colors, styles: t.styles }, null, 2);
function save(t: Theme) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text(t)], { type: 'application/json' })), download: `${t.name}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const change = (id: string, f: (t: Theme) => void) => applyPrefs({ themes: prefs.themes.map((t) => { if (t.id !== id) return t; const next = structuredClone(t); f(next); return next; }) });
const rename = (t: Theme) => ask('Cambiar nombre', 'Nombre del tema', t.name, (name) => change(t.id, (x) => { x.name = name; }));
async function remove(t: Theme) {
  if (await confirm('Borrar tema', `¿Borrar «${t.name}»? No se puede deshacer.`, 'Borrar')) applyPrefs({ themes: prefs.themes.filter((x) => x.id !== t.id), ...(prefs.theme === t.id ? { theme: t.from && themeById(prefs, t.from) ? t.from : t.dark ? 'dark' : 'light' } : {}), ...(prefs.themeDark === t.id ? { themeDark: 'dark' } : {}), ...(prefs.themeLight === t.id ? { themeLight: 'light' } : {}) });
}

/** Lists of themes for a `select`: dark, light and those of the user. */
export const themeOptions = (only?: 'dark' | 'light') => {
  const list = (title: string, themes: Theme[]) => (themes.length ? [h('optgroup', { label: title }, ...themes.map((t) => h('option', { value: t.id }, $s(t.name))))] : []);
  return [...(only === 'light' ? [] : list('Oscuros', THEMES.filter((t) => t.dark))), ...(only === 'dark' ? [] : list('Claros', THEMES.filter((t) => !t.dark))), ...list('Míos', prefs.themes.filter((t) => !only || t.dark === (only === 'dark')))];
};

class ThemePage implements Page {
  private readonly cards = h('div', { class: 'theme-cards', role: 'radiogroup', 'aria-label': 'Temas' });
  private readonly head = h('div', { class: 'theme-head' });
  private readonly fields = h('div', { class: 'theme-fields' });
  private readonly sample = h('div', { class: 'theme-sample' });
  private readonly warn = h('p', { class: 'theme-warn', role: 'status' });
  private readonly find = h('input', { type: 'search', placeholder: 'Buscar un color', 'aria-label': 'Buscar un color', oninput: () => this.filter() });
  private readonly rows: { el: HTMLElement; words: string; show: (t: Theme) => void }[] = [];
  private readonly groups: HTMLElement[] = [];
  private readonly code: monaco.editor.IStandaloneCodeEditor;
  readonly el: HTMLElement;

  constructor() {
    const file = h('input', { type: 'file', accept: '.json,.jsonc', hidden: true, onchange: () => attempt(async () => { const f = file.files?.[0]; file.value = ''; if (f) keep(readTheme(await f.text(), f.name.replace(/\.jsonc?$/, '').replace(/[-_]color[-_]theme$/, ''))); }) });
    this.fields.append(this.seeds(), ...FIELDS.map(([name, list]) => this.group(name, list)));
    this.el = h('div', { class: 'page theme-page' },
      h('div', { class: 'page-tools' }, h('strong', {}, 'Temas'), h('button', { onclick: () => { const t = look(); keep({ ...structuredClone(t), from: t.from ?? t.id, name: 'Mi tema' }); } }, 'Nuevo tema'), h('button', { title: 'Uno guardado desde aquí o uno de VS Code', onclick: () => file.click() }, 'Importar…'), file),
      h('div', { class: 'theme-body' }, this.cards, this.head,
        h('div', { class: 'theme-edit' }, h('div', {}, this.find, this.fields), h('div', { class: 'theme-side' }, h('h3', {}, 'Muestra'), this.sample, this.looks(), this.warn))));
    onPrefs.push(this.show);
    this.show();
    this.code = monaco.editor.create(this.sample, { ...editorOptions(), value: SAMPLE, language: 'typescript', readOnly: true, domReadOnly: true, automaticLayout: true, minimap: { enabled: false }, scrollBeyondLastLine: false, stickyScroll: { enabled: false }, folding: false, glyphMargin: false, lineNumbersMinChars: 3, codeLens: false, contextmenu: false, links: false, 'semanticHighlighting.enabled': true, scrollbar: { alwaysConsumeMouseWheel: false } });
    this.sample.style.height = `${this.code.getContentHeight() + 2}px`;
  }
  close() { onPrefs.splice(onPrefs.indexOf(this.show), 1); this.code.getModel()?.dispose(); this.code.dispose(); }

  /** Changes the theme in use; one that comes with the IDE is copied first. */
  private edit(f: (t: Theme) => void) {
    const t = look();
    if (isOwn(t.id)) return change(t.id, f);
    const mine = { ...structuredClone(t), from: t.id, name: `${$s(t.name)} (mío)` };
    f(mine);
    keep(mine);
  }

  private color(label: string, read: (t: Theme) => string, write: (t: Theme, c: string) => void) {
    const pick = h('input', { type: 'color', 'aria-label': label, oninput: () => soon(pick.value) });
    const code = h('input', { class: 'mono', 'aria-label': `${label}, en hexadecimal`, maxlength: 7, spellcheck: 'false', onchange: () => { const c = `#${code.value.trim().replace(/^#/, '').replace(/^([0-9a-f])([0-9a-f])([0-9a-f])$/i, '$1$1$2$2$3$3')}`.toLowerCase(); if (isColor(c)) this.edit((t) => write(t, c)); else this.show(); } });
    // While it is dragged it changes many times in each frame.
    let waiting = 0;
    const soon = (c: string) => { cancelAnimationFrame(waiting); waiting = requestAnimationFrame(() => this.edit((t) => write(t, c))); };
    return { pick, code, show: (t: Theme) => { const c = read(t); pick.value = c; if (document.activeElement !== code) code.value = c; } };
  }

  private seeds() {
    const now = (t: Theme) => Object.fromEntries(SEEDS.map((k) => [k, t.colors[SEED_FROM[k]]])) as Record<typeof SEEDS[number], string>;
    const body = h('div', { class: 'theme-seeds' }, ...SEEDS.map((k) => {
      const c = this.color(SEED_NAMES[k], (t) => now(t)[k], (t, value) => { t.colors = derive({ ...now(t), [k]: value }, contrast(k === 'bg' ? value : t.colors.bg, '#ffffff') > 4); t.dark = contrast(t.colors.bg, '#ffffff') > 4; });
      const el = h('label', {}, c.pick, SEED_NAMES[k]);
      this.rows.push({ el, words: '', show: c.show });
      return el;
    }));
    const el = h('details', {}, h('summary', {}, 'Rápido: a partir de unos pocos colores'), h('p', { class: 'muted' }, 'Al cambiar uno de estos se calculan de nuevo todos los de abajo.'), body);
    return el;
  }

  private group(name: string, list: [string, string][]) {
    const el = h('details', { open: name === 'Interfaz' || name === 'Código' }, h('summary', {}, name), ...list.map(([k, label]) => {
      const c = this.color(label, (t) => t.colors[k], (t, value) => { t.colors[k] = value; });
      const kind = k.startsWith('code-') ? k.slice(5) : '';
      const style = (word: 'bold' | 'italic', title: string, letter: string) => h('button', { type: 'button', class: `theme-style ${word}`, title, 'aria-label': `${label}: ${title}`, 'data-style': word, onclick: () => this.edit((t) => {
        const has = new Set((t.styles[kind] ?? '').split(' ').filter(Boolean));
        if (!has.delete(word)) has.add(word);
        t.styles[kind] = ['bold', 'italic'].filter((w) => has.has(w)).join(' ');
      }) }, letter);
      const marks = kind && kind !== 'text' ? [style('bold', 'Negrita', 'N'), style('italic', 'Cursiva', 'C')] : [];
      const first = (t: Theme) => themeById(prefs, t.from ?? '')?.colors[k];
      const back = iconButton('undo', `Volver al color original de «${label}»`, () => this.edit((t) => { t.colors[k] = first(t) ?? t.colors[k]; }));
      const row = h('div', { class: 'theme-row', 'data-key': k }, h('span', { class: 'name' }, label), back, ...marks, c.pick, c.code);
      this.rows.push({ el: row, words: `${label} ${name} ${k}`.toLowerCase(), show: (t) => {
        c.show(t);
        back.style.visibility = first(t) && first(t) !== t.colors[k] ? '' : 'hidden';
        for (const m of marks) m.setAttribute('aria-pressed', String((t.styles[kind] ?? '').includes(m.dataset.style!)));
      } });
      return row;
    }));
    this.groups.push(el);
    return el;
  }
  private filter() {
    const q = this.find.value.toLowerCase().trim();
    for (const r of this.rows) if (r.words) r.el.hidden = !!q && !r.words.includes(q);
    for (const g of this.groups) { const any = [...g.querySelectorAll<HTMLElement>('.theme-row')].some((r) => !r.hidden); g.hidden = !any; if (q && any) (g as HTMLDetailsElement).open = true; }
  }

  /** Pieces of the IDE, to see the colours that the sample of code does not have. */
  private looks() {
    const git = FIELDS[3][1].map(([k, label]) => h('span', { style: `color:var(--${k})` }, label));
    const term = FIELDS[4][1].map(([k, label]) => h('i', { title: label, style: `background:var(--${k})` }));
    return h('div', { class: 'theme-looks' }, h('div', { class: 'theme-parts' }, h('button', { type: 'button', class: 'primary' }, 'Principal'), h('button', { type: 'button' }, 'Normal'), h('input', { value: 'Cuadro de texto', 'aria-label': 'Muestra de cuadro' })),
      h('div', { class: 'theme-parts' }, h('span', { class: 'theme-chosen' }, 'Elegido'), h('span', { class: 'theme-hover' }, 'Bajo el ratón'), h('mark', {}, 'Encontrado'), h('span', { class: 'muted' }, 'Secundario')),
      h('div', { class: 'theme-parts' }, h('span', { style: 'color:var(--error)' }, 'Error'), h('span', { style: 'color:var(--warning)' }, 'Aviso'), h('span', { style: 'color:var(--ok)' }, 'Correcto')),
      h('div', { class: 'theme-parts' }, ...git), h('div', { class: 'theme-term' }, ...term));
  }

  private readonly show = () => {
    const t = look();
    const own = isOwn(t.id);
    this.cards.replaceChildren(...allThemes(prefs).map(card));
    const kind = h('select', { 'aria-label': 'Clase de tema', onchange: () => this.edit((x) => { x.dark = kind.value === 'dark'; }) }, h('option', { value: 'dark' }, 'Oscuro'), h('option', { value: 'light' }, 'Claro'));
    kind.value = t.dark ? 'dark' : 'light';
    this.head.replaceChildren(h('strong', {}, $s(t.name)), h('span', { class: 'muted' }, own ? 'Los cambios se ven y se guardan al momento.' : 'Viene con el IDE: al cambiar algo se guarda una copia tuya.'), h('span', { class: 'spacer' }), kind,
      ...(own ? [h('button', { onclick: () => attempt(() => rename(t)) }, 'Cambiar nombre…')] : []), h('button', { onclick: () => save(t) }, 'Exportar'), ...(own ? [h('button', { onclick: () => attempt(() => remove(t)) }, 'Borrar…')] : []));
    for (const r of this.rows) r.show(t);
    const bad = READ.filter(([a, b, least]) => contrast(t.colors[a], t.colors[b]) < least).map(([a, b]) => `${LABELS[a]} sobre ${LABELS[b].toLowerCase()}`);
    this.warn.textContent = bad.length ? `Se lee mal: ${bad.join(', ')}.` : '';
  };
}

export const openThemes = () => openPage('themes', 'Temas', 'palette', () => new ThemePage());
