import { api, Language, project } from './api';
import { keyText } from './commands';
import { copy, dialog, h, attempt } from './dom';
import { git } from './git';
import { keymapPage } from './keymap';
import { hooks } from './lsp';
import { chooseEnv } from './python';
import { openThemes, themeOptions } from './themepage';
import { applyPrefs, defaults, Prefs, prefs } from './prefs';
import { LANGUAGES, $s } from './i18n';
import { saveAll } from './docs';

type Page = { name: string; el: HTMLElement; save?: () => unknown };

export async function openSettings(first = 'Apariencia') {
  const inProject = !!project.root;
  const [info, tools, own] = await Promise.all([api.info(), api.tools(), inProject ? api.pythonCurrent('') : null]);
  const next: Prefs = { ...prefs, keys: { ...prefs.keys } };

  const check = (key: keyof Prefs, text: string) => {
    const box = h('input', { type: 'checkbox', checked: next[key], onchange: () => { (next[key] as boolean) = box.checked; } });
    return h('label', { class: 'check' }, box, text);
  };
  const number = (key: 'fontSize' | 'lineHeight' | 'tabSize' | 'gitFetch', text: string, min: number, max: number, step = 1) => {
    const input = h('input', { type: 'number', min, max, step, value: String(next[key]), onchange: () => { next[key] = Math.min(max, Math.max(min, input.value === '' || Number.isNaN(Number(input.value)) ? defaults[key] : Number(input.value))); } });
    return h('label', {}, text, input);
  };
  const group = (title: string, ...children: (Node | null)[]) => h('fieldset', {}, h('legend', {}, title), ...children);
  const note = (text: string) => h('p', { class: 'muted' }, text);

  const themeSelect = h('select', { onchange: () => { next.theme = themeSelect.value; both.hidden = next.theme !== 'system'; } }, h('option', { value: 'system' }, 'El del sistema'), ...themeOptions());
  themeSelect.value = next.theme;
  const forNight = h('select', { onchange: () => { next.themeDark = forNight.value; } }, ...themeOptions('dark'));
  forNight.value = next.themeDark;
  const forDay = h('select', { onchange: () => { next.themeLight = forDay.value; } }, ...themeOptions('light'));
  forDay.value = next.themeLight;
  const both = h('div', { hidden: next.theme !== 'system' }, h('label', {}, 'Cuando el sistema está oscuro', forNight), h('label', {}, 'Cuando el sistema está claro', forDay));
  const font = h('input', { value: next.font, onchange: () => { next.font = font.value.trim() || defaults.font; } });

  const languageSelect = h('select', { onchange: () => { next.language = languageSelect.value; } }, h('option', { value: 'auto' }, 'Automático: el del navegador'), ...Object.entries(LANGUAGES).map(([id, name]) => h('option', { value: id, lang: id }, name)));
  languageSelect.value = next.language;

  const pages: Page[] = [
    { name: 'Apariencia', el: h('div', {},
      group('Idioma', h('label', {}, 'Idioma', languageSelect), note('Al cambiarlo se guardan los archivos y se vuelve a cargar el IDE.')),
      group('Tema', h('label', {}, 'Tema', themeSelect), both, inProject ? h('button', { type: 'button', onclick: (e: Event) => { (e.target as HTMLElement).closest('dialog')!.close(); openThemes(); } }, 'Ver y editar los temas…') : null),
      group('Letra', h('label', {}, 'Tipo de letra', font), number('fontSize', 'Tamaño', 8, 32), number('lineHeight', 'Alto de línea', 1, 3, 0.1), check('ligatures', 'Unir símbolos como => y != (ligaduras)'))) },
    { name: 'Editor', el: h('div', {},
      group('Mostrar', check('lineNumbers', 'Números de línea'), check('usages', 'Usos encima de cada función y clase'), check('inlayHints', 'Tipos y nombres de parámetros dentro del código'),
        check('sticky', 'Mantener arriba la función actual'), check('guides', 'Guías de sangría'), check('whitespace', 'Espacios y tabuladores'), check('minimap', 'Minimapa'), check('wrap', 'Ajustar las líneas largas')),
      group('Sangría', number('tabSize', 'Espacios por nivel', 1, 16), check('insertSpaces', 'Usar espacios en lugar de tabuladores'), check('detectIndent', 'Seguir la sangría que ya tenga cada archivo')),
      group('Al escribir', check('autoPopup', 'Sugerencias automáticas'), check('autoClose', 'Cerrar paréntesis y comillas')),
      group('Git', check('gitBlame', 'Quién cambió la línea, al final de ella'), check('gitMarks', 'Marcas en el margen de lo que ha cambiado'), number('gitFetch', 'Mirar cada cuántos minutos si hay algo nuevo (0, nunca)', 0, 1440)),
      group('SonarLint', check('sonar', 'Buscar errores y código confuso mientras escribo')),
      group('Al guardar', check('autosave', 'Guardar automáticamente'), check('formatOnSave', `Dar formato al guardar con ${keyText('save')}`), check('trimOnSave', `Quitar los espacios al final de las líneas al guardar con ${keyText('save')}`)),
      group('Depuración', check('inlineValues', 'Mostrar los valores de las variables dentro del código'))) },
  ];

  pages.push({ name: 'Atajos', el: keymapPage(next.keys) });

  // ---- Tools
  pages.push({ name: 'Lenguajes', el: h('div', {},
    note('Dan autocompletado, navegación, código de las librerías y depuración. Se instalan en tu carpeta de usuario, en la máquina donde se ejecuta el IDE.'),
    ...tools.map((t) => h('div', { class: 'tool' }, h('div', {}, h('strong', {}, $s(t.name)), h('p', { class: 'muted' }, `${$s(t.gives)}. Descarga de unos ${t.download_mb} MB.`)),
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
    pages.push({ name: 'Proyecto', el: h('div', {},
      group('Python', h('p', {}, own.env ? `Python ${own.env.version}: ${own.env.value}` : 'No se encuentra Python.'),
        h('button', { type: 'button', onclick: () => attempt(() => chooseEnv()) }, 'Entorno de Python…'),
        note('Cada subproyecto puede tener el suyo. Lo usan el autocompletado, Ejecutar, Depurar y los terminales.'))) });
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
      const spoken = prefs.language;
      applyPrefs(next);
      if (next.language !== spoken) { await saveAll(); (top ?? window).location.reload(); }
    },
  });
}
