import { api, call, project, TermInfo } from '../api';
import { copy, dialog, h, MenuItem } from '../dom';
import { Row as LiveRow, Trouble, trouble } from '../live/common';
import { guided as withGuide, install, Remedy, troubleBox } from '../live/remedy';
import type { Feed } from '../live/table';
import { field, form, input, select } from '../services/common';
import { adopt } from '../terminal';
import { $s } from '../i18n';

export type Cloud = 'azure' | 'aws' | 'google';
export interface Account { id: string; name: string; detail: string; region: string; current: boolean; off: boolean; read_only: boolean }
export interface Accounts { accounts: Account[]; users: { name: string; current: boolean }[] }
export interface Param { label: string; value: string | null; options: string[]; hint: string; secret: boolean; many: boolean; free: boolean }
export interface Act { does: 'show' | 'tab' | 'hidden' | 'follow' | 'do' | 'tell' | 'new' | 'del' | 'term'; label: string; params: Param[];
  /** That it asks twice, and that its answer is secret. */
  danger: boolean; secret: boolean }
export interface Service { id: string; group: string; name: string; one: string; up: string; dear: boolean; params: Param[]; acts: Act[]; web: string; k8s: string }
export type Vars = { [k: string]: string | Vars };
export interface More { vars: Record<string, string>; secret?: Record<string, string> }
export type Row = LiveRow<More>;
/** An account of a cloud, and how to look at it again when it changes. */
export interface At { cloud: Cloud; account: Account; services: Service[] }
export type Given = { vars?: Vars; params?: Record<string, string | string[]> };

export const CLOUDS: Record<Cloud, { name: string; program: string; tool: string; size: string; account: string; accounts: string }> = {
  azure: { name: 'Azure', program: 'az', tool: 'azure', size: 'unos 100 MB', account: 'suscripción', accounts: 'suscripciones' },
  aws: { name: 'AWS', program: 'aws', tool: 'aws', size: 'unos 80 MB', account: 'perfil', accounts: 'perfiles' },
  google: { name: 'Google Cloud', program: 'gcloud', tool: 'gcloud', size: 'unos 100 MB', account: 'proyecto', accounts: 'proyectos' },
};
export const idOf = (cloud: Cloud, account = '') => `cloud:${cloud}|${account}`;
export const placeOf = (at: At) => `${CLOUDS[at.cloud].name} · ${at.account.name}`;

export async function ask<T = unknown>(cloud: Cloud, op: string, args: object = {}): Promise<T> {
  try { return await call<T>('POST', '/api/cloud', { op, cloud, ...args }); } catch (e) { throw trouble((e as Error).message); }
}
export const about = <T = unknown>(at: At, op: string, args: object = {}) => ask<T>(at.cloud, op, { account: at.account.id, ...args });
/** What to ask twice about, as the server says it: in Spanish. */
const DANGER = /^(Parar|Reiniciar|Desactivar|Quitar|Apagar|Suspender|Pausar|Terminar|Vaciar)/;
const loaded = new Map<Cloud, Promise<Service[]>>();
export function servicesOf(cloud: Cloud): Promise<Service[]> {
  let all = loaded.get(cloud);
  if (!all) { all = ask<Service[]>(cloud, 'services').then((list) => list.map((s) => ({ ...s, name: $s(s.name), one: $s(s.one), group: $s(s.group),
    acts: s.acts.map((a) => ({ ...a, label: $s(a.label), danger: DANGER.test(a.label), secret: /clave|cadena|valores/i.test(a.label) })) }))); loaded.set(cloud, all); all.catch(() => loaded.delete(cloud)); }
  return all;
}
export const run = <T = unknown>(at: At, s: Service, a: Act, given: Given) => about<T>(at, 'run', { service: s.id, act: s.acts.indexOf(a), project: project.root, ...given });
export const plan = (at: At, s: Service, a: Act, given: Given) => about<string>(at, 'plan', { service: s.id, act: s.acts.indexOf(a), project: project.root, ...given });

