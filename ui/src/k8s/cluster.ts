import { call } from '../api';
import { Row as LiveRow, Trouble, trouble } from '../live/common';
import { command, guided as withGuide, install, Remedy, troubleBox } from '../live/remedy';
import type { Feed } from '../live/table';
import { copy, dialog, h } from '../dom';
import { adopt } from '../terminal';
import { api, project, TermInfo } from '../api';

/** `file` is empty for the contexts that `kubectl` has by itself. */
export interface Cluster { file: string; context: string }
export interface Context extends Cluster { server: string; namespace: string; current: boolean; provider: string; read_only: boolean }
export interface Contexts { kubectl: boolean; contexts: Context[]; failed: { file: string; error: string }[]; own: string; programs: Record<string, boolean> }
export interface Kind { id: string; kind: string; group: string; namespaced: boolean }
export type Row = LiveRow<More>;
export interface More { containers?: string[]; init?: string[]; ports?: [number, string | null][]; restarts?: number; node?: string; replicas?: number; labels?: string; suspended?: boolean; closed?: boolean; cpu?: number; memory?: number }

export { hooks } from '../live/remedy';

export const idOf = (c: Cluster) => `k8s:${c.file}|${c.context}`;
export const plain = ({ file, context }: Cluster): Cluster => ({ file, context });
export const isLocal = (c: Context) => ['minikube', 'local'].includes(c.provider);
export const PROVIDERS: Record<string, string> = { aks: 'Azure (AKS)', eks: 'AWS (EKS)', gke: 'Google (GKE)', minikube: 'minikube', local: 'local' };

export async function ask<T = string>(op: string, args: object = {}): Promise<T> {
  try { return await call<T>('POST', '/api/k8s', { op, ...args }); } catch (e) { throw trouble((e as Error).message); }
}
export const about = <T = string>(c: Cluster, op: string, args: object = {}) => ask<T>(op, { cluster: plain(c), ...args });

/** A terminal with what the server says. */
export async function newTerminal(c: Cluster, title: string, what: string, args: object = {}): Promise<TermInfo> {
  return api.newTerm({ ...await about<{ argv?: string[]; env?: Record<string, string> }>(c, 'terminal', { what, ...args }), title });
}
export const inTerminal = async (c: Cluster, title: string, what: string, args: object = {}): Promise<number | null> => adopt(await newTerminal(c, title, what, args));

const DOCS: Record<string, string> = {
  az: 'https://learn.microsoft.com/cli/azure/install-azure-cli', aws: 'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html', gcloud: 'https://cloud.google.com/sdk/docs/install',
};

function remedy(e: Trouble, c?: Context): Remedy | null {
  switch (e.code) {
    case 'missing-kubectl': return { text: 'Para conectarse a Kubernetes hace falta kubectl. El IDE puede descargarlo, unos 55 MB.', label: 'Instalar kubectl', run: install('kubectl') };
    case 'kubelogin': case 'missing-kubelogin': return { text: 'Este clúster de Azure usa cuentas de Microsoft Entra, y para eso hace falta kubelogin.', label: 'Instalar kubelogin', run: install('kubelogin') };
    case 'missing-az': case 'missing-aws': case 'missing-gcloud': {
      const name = e.code.slice(8);
      return { text: `Hace falta ${name} en la máquina donde se ejecuta el IDE. También puedes pegar un kubeconfig que ya funcione.`, label: 'Copiar la dirección de sus instrucciones', run: async () => { await copy(DOCS[name]); return false; } };
    }
    case 'az-login': return { text: 'La sesión de Azure ha caducado o no se ha iniciado. En el terminal saldrán una dirección y un código para entrar.', label: 'Iniciar sesión en Azure', run: command('Entrar en Azure', 'az login --use-device-code') };
    case 'aws-sso': return { text: 'La sesión de AWS ha caducado. En el terminal saldrán una dirección y un código para entrar.', label: 'Iniciar sesión en AWS', run: command('Entrar en AWS', 'aws sso login --use-device-code') };
    case 'aws': return { text: 'AWS no tiene credenciales válidas en esta máquina.', label: 'Configurar AWS', run: command('Configurar AWS', 'aws configure') };
    case 'gcloud': return { text: 'Falta la sesión de Google Cloud, o su complemento gke-gcloud-auth-plugin.', label: 'Iniciar sesión en Google', run: command('Entrar en Google', 'gcloud auth login --no-launch-browser') };
    case 'credentials': return { text: 'El clúster no acepta las credenciales de este kubeconfig, o no las tiene. Pide uno nuevo a quien lo administra, o vuelve a añadir el clúster.' };
    case 'forbidden': return { text: 'Tu usuario no tiene permiso para esto en el clúster.' };
    case 'sign-in': return c ? { text: 'En el terminal saldrán una dirección y un código para entrar.', label: 'Iniciar sesión', run: async () => (await inTerminal(c, `Entrar en ${c.context}`, 'sign_in')) === 0 } : null;
    case 'unreachable': return c?.provider === 'minikube' ? { text: 'minikube no responde. Puede que esté parado.', label: 'Arrancar minikube', run: command('minikube', `minikube start -p ${c.context.replace(/[^\w.-]/g, '')}`) }
      : { text: 'No se llega al clúster. Si es privado, comprueba la VPN de la máquina donde se ejecuta el IDE; si no, que esté encendido.' };
    default: return null;
  }
}
export const troubleView = (e: Error, retry: () => unknown, c?: Context) => troubleBox(e, (t) => remedy(t, c), retry);
export const guided = <T>(work: () => Promise<T>, c?: Context) => withGuide(work, (t) => remedy(t, c));

