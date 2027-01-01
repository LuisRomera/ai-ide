/** The message of a commit, written or finished by the AI that the user has. */
import { agents } from './agents/api';
import { chosenAi, listing, whichAi } from './ai';
import { api, ApiError } from './api';
import { ask, attempt, h, iconButton, menu, type MenuItem, toast } from './dom';
import { applyPrefs, prefs } from './prefs';

const KINDS = ['feat', 'fix', 'docs', 'refactor', 'perf', 'test', 'build', 'ci', 'chore'];

/** Puts a text as if it had been typed, so that it can be undone. */
function put(area: HTMLTextAreaElement, text: string) {
  area.focus();
  area.select();
  if (!document.execCommand('insertText', false, text)) area.value = text;
  area.dispatchEvent(new Event('input'));
}

export function writeBar(area: HTMLTextAreaElement, what: () => { paths: string[]; amend: boolean }): HTMLElement {
  let running: AbortController | null = null;
  const write = async () => {
    if (running) return running.abort();
    const { paths, amend } = what();
    if (!paths.length && !amend) return toast('Selecciona al menos un archivo');
    const ai = await chosenAi();
    if (!ai) return;
    const begun = area.value;
    running = new AbortController();
    draw();
    try {
      const text = await agents<string>('message', { ...ai, paths, amend, begun, hint: prefs.commitHint }, running.signal);
      // What has been written meanwhile is not lost.
      if (area.value === begun) put(area, text); else toast('Has cambiado el mensaje mientras se escribía.', 'info', { label: 'Usar el de la IA', run: () => put(area, text) });
    } catch (e) { if (!running?.signal.aborted) throw e instanceof ApiError ? e : new Error(String(e)); } finally { running = null; draw(); }
  };
  const go = iconButton('agent', 'Escribir o completar el mensaje con IA (Ctrl+Espacio)', () => attempt(write));
  const more = iconButton('down', 'Opciones del mensaje', () => attempt(async () => { const r = more.getBoundingClientRect(); menu(r.left, r.top - 4, await options(area)); }));
  const bar = h('div', { class: 'write-bar' }, go, more);
  const draw = () => { bar.classList.toggle('busy', !!running); go.title = running ? 'Detener' : 'Escribir o completar el mensaje con IA (Ctrl+Espacio)'; go.setAttribute('aria-label', go.title); area.placeholder = running ? 'La IA está escribiendo el mensaje…' : 'Mensaje del commit'; };
  area.addEventListener('keydown', (e) => { if (e.ctrlKey && e.code === 'Space') { e.preventDefault(); attempt(write); } });
  return bar;
}
async function options(area: HTMLTextAreaElement): Promise<(MenuItem | null)[]> {
  const [l, log] = await Promise.all([listing(), api.gitRun('log', '-10', '--no-merges', '--format=%B%x00').catch(() => '')]);
  const which = whichAi(l);
  const old = log.split('\0').map((m) => m.trim()).filter(Boolean);
  return [
    which,
    { label: 'Instrucciones para los mensajes…', checked: !!prefs.commitHint, run: () => ask('Instrucciones para los mensajes', 'Por ejemplo: en inglés, con el número de la tarea', prefs.commitHint, (v) => applyPrefs({ commitHint: v.trim() }), 'Guardar', undefined, true) },
    null,
    { label: 'Tipo de cambio', sub: () => KINDS.map((k) => ({ label: k, run: () => put(area, `${k}: ${area.value.replace(/^[a-z]+(\([^)]*\))?!?: ?/, '')}`) })) },
    ...(old.length ? [{ label: 'Mensajes anteriores', sub: () => old.map((m) => ({ label: m.split('\n')[0].slice(0, 70), run: () => put(area, m) })) }] : []),
  ];
}
