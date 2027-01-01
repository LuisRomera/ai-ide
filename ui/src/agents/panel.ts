// The panel of the agents: which ones there are, their conversations, and the one that is open.
import { api, project } from '../api';
import { ask, attempt, confirm, fileIcon, h, icon, iconButton, menu, MenuItem, menuUnder, toast } from '../dom';
import { $s, locale } from '../i18n';
import { onActive, onCursor } from '../tabs';
import { runCommand } from '../terminal';
import { about, agents, type Agent, type Kept, type Listing, type Live } from './api';
import { Chat, memory, remember } from './chat';
import { editProvider, install, instructions, manage, signIn } from './setup';

const title = h('span', { class: 'panel-title' });
const back = iconButton('back', 'Todas las conversaciones', () => attempt(showList));
const more = iconButton('more', 'Más', () => attempt(moreMenu));
const body = h('div', { class: 'agent-body' });
export const agentsPanel = h('div', { class: 'panel agents' }, h('header', {}, back, title, iconButton('plus', 'Conversación nueva', () => attempt(() => begin())), more), body);
/** How many conversations wait for the user, for the button of the panel. */
export const waitingCount = h('span', { class: 'count' });
export const panelHooks = { show: () => {}, visible: () => false };

let listing: Listing = { agents: [], providers: [], custom: [], instructions: [] };
let live: Live[] = [];
let chat: Chat | null = null;
/** The one being seen. */
let open: { agent: Agent; id: string } | null = null;
let view = 0;

const load = async () => (listing = await agents<Listing>('list', { root: project.root }));
const agentOf = (id: string) => listing.agents.find((a) => a.id === id);
const chosen = () => agentOf(memory.agent ?? '') ?? listing.agents.find((a) => a.installed) ?? listing.agents[0];
const PLACE = () => `ai-ide.agent.${project.root}`;
const titleOf = (t: string) => t || 'Conversación nueva';

let heard = () => {};
/** When the server has told for the first time which ones are open. */
const known = new Promise<void>((r) => { heard = r; });

/** Follows all the conversations, also those not being seen, to tell when one needs something. */
export function watchAgents() {
  const socket = api.socket('/ws/agents');
  socket.onmessage = (e) => {
    const now = (JSON.parse(e.data) as Live[]).filter((l) => l.root === project.root);
    for (const l of now) {
      const was = live.find((x) => x.id === l.id)?.state;
      if (!was || was === l.state || (open?.id === l.id && panelHooks.visible() && document.hasFocus())) continue;
      const see = { label: 'Ver', run: () => { panelHooks.show(); return openLive(l); } };
      if (l.state === 'waiting') toast(`«${titleOf(l.title)}» te pregunta algo`, 'info', see);
      else if (l.state === 'idle' && ['working', 'waiting'].includes(was)) toast(`«${titleOf(l.title)}» ha terminado`, 'info', see);
    }
    live = now;
    heard();
    const waiting = now.filter((l) => l.state === 'waiting').length;
    waitingCount.textContent = waiting ? String(waiting) : '';
    if (!chat && panelHooks.visible()) drawSessions();
  };
  socket.onclose = () => setTimeout(watchAgents, 3000);
}

let started = false;
for (const on of [onActive, onCursor]) on.push(() => chat?.drawShelf());
export async function loadAgents() {
  if (started) { if (chat) chat.focus(); return; }
  started = true;
  await Promise.all([load(), known]);
  const last = JSON.parse(localStorage.getItem(PLACE()) ?? 'null') as { agent: string; id: string; session: string } | null;
  const agent = last && agentOf(last.agent);
  // After reloading the page the conversation goes on where it was.
  if (agent && last && live.some((l) => l.id === last.id)) return enter(agent, last.id);
  await showList();
}

// ---------- The list ----------

const filter = h('input', { type: 'search', placeholder: 'Buscar conversaciones', 'aria-label': 'Buscar conversaciones', spellcheck: 'false', oninput: () => drawSessions() });
const sessions = h('div', { class: 'agent-sessions' });
let kept: Kept[] = [];

