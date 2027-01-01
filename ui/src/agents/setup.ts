// What is needed before using an agent: installing it, signing in, and who serves the models.
import { api, project } from '../api';
import { attempt, confirm, dialog, h, iconButton, toast } from '../dom';
import { button, field, form, input, select } from '../services/common';
import { openFile } from '../tabs';
import { runCommand } from '../terminal';
import { refreshDirs } from '../tree';
import { agents, type Agent, type Custom, type Instructions, type Listing, type Provider } from './api';

export async function install(a: Agent) {
  const s = await runCommand(`Instalar ${a.name}`, a.install, '');
  const code = await s.finished;
  if (code) toast(`No se ha podido instalar ${a.name}. Mira en el terminal qué ha pasado.`, 'error');
  return !code;
}
export async function signIn(a: Agent) {
  const s = await runCommand(`Entrar en ${a.name}`, a.login, '');
  await s.finished;
}

const SERVERS: [string, string, string][] = [
  ['Anthropic (Claude)', 'anthropic', 'https://api.anthropic.com'], ['OpenAI', 'openai', 'https://api.openai.com/v1'], ['Google (Gemini)', 'openai', 'https://generativelanguage.googleapis.com/v1beta/openai'],
  ['OpenRouter', 'openai', 'https://openrouter.ai/api/v1'], ['Mistral', 'openai', 'https://api.mistral.ai/v1'], ['DeepSeek', 'openai', 'https://api.deepseek.com/v1'], ['xAI (Grok)', 'openai', 'https://api.x.ai/v1'],
  ['Groq', 'openai', 'https://api.groq.com/openai/v1'], ['Together', 'openai', 'https://api.together.xyz/v1'], ['Ollama', 'openai', 'http://127.0.0.1:11434/v1'], ['LM Studio', 'openai', 'http://127.0.0.1:1234/v1'],
];

/** Adds a provider or changes one. */
export async function editProvider(old?: Provider): Promise<boolean> {
  const p = old ?? { id: '', name: SERVERS[0][0], kind: 'anthropic', url: SERVERS[0][2], key: '', models: [], context: 0 };
  const which = select([...SERVERS.map(([n], i) => [String(i), n] as [string, string]), ['', 'Otro, compatible con OpenAI o con Claude']], String(SERVERS.findIndex((s) => s[2] === p.url)).replace('-1', ''));
  const name = input({ value: p.name });
  const kind = select([['openai', 'Como OpenAI'], ['anthropic', 'Como Claude']], p.kind);
  const url = input({ value: p.url, placeholder: 'https://…/v1' });
  const key = input({ type: 'password', value: p.key });
  const models = input({ value: p.models.join(', ') });
  const context = input({ value: p.context ? String(p.context) : '', inputmode: 'numeric' });
  const hint = h('p', { class: 'hint' });
  const result = h('p', { class: 'hint', role: 'status' });
  const draw = () => {
    hint.textContent = kind.value === 'anthropic'
      ? 'Sin clave se usa la de ANTHROPIC_API_KEY o la sesión de «ant auth login». Claude Opus 5.6 necesita que tu organización permita guardar los datos 30 días. Si un modelo rechaza una petición por seguridad, responde otro modelo de Claude.'
      : 'La clave se guarda solo en la máquina donde se ejecuta el IDE. También puedes escribir $NOMBRE para usar una variable de entorno. Los modelos de Ollama y LM Studio no necesitan clave.';
  };
  which.onchange = () => {
    const s = SERVERS[Number(which.value)];
    if (which.value && s) { name.value = s[0]; kind.value = s[1]; url.value = s[2]; } else { name.value = ''; url.value = ''; kind.value = 'openai'; url.focus(); }
    draw();
  };
  kind.onchange = draw;
  draw();
  const now = (): Provider => ({ id: p.id, name: name.value.trim() || url.value, kind: kind.value, url: url.value.trim().replace(/\/+$/, ''), key: key.value.trim(), models: models.value.split(',').map((m) => m.trim()).filter(Boolean), context: Number(context.value.replace(/\D/g, '')) || 0 });
  const test = button('Probar', async () => {
    result.textContent = 'Preguntando qué modelos hay…';
    try { const m = await agents<{ name: string }[]>('models', { provider: now() }); result.textContent = m.length === 1 ? `Funciona: 1 modelo, ${m[0].name}` : `Funciona: ${m.length} modelos`; } catch (e) { result.textContent = (e as Error).message; }
  });
  return form(old ? 'Proveedor de modelos' : 'Añadir un proveedor de modelos', 'Guardar', [
    field('Proveedor de modelos', which), field('Nombre', name), field('Dirección', url), field('Habla', kind), field('Clave de la API', key),
    field('Otros modelos, separados por comas (si no los enseña en su lista)', models), field('Tamaño del contexto en tokens (si no lo dice)', context), hint, h('div', { class: 'buttons' }, test), result,
  ], async () => {
    if (!url.value.trim()) throw new Error('Escribe la dirección');
    await agents('save_provider', { provider: now() });
  });
}