// ---------- The namespace on view, for each cluster ----------

const place = (c: Cluster) => `ai-ide.k8s:${project.root}:${idOf(c)}`;
const chosen = new Map<string, string>();
export const onNamespace: ((c: Cluster) => void)[] = [];
/** Empty for all. */
export const namespaceOf = (c: Context) => chosen.get(idOf(c)) ?? localStorage.getItem(place(c)) ?? c.namespace;
export function setNamespace(c: Context, ns: string) {
  if (namespaceOf(c) === ns) return;
  chosen.set(idOf(c), ns);
  localStorage.setItem(place(c), ns);
  onNamespace.forEach((f) => f(c));
}
export async function pickNamespace(c: Context) {
  const all = await guided(() => about<string[]>(c, 'namespaces').catch((e) => { if (e.code === 'forbidden') return null; throw e; }), c);
  const search = h('input', { placeholder: all ? 'Buscar' : 'Nombre', 'aria-label': 'Buscar un namespace', spellcheck: 'false', autocomplete: 'off' });
  const names = [['', 'Todos los namespaces'], ...(all ?? []).map((n) => [n, n])];
  const list = h('select', { size: '12', 'aria-label': 'Namespaces', ondblclick: () => list.form!.requestSubmit() });
  const fill = () => {
    list.replaceChildren(...names.filter(([, t]) => t.toLowerCase().includes(search.value.trim().toLowerCase())).map(([v, t]) => h('option', { value: v }, t)));
    list.value = namespaceOf(c);
    if (list.selectedIndex < 0) list.selectedIndex = 0;
  };
  search.addEventListener('input', fill);
  search.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) { e.preventDefault(); list.selectedIndex = Math.max(0, Math.min(list.options.length - 1, list.selectedIndex + step)); }
  });
  fill();
  await dialog({ title: `Namespace de ${c.context}`, ok: 'Ver', body: [h('div', { class: 'db-form' }, all ? null : h('p', {}, 'Tu usuario no puede ver la lista de namespaces. Escribe el nombre del tuyo.'), search, all ? list : null)],
    submit: () => setNamespace(c, all ? list.value : search.value.trim()) });
}

// ---------- Kinds ----------

export const GROUPS: [string, string, [string, string][]][] = [
  ['Cargas', 'queue', [['pods', 'Pods'], ['deployments.apps', 'Deployments'], ['statefulsets.apps', 'StatefulSets'], ['daemonsets.apps', 'DaemonSets'], ['replicasets.apps', 'ReplicaSets'], ['jobs.batch', 'Jobs'], ['cronjobs.batch', 'CronJobs'], ['horizontalpodautoscalers.autoscaling', 'Autoescalado']]],
  ['Red', 'usages', [['services', 'Services'], ['ingresses.networking.k8s.io', 'Ingresses'], ['networkpolicies.networking.k8s.io', 'NetworkPolicies']]],
  ['Configuración', 'settings', [['configmaps', 'ConfigMaps'], ['secrets', 'Secrets'], ['serviceaccounts', 'ServiceAccounts']]],
  ['Almacenamiento', 'database', [['persistentvolumeclaims', 'PersistentVolumeClaims'], ['persistentvolumes', 'PersistentVolumes'], ['storageclasses.storage.k8s.io', 'StorageClasses']]],
];
export const NAMES = new Map([...GROUPS.flatMap((g) => g[2]), ['nodes', 'Nodos'], ['namespaces', 'Namespaces'], ['events', 'Eventos']] as [string, string][]);
const GLOBAL = new Set(['nodes', 'namespaces', 'persistentvolumes', 'storageclasses.storage.k8s.io']);
const others = new Map<string, Kind>();
export async function allKinds(c: Cluster): Promise<Kind[]> {
  const all = await about<Kind[]>(c, 'kinds');
  for (const k of all) others.set(k.id, k);
  return all;
}
export const kindName = (id: string) => NAMES.get(id) ?? others.get(id)?.kind ?? id;
export const isNamespaced = (id: string) => (others.has(id) ? others.get(id)!.namespaced : !GLOBAL.has(id));
/** The singular, for titles and questions. */
export const singular = (id: string) => ({ nodes: 'nodo', namespaces: 'namespace', events: 'evento', 'horizontalpodautoscalers.autoscaling': 'autoescalado' } as Record<string, string>)[id] ?? others.get(id)?.kind ?? kindName(id).replace(/(ss)es$/, '$1').replace(/([^s])s$/, '$1');

/** What the lists need to know about a cluster. */
export const feed = (c: Context): Feed => ({
  open: ({ kind, ns = '', labels = '', node = '' }) => api.socket('/ws/k8s/watch', { ...plain(c), kind, ns, labels, node }),
  usage: ({ kind, ns = '' }) => (['pods', 'nodes'].includes(kind) ? about(c, 'metrics', { kind, ns }) : null),
  cpu: (n) => `${Math.round(n * 1000)} m`,
  places: isNamespaced,
  trouble: (e, retry) => troubleView(e, retry, c),
  order: (kind) => (kind === 'events' ? { name: 'Visto', down: true } : { name: 'Nombre', down: false }),
  bare: (kind) => kind === 'events',
});