function leave() {
  chat?.close();
  chat = null;
  open = null;
}
async function showList() {
  leave();
  localStorage.removeItem(PLACE());
  title.textContent = 'Agentes';
  back.hidden = true;
  await load();
  drawList();
  await loadSessions();
}
function drawList() {
  const a = chosen();
  const pick = h('div', { class: 'agent-pick', role: 'tablist', 'aria-label': 'Agente' }, ...listing.agents.map((x) => h('button', { role: 'tab', 'aria-selected': String(x === a), onclick: () => { memory.agent = x.id; remember(); kept = []; drawList(); attempt(loadSessions); } }, x.name, x.installed ? null : h('small', {}, x.kind === 'api' ? 'sin configurar' : 'sin instalar'))));
  let first: HTMLElement;
  if (a.kind === 'api' && !a.installed) {
    first = h('div', { class: 'agent-card' }, h('p', {}, 'Usa cualquier modelo con su API: Claude, GPT, Gemini, Mistral, DeepSeek, Grok… o uno que se ejecute en tu máquina con Ollama o LM Studio.'),
      h('button', { class: 'primary', onclick: () => attempt(async () => { if (await editProvider()) await showList(); }) }, 'Añadir un proveedor…'));
  } else if (!a.installed) {
    first = h('div', { class: 'agent-card' }, h('p', {}, a.install ? `${a.name} no está instalado en la máquina donde se ejecuta el IDE.` : `No se encuentra el programa de ${a.name}.`),
      a.install ? h('code', { class: 'mono' }, a.install) : null,
      h('div', { class: 'buttons' }, a.install ? h('button', { class: 'primary', onclick: (e: Event) => attempt(async () => { const b = e.target as HTMLButtonElement; b.disabled = true; try { if (await install(a)) { toast(`${a.name} está instalado`); await showList(); } } finally { b.disabled = false; } }) }, `Instalar ${a.name}`) : null,
        h('button', { onclick: () => attempt(showList) }, 'Volver a mirar')));
  } else first = h('button', { class: 'primary agent-new', onclick: () => attempt(() => begin()) }, icon('plus'), 'Conversación nueva');
  const files = listing.instructions.filter((i) => i.exists || /^(CLAUDE|AGENTS)\.md$/.test(i.path));
  body.replaceChildren(pick, first, h('div', { class: 'search-box' }, filter), sessions,
    h('div', { class: 'agent-files' }, h('span', { class: 'muted' }, 'Instrucciones del proyecto'), ...files.map((i) => h('button', { class: 'agent-chip', title: i.exists ? `Abrir ${i.path}` : `Crear ${i.path}`, onclick: () => attempt(async () => { await instructions(i, files); await load(); if (!chat) drawList(); }) },
      fileIcon(i.path), h('span', { class: 'name' }, i.path), h('small', { class: 'muted' }, i.exists ? (i.lines === 1 ? '1 línea' : `${i.lines} líneas`) : 'crear')))));
  drawSessions();
}
async function loadSessions() {
  const a = chosen();
  const mine = ++view;
  if (!a.installed) { kept = []; return drawSessions(); }
  if (!kept.length) sessions.replaceChildren(h('p', { class: 'hint' }, 'Buscando conversaciones…'));
  try {
    const found = await about<Kept[]>('sessions', a.id);
    if (mine !== view) return;
    kept = found;
    if (!chat) drawSessions();
  } catch (e) {
    if (mine !== view || chat) return;
    kept = [];
    sessions.replaceChildren(h('p', { class: 'hint' }, (e as Error).message), ...(a.login ? [h('div', { class: 'agent-card' }, h('button', { onclick: () => attempt(async () => { await signIn(a); await showList(); }) }, `Entrar en ${a.name}`))] : []));
  }
}
const STATES: Record<string, string> = { starting: 'arrancando', working: 'trabajando', waiting: 'te pregunta algo', idle: 'abierta', ended: 'terminada' };
function when(ms: number) {
  const d = new Date(ms);
  const days = (new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000;
  return days < 1 ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString(locale, { day: 'numeric', month: 'short', ...(days > 300 ? { year: 'numeric' as const } : {}) });
}
function drawSessions() {
  if (!filter.parentElement) return; // the list has not been drawn yet
  const a = chosen();
  const q = filter.value.trim().toLowerCase();
  const fits = (t: string) => titleOf(t).toLowerCase().includes(q);
  const running = live.filter((l) => l.agent === a.id && !l.empty && fits(l.title));
  const rest = kept.filter((s) => !running.some((l) => l.session === s.session) && fits(s.title));
  const row = (name: string, side: string, state: string, go: () => unknown, items: () => (MenuItem | null)[]) => {
    const el = h('div', { class: 'agent-session', 'data-state': state }, h('button', { class: 'link', title: name, onclick: () => attempt(go) }, h('i', { class: 'agent-dot' }), h('span', { class: 'name' }, name), h('span', { class: 'muted' }, side)),
      iconButton('more', `Más sobre ${name}`, (e) => menuUnder(e.currentTarget as HTMLElement, items())));
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(e.clientX, e.clientY, items()); });
    return el;
  };
  filter.parentElement.hidden = !kept.length && !running.length;
  sessions.replaceChildren(
    ...running.map((l) => row(titleOf(l.title), STATES[l.state] ?? '', l.state, () => openLive(l), () => actions(a, l.session, l.title, l.id))),
    ...rest.slice(0, 200).map((s) => row(titleOf(s.title), s.busy ? 'en uso en otro sitio' : s.updated ? when(s.updated) : '', s.busy ? 'busy' : '', () => resume(a, s.session, s.title), () => actions(a, s.session, s.title))),
    ...(a.installed && !running.length && !rest.length ? [h('p', { class: 'hint' }, q ? 'Ninguna conversación se llama así' : 'Todavía no hay conversaciones en este proyecto')] : []));
}