export async function editCustom(old?: Custom): Promise<boolean> {
  const name = input({ value: old?.name ?? '' });
  const command = input({ value: old?.command ?? '', class: 'mono', placeholder: 'gemini --acp' });
  return form(old ? 'Agente propio' : 'Añadir otro agente', 'Guardar', [
    field('Nombre', name), field('Comando', command), h('p', { class: 'hint' }, 'Sirve cualquier agente que entienda el Agent Client Protocol (ACP). El comando es el que lo pone a hablar por ese protocolo.'),
  ], async () => {
    if (!name.value.trim() || !command.value.trim()) throw new Error('Escribe el nombre y el comando');
    await agents('save_custom', { custom: { id: old?.id ?? '', name: name.value.trim(), command: command.value.trim() } });
  });
}

/** The providers and the agents of the user. */
export async function manage(listing: () => Promise<Listing>): Promise<void> {
  const list = h('div', { class: 'agent-manage' });
  const draw = async () => {
    const l = await listing();
    const row = (title: string, about: string, edit: () => Promise<boolean>, id: string) => h('div', { class: 'agent-manage-row' }, h('div', {}, h('b', {}, title), h('span', { class: 'muted' }, about)),
      button('Cambiar', async () => { if (await edit()) await draw(); }), iconButton('close', `Quitar ${title}`, () => attempt(async () => { if (await confirm('Quitar', `¿Quitar ${title}? Sus conversaciones no se borran.`, 'Quitar')) { await agents('forget', { id }); await draw(); } })));
    list.replaceChildren(
      h('h3', {}, 'Modelos por API'), ...l.providers.map((p) => row(p.name, p.url, () => editProvider(p), p.id)), button('Añadir un proveedor…', async () => { if (await editProvider()) await draw(); }),
      h('h3', {}, 'Otros agentes'), ...l.custom.map((c) => row(c.name, c.command, () => editCustom(c), c.id)), button('Añadir otro agente…', async () => { if (await editCustom()) await draw(); }));
  };
  await draw();
  await dialog({ title: 'Modelos y agentes', body: [list], ok: 'Cerrar', cancel: '', wide: true });
}

/** Opens a file of instructions, or begins it. */
export async function instructions(i: Instructions, all: Instructions[]) {
  if (!i.exists) {
    const other = all.find((x) => x.exists && x.path !== i.path && /^(CLAUDE|AGENTS)\.md$/.test(x.path));
    const text = i.path === 'CLAUDE.md' && other ? `@${other.path}\n` : `# ${project.name}\n\nCosas que un agente tiene que saber para trabajar en este proyecto: cómo se compila y se prueba, qué estilo sigue el código y qué no hay que tocar.\n`;
    await api.write(i.path, text, null);
    await refreshDirs(['']);
  }
  await openFile(i.path);
}
