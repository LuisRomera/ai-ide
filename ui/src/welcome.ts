import { api, basename, Info } from './api';
import { attempt, dialog, h, icon } from './dom';
import { openSettings } from './settings';
import { shell } from './windows';

export function goTo(root: string) {
  const s = shell();
  if (!s) location.href = `/#${encodeURI(root)}`; // from the window of a file
  else if (root) s.open(root, window);
  else s.close(window);
}

export async function chooseProject(start: string) {
  const path = h('input', { value: start, 'aria-label': 'Carpeta del proyecto', spellcheck: 'false', class: 'mono' });
  const list = h('div', { class: 'browse', role: 'list' });
  const note = h('p', { class: 'hint', role: 'status' });
  const sep = start.includes('\\') ? '\\' : '/';
  const show = async (dir: string) => {
    try {
      const b = await api.browse(dir);
      path.value = b.path;
      note.textContent = b.dirs.length ? '' : 'No hay subcarpetas.';
      const row = (name: string, to: string) => h('button', { type: 'button', role: 'listitem', onclick: () => show(to) }, icon('folder'), name);
      list.replaceChildren(...(b.parent ? [row('..', b.parent)] : []), ...b.dirs.map((d) => row(d, b.path.replace(/[\\/]$/, '') + sep + d)));
      list.scrollTop = 0;
    } catch (e) {
      list.replaceChildren();
      note.textContent = `${(e as Error).message}. Si la abres, se creará.`;
    }
  };
  path.addEventListener('change', () => void show(path.value));
  void show(start);
  let root = '';
  const ok = await dialog({
    title: 'Abrir o crear un proyecto', ok: 'Abrir esta carpeta', wide: true, body: [path, list, note],
    submit: async () => { root = (await api.open(path.value.trim(), true)).root; },
  });
  if (ok) goTo(root);
}

export function welcome(info: Info): HTMLElement {
  return h('div', { class: 'welcome' },
    h('div', {},
      h('h1', {}, 'AI IDE'),
      h('p', { class: 'muted' }, `Versión ${info.version} · ${info.os} ${info.arch}`),
      h('div', { class: 'buttons' },
        h('button', { class: 'primary', onclick: () => attempt(() => chooseProject(info.home)) }, 'Abrir o crear un proyecto'),
        h('button', { onclick: () => attempt(openSettings) }, 'Ajustes')),
      info.recent.length ? h('h2', {}, 'Recientes') : null,
      h('div', { class: 'recent' }, ...info.recent.map((p) => h('button', { onclick: () => goTo(p) },
        icon('folder'), h('span', { class: 'name' }, basename(p.replaceAll('\\', '/')) || p), h('span', { class: 'dir' }, p))))));
}
