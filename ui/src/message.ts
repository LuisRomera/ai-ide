/** The message of a commit, written or finished by the AI that the user has. */
import { api, ApiError, project } from './api';
import { agents, type Agent, type Listing } from './agents/api';
import { panelHooks } from './agents/panel';
import { ask, attempt, h, iconButton, menu, type MenuItem, toast } from './dom';
import { locale } from './i18n';
import { applyPrefs, prefs } from './prefs';

const CLAUDE = [['haiku', 'Haiku, el más rápido'], ['sonnet', 'Sonnet'], ['opus', 'Opus'], ['', 'El que tenga Claude Code']];
const KINDS = ['feat', 'fix', 'docs', 'refactor', 'perf', 'test', 'build', 'ci', 'chore'];

const listing = () => agents<Listing>('list', { root: project.root });
const openAgentSetup = () => panelHooks.show();
const usable = (l: Listing) => l.agents.filter((a) => (a.kind === 'api' ? l.providers.length > 0 : a.installed));
const pick = (all: Agent[]) => all.find((a) => a.id === prefs.commitAgent) ?? all.find((a) => a.id === 'claude') ?? all.find((a) => a.kind === 'api') ?? all[0];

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
    const all = usable(await listing());
    const agent = pick(all);
    if (!agent) return toast('Para escribir el mensaje hace falta Claude Code, Antigravity, OpenCode o un modelo por API.', 'info', { label: 'Configurar', run: openAgentSetup });
    const begun = area.value;
    running = new AbortController();
    draw();
    try {
      const text = await agents<string>('message', { agent: agent.id, root: project.root, model: modelOf(agent), paths, amend, begun, hint: prefs.commitHint, language: new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) }, running.signal);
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
/** The one chosen is of one agent: the others do not know it. */
const modelOf = (a: Agent) => (prefs.commitAgent === a.id ? prefs.commitModel : a.id === 'claude' ? 'haiku' : '');

async function options(area: HTMLTextAreaElement): Promise<(MenuItem | null)[]> {
  const [l, log] = await Promise.all([listing(), api.gitRun('log', '-10', '--no-merges', '--format=%B%x00').catch(() => '')]);
  const all = usable(l);
  const now = pick(all);
  const set = (a: Agent, model: string) => applyPrefs({ commitAgent: a.id, commitModel: model });
  const models = (a: Agent): MenuItem => {
    const on = a === now;
    if (a.id === 'claude') return { label: a.name, checked: on, sub: () => CLAUDE.map(([v, name]) => ({ label: name, checked: on && modelOf(a) === v, run: () => set(a, v) })) };
    if (a.kind !== 'api') return { label: a.name, checked: on, run: () => set(a, '') };
    return { label: a.name, checked: on, sub: () => l.providers.map((p) => ({ label: p.name, checked: on && prefs.commitModel.startsWith(`${p.id}:`), run: async () => {
      const found = await agents<{ id: string; name: string }[]>('models', { provider: p });
      const { choose } = await import('./git');
      const name = await choose(p.name, 'Modelo', found.map((m) => m.name), 'Elegir');
      if (name) set(a, `${p.id}:${found.find((m) => m.name === name)!.id}`);
    } })) };
  };
  const old = log.split('\0').map((m) => m.trim()).filter(Boolean);
  return [
    ...(all.length ? [{ label: 'Con qué IA', sub: () => all.map(models) }] : [{ label: 'Configurar una IA…', run: openAgentSetup }]),
    { label: 'Instrucciones para los mensajes…', checked: !!prefs.commitHint, run: () => ask('Instrucciones para los mensajes', 'Por ejemplo: en inglés, con el número de la tarea', prefs.commitHint, (v) => applyPrefs({ commitHint: v.trim() }), 'Guardar', undefined, true) },
    null,
    { label: 'Tipo de cambio', sub: () => KINDS.map((k) => ({ label: k, run: () => put(area, `${k}: ${area.value.replace(/^[a-z]+(\([^)]*\))?!?: ?/, '')}`) })) },
    ...(old.length ? [{ label: 'Mensajes anteriores', sub: () => old.map((m) => ({ label: m.split('\n')[0].slice(0, 70), run: () => put(area, m) })) }] : []),
  ];
}
