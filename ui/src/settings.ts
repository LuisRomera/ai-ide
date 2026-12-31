import { api, Language, project } from './api';
import { commands, keyOf, pressed, showKey } from './commands';
import { copy, dialog, h, attempt } from './dom';
import { git } from './git';
import { hooks, restart } from './lsp';
import { applyPrefs, defaults, Prefs, prefs } from './prefs';

type Page = { name: string; el: HTMLElement; save?: () => unknown };

export async function openSettings(first = 'Apariencia') {
  const inProject = !!project.root;
  const [info, tools, own] = await Promise.all([api.info(), api.tools(), inProject ? api.projectSettings() : null]);
  const next: Prefs = { ...prefs, keys: { ...prefs.keys } };

  const check = (key: keyof Prefs, text: string) => {
    const box = h('input', { type: 'checkbox', checked: next[key], onchange: () => { (next[key] as boolean) = box.checked; } });
    return h('label', { class: 'check' }, box, text);
  };
  const number = (key: 'fontSize' | 'lineHeight' | 'tabSize', text: string, min: number, max: number, step = 1) => {
    const input = h('input', { type: 'number', min, max, step, value: String(next[key]), onchange: () => { next[key] = Math.min(max, Math.max(min, Number(input.value) || defaults[key])); } });
    return h('label', {}, text, input);
  };
  const group = (title: string, ...children: (Node | null)[]) => h('fieldset', {}, h('legend', {}, title), ...children);
  const note = (text: string) => h('p', { class: 'muted' }, text);

  const themeSelect = h('select', { onchange: () => { next.theme = themeSelect.value as Prefs['theme']; } },
    h('option', { value: 'dark' }, 'Oscuro'), h('option', { value: 'light' }, 'Claro'), h('option', { value: 'system' }, 'El del sistema'));
  themeSelect.value = next.theme;
  const font = h('input', { value: next.font, onchange: () => { next.font = font.value.trim() || defaults.font; } });

  const pages: Page[] = [
    { name: 'Apariencia', el: h('div', {},
      group('Tema', h('label', {}, 'Tema', themeSelect)),
      group('Letra', h('label', {}, 'Tipo de letra', font), number('fontSize', 'Tamaño', 8, 32), number('lineHeight', 'Alto de línea', 1, 3, 0.1), check('ligatures', 'Unir símbolos como => y != (ligaduras)'))) },
    { name: 'Editor', el: h('div', {},
      group('Mostrar', check('lineNumbers', 'Números de línea'), check('usages', 'Usos encima de cada función y clase'), check('inlayHints', 'Tipos y nombres de parámetros dentro del código'),
        check('sticky', 'Mantener arriba la función actual'), check('guides', 'Guías de sangría'), check('whitespace', 'Espacios y tabuladores'), check('minimap', 'Minimapa'), check('wrap', 'Ajustar las líneas largas')),
      group('Sangría', number('tabSize', 'Espacios por nivel', 1, 16), check('insertSpaces', 'Usar espacios en lugar de tabuladores'), check('detectIndent', 'Seguir la sangría que ya tenga cada archivo')),
      group('Al escribir', check('autoPopup', 'Sugerencias automáticas'), check('autoClose', 'Cerrar paréntesis y comillas')),
      group('Al guardar', check('autosave', 'Guardar automáticamente'), check('formatOnSave', 'Dar formato al guardar con Ctrl+S'), check('trimOnSave', 'Quitar los espacios al final de las líneas al guardar con Ctrl+S')),
      group('Depuración', check('inlineValues', 'Mostrar los valores de las variables dentro del código'))) },
  ];

  // ---- Keys
  {
    const search = h('input', { type: 'search', placeholder: 'Buscar una acción o un atajo', 'aria-label': 'Buscar atajo', oninput: () => fill() });
    const list = h('div', { class: 'keymap' });
    const effective = (c: ReturnType<typeof commands>[number]) => next.keys[c.id] ?? c.key ?? '';
    const fill = () => {
      const q = search.value.toLowerCase();
      list.replaceChildren(...commands().filter((c) => `${c.name} ${showKey(effective(c))}`.toLowerCase().includes(q)).map((c) => {
        const key = h('button', { type: 'button', title: 'Haz clic y pulsa el nuevo atajo', onclick: () => { key.textContent = 'Pulsa el atajo… (Supr lo quita)'; key.classList.add('recording'); } }, showKey(effective(c)) || 'Sin atajo');
        key.addEventListener('blur', () => fillSoon());
        key.addEventListener('keydown', (e) => {
          if (!key.classList.contains('recording')) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') return fill();
          const k = e.key === 'Delete' ? '' : pressed(e);
          if (e.key !== 'Delete' && !k) return;
          next.keys[c.id] = k;
          fill();
        });
        const clash = effective(c) && commands().find((x) => x !== c && !x.when && !c.when && effective(x) === effective(c));
        return h('div', { class: 'key-row' }, h('span', { class: 'name' }, c.name), clash ? h('span', { class: 'error' }, `También: ${clash.name}`) : null, key,
          next.keys[c.id] !== undefined ? h('button', { type: 'button', onclick: () => { delete next.keys[c.id]; fill(); } }, 'Original') : null);
      }));
    };
    const fillSoon = () => setTimeout(() => { if (!list.contains(document.activeElement)) fill(); }, 150);
    fill();
    pages.push({ name: 'Atajos', el: h('div', {}, search, note('El navegador se reserva algunos, como Ctrl+W, Ctrl+T y Ctrl+N; en la app de escritorio funcionan todos.'), list) });
  }

  // ---- Tools
  pages.push({ name: 'Lenguajes', el: h('div', {},
    note('Dan autocompletado, navegación, código de las librerías y depuración. Se instalan en tu carpeta de usuario, en la máquina donde se ejecuta el IDE.'),
    ...tools.map((t) => h('div', { class: 'tool' }, h('div', {}, h('strong', {}, t.name), h('p', { class: 'muted' }, `${t.gives}. Descarga de unos ${t.download_mb} MB.`)),
      t.installed
        ? h('button', { type: 'button', onclick: (e: Event) => attempt(async () => { const b = e.target as HTMLButtonElement; await api.removeTool(t.id); b.disabled = true; b.textContent = 'Quitada'; }) }, 'Quitar')
        : t.on_system ? h('span', { class: 'muted' }, 'Ya está en el sistema')
          : h('button', { type: 'button', disabled: !inProject, title: inProject ? '' : 'Abre antes un proyecto', onclick: (e: Event) => { (e.target as HTMLElement).closest('dialog')!.close(); attempt(() => hooks.install(t.id)); } }, 'Instalar')))) });

  // ---- How each language runs
  {
    // The user's version of a language comes first and hides the built-in one.
    const rows = info.languages.filter((l, i, all) => all.findIndex((x) => x.name === l.name) === i).map((l) => {
      const run = h('input', { value: l.run_windows && info.os === 'windows' ? l.run_windows : l.run, class: 'mono', 'aria-label': `Comando de ${l.name}`, spellcheck: 'false' });
      return { l, run, was: run.value, el: h('div', { class: 'language' }, h('span', { title: l.name }, l.name), h('span', { class: 'muted mono' }, l.ext.map((x) => `.${x}`).join(' ')), run) };
    });
    const added: HTMLInputElement[][] = [];
    const extra = h('div', {});
    const addRow = () => {
      const inputs = [h('input', { placeholder: 'Nombre' }), h('input', { placeholder: 'Extensiones', class: 'mono' }), h('input', { placeholder: 'Comando con {file}', class: 'mono' })];
      added.push(inputs);
      extra.append(h('div', { class: 'language' }, ...inputs));
      inputs[0].focus();
    };
    pages.push({ name: 'Ejecución', el: h('div', {},
      note('Comando para ejecutar un archivo de cada lenguaje. {file} es el archivo, {dir} su carpeta, {name} su nombre sin extensión y {out} una ruta temporal para el programa compilado.'),
      extra, h('button', { type: 'button', onclick: addRow }, 'Añadir lenguaje'), ...rows.map((r) => r.el)),
    save: async () => {
      const fresh: Language[] = added.map((r) => r.map((i) => i.value.trim())).filter(([n, e, c]) => n && e && c)
        .map(([name, ext, run]) => ({ name, ext: ext.split(/[\s,]+/).map((x) => x.replace(/^\./, '')).filter(Boolean), run }));
      const edited = rows.filter((r) => r.run.value !== r.was).map((r) => ({ name: r.l.name, ext: r.l.ext, run: r.run.value }));
      if (!fresh.length && !edited.length) return;
      const names = new Set([...fresh, ...edited].map((l) => l.name));
      await api.saveLanguages([...fresh, ...edited, ...info.custom_languages.filter((l) => !names.has(l.name))]);
    } });
  }

  // ---- Project
  if (own) {
    const python = h('input', { value: own.settings.python, class: 'mono', placeholder: own.python ?? 'python3', spellcheck: 'false' });
    pages.push({ name: 'Proyecto', el: h('div', {},
      group('Python', h('label', { class: 'long' }, 'Intérprete o entorno virtual', python),
        note(`Vacío: usa el entorno (.venv, venv o env) de cada subproyecto y, si no tiene, ${own.python ?? 'el del sistema'}.`))),
    save: async () => {
      if (python.value.trim() === own.settings.python) return;
      await api.saveProjectSettings({ python: python.value.trim() });
      restart();
    } });
    if (git.repo) {
      const get = (key: string) => api.gitRun('config', '--get', key).then((s) => s.trim(), () => '');
      const [name, email] = await Promise.all([get('user.name'), get('user.email')]);
      const nameInput = h('input', { value: name });
      const emailInput = h('input', { value: email });
      pages.push({ name: 'Git', el: h('div', {}, group('Autor de los commits en este repositorio', h('label', {}, 'Nombre', nameInput), h('label', {}, 'Correo', emailInput))),
        save: async () => {
          if (nameInput.value !== name) await api.gitRun('config', 'user.name', nameInput.value);
          if (emailInput.value !== email) await api.gitRun('config', 'user.email', emailInput.value);
        } });
    }
  }

  // ---- Access
  {
    const lan = h('input', { type: 'checkbox', checked: info.settings.lan });
    const port = h('input', { type: 'number', min: '1024', max: '65535', value: String(info.settings.port) });
    pages.push({ name: 'Acceso remoto', el: h('div', {},
      h('p', {}, info.listening_lan ? 'Ahora se puede abrir desde otros equipos de la red con esta dirección:' : 'Ahora solo se puede abrir desde esta máquina, con esta dirección:'),
      h('div', { class: 'url' }, h('input', { value: info.url, readonly: true, 'aria-label': 'Dirección de acceso', class: 'mono' }), h('button', { type: 'button', onclick: () => copy(info.url) }, 'Copiar')),
      note('Quien tenga la dirección puede ejecutar programas en esta máquina. El tráfico va sin cifrar: úsalo solo en redes de confianza.'),
      h('label', { class: 'check' }, lan, 'Permitir otros equipos de la red'), h('label', {}, 'Puerto', port),
      note('Estos dos cambios se aplican la próxima vez que se inicie el IDE.')),
    save: async () => {
      const p = Number(port.value);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('El puerto debe estar entre 1024 y 65535');
      if (lan.checked !== info.settings.lan || p !== info.settings.port) await api.saveSettings({ lan: lan.checked, port: p });
    } });
  }

  const content = h('div', { class: 'settings-page' });
  const nav = h('div', { class: 'settings-nav', role: 'tablist' });
  const show = (p: Page) => {
    content.replaceChildren(p.el);
    content.scrollTop = 0;
    [...nav.children].forEach((b, i) => b.setAttribute('aria-selected', String(pages[i] === p)));
  };
  nav.append(...pages.map((p) => h('button', { type: 'button', role: 'tab', onclick: () => show(p) }, p.name)));
  show(pages.find((p) => p.name === first) ?? pages[0]);
  await dialog({
    title: 'Ajustes', ok: 'Guardar', size: 'settings', body: [h('div', { class: 'settings-body' }, nav, content)],
    submit: async () => {
      for (const p of pages) await p.save?.();
      applyPrefs(next);
    },
  });
}
export const keymapText = () => commands().filter((c) => keyOf(c)).map((c) => [c.name, showKey(keyOf(c))] as const);