export async function inTerminal(cloud: Cloud, account: string, title: string, what: string, args: object = {}): Promise<number | null> {
  const info: TermInfo = await api.newTerm({ ...await ask<{ argv?: string[]; env?: Record<string, string> }>(cloud, 'terminal', { account, what, project: project.root, ...args }), title });
  return adopt(info);
}

// ---------- Signing in ----------

export async function signIn(cloud: Cloud, account = '', changed: () => unknown = () => {}): Promise<boolean> {
  if (cloud === 'aws' && !account) return addProfile(changed);
  const way = select([['code', 'Con una dirección y un código, desde cualquier navegador'], ['here', 'En el navegador de la máquina donde se ejecuta el IDE']], ['localhost', '127.0.0.1'].includes(location.hostname) ? 'here' : 'code');
  const tenant = input({ placeholder: 'El de siempre' });
  let done = false;
  await form(`Iniciar sesión en ${CLOUDS[cloud].name}`, 'Continuar', [field('Cómo', way), cloud === 'azure' ? field('Directorio (tenant)', tenant) : null, h('p', { class: 'muted' }, 'Se sigue en el terminal. La sesión la guarda el programa de la nube, no el IDE.')], () => { done = true; });
  if (!done || (await inTerminal(cloud, account, `Entrar en ${CLOUDS[cloud].name}`, 'sign_in', { here: way.value === 'here', tenant: tenant.value })) !== 0) return false;
  await changed();
  return true;
}
/** A profile of AWS. What is secret is written in the terminal, and the IDE does not see it. */
export async function addProfile(changed: () => unknown): Promise<boolean> {
  const name = input({ value: 'default' });
  const how = select([['keys', 'Clave de acceso y clave secreta'], ['sso', 'IAM Identity Center (SSO)'], ['login', 'Mi usuario de la consola de AWS']], 'keys');
  let done = false;
  await form('Añadir un perfil de AWS', 'Continuar', [field('Nombre del perfil', name), field('Cómo entra', how), h('p', { class: 'muted' }, 'Los datos se piden en el terminal y los guarda el programa aws en la carpeta .aws de tu usuario.')], () => { if (!name.value.trim()) throw new Error('Escribe un nombre'); done = true; });
  if (!done || (await inTerminal('aws', '', `Perfil ${name.value.trim()}`, 'profile', { name: name.value, how: how.value })) !== 0) return false;
  await changed();
  return true;
}
const REGIONS = 'us-east-1 us-east-2 us-west-1 us-west-2 ca-central-1 ca-west-1 mx-central-1 sa-east-1 eu-west-1 eu-west-2 eu-west-3 eu-central-1 eu-central-2 eu-north-1 eu-south-1 eu-south-2 me-south-1 me-central-1 il-central-1 af-south-1 ap-south-1 ap-south-2 ap-east-1 ap-southeast-1 ap-southeast-2 ap-southeast-3 ap-southeast-4 ap-southeast-5 ap-southeast-7 ap-northeast-1 ap-northeast-2 ap-northeast-3'.split(' ');
export async function pickRegion(account: Account, changed: (a: Accounts) => unknown): Promise<boolean> {
  const region = input({ value: account.region, placeholder: 'eu-west-1', list: 'aws-regions' });
  return form(`Región de ${account.name}`, 'Usar', [field('Región', region), h('datalist', { id: 'aws-regions' }, ...REGIONS.map((r) => h('option', { value: r }))), h('p', { class: 'muted' }, 'Solo para el IDE: el perfil no se cambia. Vacía, la del perfil.')], async () => changed(await ask<Accounts>('aws', 'set_region', { account: account.id, name: region.value })));
}

// ---------- What to do about an error ----------

