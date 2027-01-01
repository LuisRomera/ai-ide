import { agents } from './agents/api';
import { chosenAi, listing, whichAi } from './ai';
import { api, basename, dirname, Proposal, RunConfig, RunField, RunType } from './api';
import { attempt, debounce, dialog, h, icon, iconButton, menuUnder, toast } from './dom';
import { envEditor } from './envvars';
import { $s } from './i18n';
import { useEnv } from './python';
import { runAndWait } from './terminal';

let catalogue: Map<string, RunType> | null = null;
export async function runTypes() {
  const { types, detected } = await api.runTypes();
  catalogue = new Map(types.map((t) => [t.id, { ...t, name: $s(t.name), group: $s(t.group), fields: t.fields.map((f) => ({ ...f, label: $s(f.label), hint: f.hint && $s(f.hint) })) }]));
  return { types: catalogue, detected };
}
export const runType = async (id: string) => (catalogue ?? (await runTypes()).types).get(id);

export const badge = (t?: RunType) => {
  const [text, color] = (t?.icon ?? '· #8f98a3').split(' ');
  return h('span', { class: 'badge', style: `color:${color}`, 'aria-hidden': 'true' }, text);
};

interface Item { c: RunConfig; /** The name the IDE gave it, until the user writes another. */ auto: string; /** Proposed now by the AI. */ ai?: boolean }
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** The dialog to create and change configurations; with `ask`, the AI begins to propose them. Gives the saved ones, or null. */
export async function editRuns(configs: RunConfig[], chosen: string, ask = false): Promise<RunConfig[] | null> {
  const [{ types, detected }, files] = await Promise.all([runTypes(), api.files().catch(() => [] as string[])]);
  const folders = [...new Set(files.flatMap((f) => { const all: string[] = []; for (let d = dirname(f); d; d = dirname(d)) all.push(d); return all; }))].sort();
  const items: Item[] = configs.filter((c) => c.kind === 'custom').map((c) => ({ c: structuredClone(c), auto: '' }));
  const others = configs.filter((c) => c.kind === 'project').map((c) => c.name);
  let current: Item | null = items.find((i) => i.c.name === chosen) ?? items[0] ?? null;

  const list = h('div', { class: 'runs-items', role: 'listbox', 'aria-label': 'Configuraciones', tabindex: '0' });
  const page = h('div', { class: 'runs-page' });
  const removeButton = iconButton('minus', 'Quitar', () => {
    const at = items.indexOf(current!);
    items.splice(at, 1);
    select(items[at] ?? items[at - 1] ?? null);
  });
  const copyButton = iconButton('copy', 'Duplicar', () => {
    const copy = { c: structuredClone(current!.c), auto: '' };
    copy.c.name = unique(copy.c.name);
    items.splice(items.indexOf(current!) + 1, 0, copy);
    select(copy);
  });
  for (const b of [removeButton, copyButton]) b.type = 'button';
  const addButton = h('button', { type: 'button', class: 'runs-add', onclick: () => choose() }, 'Añadir…');

  const unique = (name: string, self?: Item) => {
    const taken = (n: string) => items.some((i) => i !== self && i.c.name === n);
    let out = name;
    for (let n = 2; taken(out); n++) out = `${name} (${n})`;
    return out;
  };
  const drawList = () => {
    list.replaceChildren(...(proposal ? [h('div', { role: 'option', 'aria-selected': String(telling), onclick: tell }, icon('agent'), h('span', { class: 'name' }, 'Propuesta de la IA'))] : []), ...items.map((i) => h('div', { role: 'option', 'aria-selected': String(i === current), onclick: () => select(i) }, badge(types.get(i.c.type)), h('span', { class: 'name' }, i.c.name || 'Sin nombre'), i.ai ? h('span', { class: 'dir' }, 'nueva') : null)));
    removeButton.disabled = copyButton.disabled = !current;
  };
  list.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    const next = step && items[items.indexOf(current!) + step];
    if (next) { e.preventDefault(); select(next); }
  });
  function select(i: Item | null) {
    envProblem = () => '';
    telling = false;
    current = i;
    drawList();
    if (i) form(i); else choose();
  }

  // ---------- With AI ----------

  let proposal: Proposal | null = null;
  let telling = false;
  let asking: AbortController | null = null;
  const aiButton = h('button', { type: 'button', class: 'runs-ai', onclick: () => attempt(propose) });
  const aiMore = iconButton('down', 'Opciones de la IA', () => attempt(async () => menuUnder(aiMore, [whichAi(await listing())])));
  aiMore.type = 'button';
  const drawAi = () => {
    aiButton.replaceChildren(icon('agent'), asking ? 'Detener' : 'Configurar con IA');
    aiButton.title = asking ? '' : 'Mira el proyecto y propone cómo se arranca: programas, entornos, variables y pasos previos';
    list.closest('.runs-body')?.classList.toggle('asking', !!asking);
  };
  async function consult(begun?: RunConfig): Promise<Proposal | null> {
    if (asking) { asking.abort(); return null; }
    const mine = (asking = new AbortController());
    drawAi();
    try {
      const ai = await chosenAi();
      return ai && (await agents<Proposal>('setup', { ...ai, begun }, mine.signal));
    } catch (e) {
      if (mine.signal.aborted) return null;
      throw e;
    } finally { asking = null; drawAi(); }
  }
  async function propose() {
    const p = await consult();
    if (!p) return;
    const names = new Map<string, string>();
    for (const c of p.configs) {
      const name = unique(c.name);
      names.set(c.name, name);
      c.name = name;
      items.push({ c, auto: '', ai: true });
    }
    // Those that start several say which by name.
    for (const c of p.configs) if (c.type === 'compound') c.values.list = (c.values.list ?? '').split('\n').map((n) => names.get(n) ?? n).join('\n');
    proposal = p;
    tell();
  }
  /** What the AI says, besides the configurations themselves. */
  function tell() {
    const p = proposal!;
    envProblem = () => '';
    current = null;
    telling = true;
    drawList();
    const step = (s: Proposal['steps'][number]) => {
      const state = h('span', { class: 'muted', role: 'status' });
      const go = h('button', { type: 'button', onclick: () => attempt(async () => {
        go.disabled = true;
        state.textContent = 'En marcha en el terminal…';
        try { state.textContent = (await runAndWait(s.title || s.command, s.command, s.cwd)) === 0 ? 'Hecho' : 'Ha fallado. Mira el terminal'; } finally { go.disabled = false; }
      }) }, 'Ejecutar');
      return h('li', {}, h('div', {}, s.title || null, s.cwd && s.title ? ' ' : null, s.cwd ? h('span', { class: 'dir' }, s.cwd) : null), h('code', { class: 'runs-preview mono' }, s.command), h('div', { class: 'runs-step' }, go, state));
    };
    const added = items.filter((i) => i.ai).length;
    page.replaceChildren(
      h('h3', {}, 'Propuesta de la IA'),
      h('p', {}, added ? 'Las configuraciones nuevas están en la lista. Revísalas: no se guarda nada hasta que pulses Guardar.' : 'No hay ninguna configuración nueva que añadir.'),
      ...(p.steps.length ? [h('h3', {}, 'Antes de la primera vez'), h('p', { class: 'muted' }, 'Lee cada comando antes de ejecutarlo.'), h('ol', { class: 'runs-steps' }, ...p.steps.map(step))] : []),
      ...(Object.keys(p.pythons).length ? [h('h3', {}, 'Entorno de Python'), ...Object.entries(p.pythons).map(([folder, value]) => {
        const use = h('button', { type: 'button', onclick: () => attempt(async () => { await useEnv(folder, value); use.disabled = true; use.textContent = 'Elegido'; }) }, 'Usar este');
        return h('div', { class: 'runs-step' }, h('code', {}, value), folder ? h('span', { class: 'dir' }, folder) : null, use);
      })] : []),
      ...(p.notes.length ? [h('h3', {}, 'Ten en cuenta'), h('ul', {}, ...p.notes.map((n) => h('li', {}, n)))] : []));
  }
  /** Fills in what is empty; what the user has written stays. */
  async function complete(item: Item) {
    const c = (await consult(item.c))?.configs.find((x) => x.type === item.c.type);
    if (!c) return;
    const own = item.c;
    const before = JSON.stringify(own);
    if (!own.cwd && !types.get(own.type)?.fields.some((f) => f.kind === 'file' && own.values[f.id])) own.cwd = c.cwd;
    for (const [k, v] of Object.entries(c.values)) if (!own.values[k]) own.values[k] = v;
    own.env = { ...c.env, ...own.env };
    own.before ||= c.before;
    if (item.auto || !own.name) { item.auto = ''; own.name = unique(c.name, item); }
    if (JSON.stringify(own) === before) return toast('La IA no ha encontrado nada que añadir.');
    if (current === item) select(item);
  }

  // ---------- Choosing a type ----------

  function choose() {
    const box = h('input', { type: 'search', placeholder: 'Buscar lenguaje, framework o herramienta', 'aria-label': 'Buscar tipo', spellcheck: 'false' });
    const results = h('div', { class: 'runs-types' });
    const button = (t: RunType, cwd = '') => h('button', { type: 'button', onclick: () => create(t, cwd) }, badge(t), h('span', { class: 'name' }, t.name), cwd ? h('span', { class: 'dir' }, cwd) : null);
    const draw = () => {
      const words = plain(box.value).split(/\s+/).filter(Boolean);
      const fits = (t: RunType) => words.every((w) => plain(`${t.name} ${t.group} ${t.id}`).includes(w));
      const section = (title: string, buttons: HTMLElement[]) => (buttons.length ? [h('h3', {}, title), h('div', { class: 'runs-grid' }, ...buttons)] : []);
      const found = detected.map((d) => ({ t: types.get(d.type)!, cwd: d.cwd })).filter(({ t }) => fits(t));
      const groups = [...new Set([...types.values()].map((t) => t.group))];
      results.replaceChildren(
        ...section('Detectados en este proyecto', found.map(({ t, cwd }) => button(t, cwd))),
        ...groups.flatMap((g) => section(g, [...types.values()].filter((t) => t.group === g && fits(t)).map((t) => button(t)))));
      if (!results.children.length) results.append(h('p', { class: 'muted' }, 'No hay ningún tipo con ese nombre. «Comando» sirve para cualquier programa.'), h('div', { class: 'runs-grid' }, button(types.get('shell')!)));
    };
    box.addEventListener('input', draw);
    box.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault(); // it would save
      if (box.value.trim()) results.querySelector('button')?.click();
    });
    draw();
    telling = false;
    drawList();
    page.replaceChildren(h('h3', {}, 'Nueva configuración'), box, results);
    if (page.isConnected) box.focus();
  }

  async function create(t: RunType, cwd: string) {
    const values: Record<string, string> = {};
    for (const f of t.fields) {
      if (!f.suggest || !f.required) continue;
      const found = await api.runSuggest(cwd, f.suggest).catch(() => []);
      const best = found.find((s) => ['dev', 'start', 'serve'].includes(s)) ?? found[0];
      if (best) values[f.id] = best;
    }
    const item: Item = { c: { name: '', type: t.id, values, cwd, env: {}, before: '', kind: 'custom', command: '' }, auto: '' };
    item.c.name = item.auto = unique(autoName(t, item.c), item);
    items.push(item);
    select(item);
    page.querySelector<HTMLElement>('.runs-fields input, .runs-fields select')?.focus();
  }

  /** "app.py", "npm dev", "Vite (web)". */
  function autoName(t: RunType, c: RunConfig) {
    const main = t.fields.find((f) => f.id === 'script' || (f.required && !['build', 'dir', 'context', 'shell', 'tool'].includes(f.id)));
    const value = main && (c.values[main.id] ?? '').trim();
    if (value && main.kind === 'file' && t.id !== 'django' && t.id !== 'django-task') return basename(value);
    if (value && !['app', 'list', 'url'].includes(main.id)) return t.id === 'shell' ? value.slice(0, 40) : `${t.name.split(/,| \(/)[0]} ${value}`.slice(0, 60);
    return c.cwd ? `${t.name} (${c.cwd})` : t.name;
  }

  // ---------- The fields ----------

  let serial = 0;
  let envProblem = () => '';
  function form(item: Item) {
    const { c } = item;
    const t = types.get(c.type);
    const preview = h('div', { class: 'runs-preview mono', 'aria-live': 'polite' });
    const show = async () => {
      let text = '', bad = false, missing: string | undefined;
      try {
        const { config } = await api.runResolve(c);
        text = (config.problem && $s(config.problem)) ?? config.command ?? '';
        bad = !!config.problem;
        missing = config.missing;
        if (!text) text = c.type === 'compound' ? 'Se inician todas a la vez' : config.url ? `Abre ${config.url}` : '';
      } catch (e) { text = (e as Error).message; bad = true; }
      if (current !== item) return;
      preview.classList.toggle('error', bad);
      preview.textContent = text;
      if (missing) preview.append(h('div', { class: 'warn' }, `Falta ${missing}: no está instalado en la máquina donde se ejecuta el IDE.`));
    };
    const later = debounce(200, show);
    const nameInput = h('input', { value: c.name, 'aria-label': 'Nombre', spellcheck: 'false', oninput: () => { c.name = nameInput.value; item.auto = ''; drawList(); } });
    const changed = () => {
      if (item.auto && t) {
        c.name = item.auto = unique(autoName(t, c), item);
        nameInput.value = c.name;
        drawList();
      }
      later();
    };
    const input = (label: string, value: string, set: (v: string) => void, extra: { mono?: boolean; hint?: string; type?: string; options?: () => string[] | Promise<string[]> } = {}) => {
      const el = h('input', { value, 'aria-label': label, placeholder: extra.hint, spellcheck: 'false', autocomplete: 'off', class: extra.mono ? 'mono' : '', inputmode: extra.type === 'number' ? 'numeric' : undefined, oninput: () => { set(el.value); changed(); } });
      if (!extra.options) return el;
      const choices = h('datalist', { id: `run-choices-${++serial}` });
      el.setAttribute('list', choices.id);
      const fill = async () => {
        const words = el.value.toLowerCase();
        const all = await extra.options!();
        // Long lists make the browser slow.
        choices.replaceChildren(...(all.length > 200 ? all.filter((o) => o.toLowerCase().includes(words)) : all).slice(0, 200).map((o) => h('option', { value: o })));
      };
      el.addEventListener('focus', fill);
      el.addEventListener('input', debounce(120, fill));
      return h('span', { class: 'runs-choice' }, el, choices);
    };
    const inside = (all: string[]) => (c.cwd ? all.filter((f) => f.startsWith(`${c.cwd}/`)).map((f) => f.slice(c.cwd.length + 1)) : all);
    const fieldInput = (f: RunField): HTMLElement => {
      const value = c.values[f.id] ?? f.value ?? '';
      const set = (v: string) => { c.values[f.id] = v; };
      if (f.kind === 'check') {
        const box = h('input', { type: 'checkbox', checked: value === 'true', onchange: () => { set(String(box.checked)); changed(); } });
        return h('label', { class: 'check wide' }, box, f.label);
      }
      let control: HTMLElement;
      if (f.kind === 'select') {
        const s = h('select', { 'aria-label': f.label, onchange: () => { set(s.value); changed(); } }, ...f.options!.map((o) => h('option', { value: o }, o)));
        s.value = value;
        control = s;
      } else if (f.kind === 'list') {
        const names = new Set(value.split('\n').filter(Boolean));
        const all = [...items.filter((i) => i !== item && i.c.type !== 'compound').map((i) => i.c.name), ...others.filter((n) => !items.some((i) => i.c.name === n))];
        control = h('div', { class: 'runs-checks' }, ...all.map((n) => {
          const box = h('input', { type: 'checkbox', checked: names.has(n), onchange: () => { if (box.checked) names.add(n); else names.delete(n); set([...names].join('\n')); changed(); } });
          return h('label', { class: 'check' }, box, n);
        }), all.length ? null : h('span', { class: 'muted' }, 'Crea antes las configuraciones que quieras iniciar juntas'));
      } else {
        const exts = f.ext?.split(' ').filter(Boolean);
        const options = f.kind === 'file' ? () => inside(files).filter((p) => !exts?.length || exts.some((e) => p.endsWith(`.${e}`)))
          : f.kind === 'dir' ? () => inside(folders)
          : f.suggest ? () => api.runSuggest(c.cwd, f.suggest!)
          : f.options?.length ? () => f.options! : undefined;
        control = input(f.label, value, set, { mono: ['raw', 'file', 'dir'].includes(f.kind), hint: f.hint, type: f.kind, options });
      }
      const wide = ['raw', 'list', 'file'].includes(f.kind);
      return h(f.kind === 'list' ? 'div' : 'label', { class: wide ? 'wide' : '' }, h('span', {}, f.label), control);
    };
    const env = envEditor(c.env, (v) => { c.env = v; later(); });
    envProblem = env.problem;
    const open = h('input', { type: 'checkbox', checked: c.values.open ? c.values.open === 'true' : t?.open, onchange: () => { c.values.open = String(open.checked); } });
    const runs = !['compound', 'web'].includes(c.type);
    page.replaceChildren(
      h('div', { class: 'runs-title' }, badge(t), h('span', {}, t?.name ?? c.type), h('span', { class: 'spacer' }), runs ? h('button', { type: 'button', class: 'runs-ai', title: 'Rellena lo que falta mirando el proyecto', onclick: () => attempt(() => complete(item)) }, icon('agent'), 'Completar con IA') : null),
      h('div', { class: 'runs-fields' },
        h('label', { class: 'wide' }, h('span', {}, 'Nombre'), nameInput),
        ...(t?.fields ?? []).map(fieldInput),
        t?.url && runs ? h('label', { class: 'check wide' }, open, 'Abrir la página en el navegador del IDE') : null,
        ...(runs ? [
          h('label', { class: 'wide' }, h('span', {}, 'Carpeta de trabajo'), input('Carpeta de trabajo', c.cwd, (v) => { c.cwd = v.trim().replace(/^\/+|\/+$/g, ''); }, { mono: true, hint: 'la del proyecto', options: () => folders })),
          h('div', { class: 'wide' }, h('span', {}, 'Variables de entorno'), env.el),
          h('label', { class: 'wide' }, h('span', {}, 'Antes de ejecutar'), input('Antes de ejecutar', c.before, (v) => { c.before = v.trim(); }, { mono: true, hint: 'un comando que tiene que terminar bien, p. ej. npm install' })),
        ] : [])),
      h('div', { class: 'runs-label' }, 'Lo que se ejecuta'), preview);
    void show();
  }

  let saved: RunConfig[] = [];
  const done = dialog({
    title: 'Configuraciones de ejecución', ok: 'Guardar', size: 'runs',
    body: [h('div', { class: 'runs-body' },
      h('div', { class: 'runs-side' }, h('div', { class: 'runs-tools' }, addButton, h('span', { class: 'spacer' }), copyButton, removeButton), h('div', { class: 'runs-tools' }, aiButton, aiMore), list,
        h('p', { class: 'muted' }, 'Se guardan en .ai-ide/run.json, dentro del proyecto.')), page)],
    submit: async () => {
      const problem = envProblem();
      if (problem) throw new Error(problem);
      saved = items.map((i) => ({ ...i.c, name: i.c.name.trim() }));
      const wrong = items.find((_, at) => !saved[at].name || saved.some((o, k) => k < at && o.name === saved[at].name));
      if (wrong) {
        select(wrong);
        throw new Error(wrong.c.name.trim() ? 'Ya hay otra configuración con ese nombre' : 'La configuración necesita un nombre');
      }
      await api.saveRun(saved);
    },
  });
  select(current);
  drawAi();
  if (ask) attempt(propose);
  const ok = await done;
  (asking as AbortController | null)?.abort();
  return ok ? saved : null;
}