/** What can be done with a conversation, open or not. */
function actions(a: Agent, session: string, name: string, id?: string): (MenuItem | null)[] {
  const gone = async () => { if (!id || open?.id === id) await showList(); else await loadSessions(); };
  return [
    ...(a.renames && session ? [{ label: 'Cambiar el nombre…', run: () => ask('Cambiar el nombre', 'Nombre', name, async (t) => { await about('rename', a.id, { session, title: t }); if (!chat) await loadSessions(); }) }] : []),
    ...(session && a.kind !== 'acp' ? [{ label: 'Seguir en una copia', run: () => resume(a, session, name, true) }] : []),
    ...(session && a.resume ? [{ label: 'Abrir en el terminal', run: async () => { if (id) { await agents('close', { id }); if (open?.id === id) await showList(); } await runCommand(a.name, `${a.resume} ${session}`, ''); } }] : []),
    ...(id ? [{ label: 'Cerrar', run: async () => { await agents('close', { id }); await gone(); } }] : []),
    ...(session ? [null, { label: 'Borrar…', danger: true, run: async () => {
      if (!await confirm('Borrar la conversación', `¿Borrar «${titleOf(name)}»? No se puede recuperar. Los cambios hechos en los archivos se quedan.`, 'Borrar')) return;
      if (id) await agents('close', { id });
      await about('delete', a.id, { session });
      await gone();
    } }] : []),
  ];
}
function moreMenu() {
  const a = open?.agent ?? chosen();
  const m = chat?.meta;
  const has = (o: string) => m?.orders?.some((x) => x.name === o);
  const say = (text: string) => chat!.talk.do({ do: 'prompt', text, images: [] });
  const items: (MenuItem | null)[] = [
    ...(chat && m ? [...actions(a, m.session, m.title, open!.id), null, { label: 'Copiar la conversación', run: () => chat!.copyAll() },
      ...(has('compact') ? [{ label: 'Resumir para dejar sitio', run: () => say('/compact') }] : []), null] : []),
    { label: 'Modelos y agentes…', run: async () => { await manage(load); if (!chat) await showList(); } },
    ...(a.installed && a.login ? [{ label: `Entrar en ${a.name} con otra cuenta`, run: async () => { await signIn(a); if (!chat) await showList(); } }] : []),
    ...(a.installed && a.install ? [{ label: `Actualizar ${a.name}`, run: async () => { if (await install(a)) toast(`${a.name} está al día`); } }] : []),
  ];
  menuUnder(more, items);
}

// ---------- One of them ----------

function enter(a: Agent, id: string) {
  leave();
  open = { agent: a, id };
  const mine: Chat = new Chat(id, a, {
    head: () => {
      if (chat !== mine) return;
      const m = mine.meta;
      title.textContent = title.title = m.session && m.title ? $s(m.title) : a.name;
      localStorage.setItem(PLACE(), JSON.stringify({ agent: a.id, id, session: m.session }));
    },
    gone: () => { if (chat === mine) attempt(showList); },
    signIn: () => attempt(async () => { const { session: s, title: t } = mine.meta; await signIn(a); await agents('close', { id }); await (s && mine.talk.items.size ? resume(a, s, t) : begin(a)); }),
    again: () => attempt(async () => { const { session: s, title: t } = mine.meta; await agents('close', { id }); await (s ? resume(a, s, t) : begin(a)); }),
  });
  chat = mine;
  title.textContent = a.name;
  back.hidden = false;
  body.replaceChildren(mine.el);
  mine.focus();
}
async function openLive(l: Live) {
  if (open?.id === l.id) return chat!.focus();
  if (!listing.agents.length) await load();
  const a = agentOf(l.agent);
  if (a) enter(a, l.id);
}
async function start(a: Agent, how: object) {
  const id = await about<string>('open', a.id, { start: { choices: memory.choices[a.id] ?? {}, ...how } });
  enter(a, id);
}
async function resume(a: Agent, session: string, name = '', fork = false) {
  const already = !fork && live.find((l) => l.agent === a.id && l.session === session);
  await (already ? openLive(already) : start(a, { session, fork, title: name }));
}
async function begin(a = open?.agent ?? chosen()) {
  if (!a.installed) return showList();
  // The one that has nothing yet will do.
  if (chat && chat.talk.items.size === 0 && chat.meta.state === 'idle') return chat.focus();
  await start(a, {});
}

/** Opens the panel with what is selected in the editor ready to ask about it. */
export async function askAbout(text = '', selected = true) {
  panelHooks.show();
  if (!started) await loadAgents();
  if (!chat) await begin();
  if (!chat) return;
  if (text) (chat as Chat).write(text);
  if (selected) (chat as Chat).withSelection();
}
export async function newTalk() { panelHooks.show(); if (!started) await loadAgents(); await begin(); }