const DOCS = 'https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html';
export const hooks = { changed: (_: Cloud): unknown => undefined, accounts: (_: Cloud, __: Accounts): unknown => undefined };
const remedy = (cloud: Cloud, at?: At) => (t: Trouble): Remedy | null => {
  const c = CLOUDS[cloud];
  const enable = (name: string | undefined, text: string): Remedy => ({ text, ...(name && at && !at.account.read_only ? { label: `Activar ${name}`, run: async () => (await inTerminal(cloud, at.account.id, `Activar ${name}`, 'enable', { name })) === 0 } : {}) });
  switch (t.code) {
    case `missing-${c.program}`: return { text: `Para ver ${c.name} hace falta ${c.program}. El IDE puede descargarlo, ${c.size}.`, label: `Instalar ${c.program}`, run: install(c.tool) };
    case 'login': return { text: `No hay una sesión de ${c.name}, o ha caducado.`, label: cloud === 'aws' && !at ? 'Añadir un perfil' : 'Iniciar sesión', run: () => signIn(cloud, at?.account.id, () => hooks.changed(cloud)) };
    case 'region': return at ? { text: 'Este perfil no dice en qué región trabaja.', label: 'Elegir la región', run: () => pickRegion(at.account, (a) => hooks.accounts(cloud, a)), enough: true } : null;
    case 'api': return enable(/\b([a-z0-9-]+\.googleapis\.com)\b/.exec(t.message.replace(/console\.\S+/g, (u) => /[a-z0-9-]+\.googleapis\.com/.exec(u)?.[0] ?? ''))?.[1], 'Este proyecto no tiene activada la API de este servicio. Activarla no cuesta nada por sí solo.');
    case 'provider': return enable(/Microsoft\.\w+/.exec(t.message)?.[0], 'Esta suscripción no tiene activado este servicio. Activarlo no cuesta nada por sí solo.');
    case 'extension': return { text: 'az no conoce esa orden. Si es de una extensión, añádela antes con «extension add --name» y su nombre.' };
    case 'session-manager': return { text: 'Para entrar así hace falta el complemento Session Manager de AWS en la máquina donde se ejecuta el IDE.', label: 'Copiar la dirección de sus instrucciones', run: async () => { await copy(DOCS); return false; } };
    case 'forbidden': return { text: 'Tu usuario no tiene permiso para esto.' };
    case 'unreachable': return { text: `No se llega a ${c.name}. Comprueba la conexión a internet de la máquina donde se ejecuta el IDE.` };
    default: return null;
  }
};
export const troubleView = (e: Error, retry: () => unknown, cloud: Cloud, at?: At) => troubleBox(e, remedy(cloud, at), retry);
export const guided = <T>(work: () => Promise<T>, at: At) => withGuide(work, remedy(at.cloud, at));

export const feed = (at: At): Feed => ({
  open: ({ kind, filter = '' }) => api.socket('/ws/cloud/watch', { cloud: at.cloud, account: at.account.id, service: kind, given: filter }),
  usage: () => null, cpu: String, trouble: (e, retry) => troubleView(e, retry, at.cloud, at),
});

/** Where the web of the cloud shows this. */
export function portal(at: At, id = ''): string | null {
  if (at.cloud === 'azure') return `https://portal.azure.com/#resource${id.startsWith('/subscriptions/') ? id : `/subscriptions/${at.account.id}`}`;
  if (at.cloud === 'google') return id ? null : `https://console.cloud.google.com/home/dashboard?project=${encodeURIComponent(at.account.id)}`;
  return id.startsWith('arn:') ? `https://console.aws.amazon.com/go/view?arn=${encodeURIComponent(id)}` : id ? null : `https://console.aws.amazon.com/?region=${encodeURIComponent(at.account.region)}`;
}
export const visit = (label: string, url: string): MenuItem => ({ label, run: () => { window.open(url, '_blank', 'noopener'); } });
export const showSecret = (title: string, value: string) => dialog({ title, ok: 'Copiar', cancel: 'Cerrar', wide: true, body: [h('pre', { class: 'text-view live-secret', tabindex: '0' }, value)], submit: () => copy(value) });
