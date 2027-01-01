/** The AI that is asked for small things, such as a message or a configuration. */
import { agents, type Agent, type Listing } from './agents/api';
import { panelHooks } from './agents/panel';
import { project } from './api';
import { type MenuItem, toast } from './dom';
import { locale } from './i18n';
import { applyPrefs, prefs } from './prefs';

const CLAUDE = [['haiku', 'Haiku, el más rápido'], ['sonnet', 'Sonnet'], ['opus', 'Opus'], ['', 'El que tenga Claude Code']];

export const listing = () => agents<Listing>('list', { root: project.root });
const openAgentSetup = () => { document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((d) => d.close()); panelHooks.show(); };
const usable = (l: Listing) => l.agents.filter((a) => (a.kind === 'api' ? l.providers.length > 0 : a.installed));
const pick = (all: Agent[]) => all.find((a) => a.id === prefs.commitAgent) ?? all.find((a) => a.id === 'claude') ?? all.find((a) => a.kind === 'api') ?? all[0];

/** The one chosen is of one agent: the others do not know it. */
const modelOf = (a: Agent) => (prefs.commitAgent === a.id ? prefs.commitModel : a.id === 'claude' ? 'haiku' : '');

/** What goes with each question; nothing, and a notice, if there is no AI. */
export async function chosenAi() {
  const agent = pick(usable(await listing()));
  if (agent) return { agent: agent.id, root: project.root, model: modelOf(agent), language: new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) };
  toast('Hace falta Claude Code, Antigravity, OpenCode o un modelo por API.', 'info', { label: 'Configurar', run: openAgentSetup });
  return null;
}

/** To choose it, with its model. */
export function whichAi(l: Listing): MenuItem {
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
  return all.length ? { label: 'Con qué IA', sub: () => all.map(models) } : { label: 'Configurar una IA…', run: openAgentSetup };
}
