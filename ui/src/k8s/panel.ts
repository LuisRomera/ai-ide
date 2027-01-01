import { keyText } from '../commands';
import { attempt, confirm, copy, h, icon, iconButton, MenuItem, toast } from '../dom';
import { forgetRows, label, openRow, row } from '../database';
import { area, button, field, form, input, select } from '../services/common';
import { dropPages } from '../tabs';
import { about, allKinds, ask, Context, Contexts, GROUPS, guided, hooks, idOf, inTerminal, namespaceOf, NAMES, onNamespace, pickNamespace, PROVIDERS, troubleView } from './cluster';
import { trouble } from '../live/common';
import { applyFile, createPage, listPage } from './pages';

const tree = h('div', { class: 'db-tree', role: 'tree', 'aria-label': 'Clústeres de Kubernetes' });
export const kubernetesPanel = h('section', { class: 'panel' },
  h('header', {}, h('span', { class: 'panel-title' }, 'Kubernetes'), iconButton('plus', 'Añadir un clúster', () => attempt(addCluster)), iconButton('refresh', 'Actualizar', () => attempt(refresh))), tree);

let known: Contexts | null = null;
let loading: Promise<void> | null = null;
export function loadClusters(): Promise<void> {
  if (known) return Promise.resolve();
  return (loading ??= read().finally(() => { loading = null; }));
}
async function read() {
  if (!known) tree.replaceChildren(h('p', { class: 'hint' }, 'Buscando clústeres…'));
  try { set(await ask<Contexts>('contexts')); } catch (e) { tree.replaceChildren(troubleView(e as Error, read)); }
}
function set(c: Contexts) {
  known = c;
  c.contexts.forEach((x) => forgetRows(idOf(x)));
  draw();
}
async function refresh() { known = null; await loadClusters(); }

function draw() {
  const { contexts, kubectl, failed } = known!;
  if (!kubectl) return tree.replaceChildren(troubleView(trouble('missing-kubectl|'), refresh));
  const bad = failed.map((f) => h('p', { class: 'hint' }, `No se puede leer ${f.file || 'tu kubeconfig'}: ${trouble(f.error).message}`));
  if (!contexts.length) return tree.replaceChildren(h('div', { class: 'hint' }, h('p', {}, 'No hay ningún clúster en el kubeconfig de esta máquina. Añade uno de Azure, AWS o Google, o un archivo kubeconfig.'), h('button', { class: 'primary', onclick: () => attempt(addCluster) }, 'Añadir un clúster')), ...bad);
  tree.replaceChildren(...contexts.map(clusterRow), ...bad);
  tree.querySelector<HTMLElement>('.row')?.setAttribute('tabindex', '0');
}

function clusterRow(c: Context): HTMLElement {
  const id = idOf(c);
  const detail = [PROVIDERS[c.provider] === c.context ? '' : PROVIDERS[c.provider], c.read_only ? 'solo lectura' : ''].filter(Boolean).join(' · ');
  const el = row(id, 0, [icon('kubernetes'), ...label(c.context, detail)], {
    title: `${c.context}\n${c.server}${c.file ? `\n${c.file}` : ''}`,
    load: async () => {
      // Asking something is what tells whether one can get in.
      try { await about(c, 'version'); } catch (e) { return [troubleView(e as Error, async () => { forgetRows(id); draw(); await openRow(id); }, c)]; }
      el.firstElementChild!.classList.add('connected');
      return inside(c);
    },
    menu: () => clusterMenu(c),
  });
  return el;
}

const kindRow = (c: Context, id: string, name: string, depth: number) => row(`${idOf(c)}/${id}`, depth, [icon(id === 'secrets' ? 'key' : 'table'), ...label(name)], { quick: true, open: () => listPage(c, id),
  menu: () => [{ label: 'Abrir', key: keyText('list-open'), run: () => listPage(c, id) }, ...(id === 'events' ? [] : [{ label: 'Crear…', disabled: c.read_only, run: () => createPage(c, id) }])] });

function inside(c: Context): HTMLElement[] {
  const id = idOf(c);
  const where = h('span', { class: 'name' }, namespaceOf(c) || 'Todos');
  const place = row(`${id}/namespace`, 1, [icon('folder'), where, h('span', { class: 'dir' }, 'namespace')], { quick: true, open: () => pickNamespace(c), title: 'Clic para ver otro namespace' });
  places.set(id, () => { where.textContent = namespaceOf(c) || 'Todos'; });
  return [place,
    ...GROUPS.map(([name, sign, kinds]) => row(`${id}/${name}`, 1, [icon(sign), ...label(name)], { load: async () => kinds.map(([k, title]) => kindRow(c, k, title, 2)) })),
    kindRow(c, 'nodes', 'Nodos', 1), kindRow(c, 'namespaces', 'Namespaces', 1), kindRow(c, 'events', 'Eventos', 1),
    row(`${id}/more`, 1, [icon('more'), ...label('Los demás tipos')], { load: async () => (await allKinds(c)).filter((k) => !NAMES.has(k.id) && !/^(events\.events|componentstatuses)|\.metrics\.k8s\.io$/.test(k.id))
      .sort((a, b) => a.kind.localeCompare(b.kind)).map((k) => { const r = kindRow(c, k.id, k.kind, 2); if (k.group) r.firstElementChild!.append(h('span', { class: 'dir' }, k.group)); return r; }) })];
}
const places = new Map<string, () => void>();
onNamespace.push((c) => places.get(idOf(c))?.());

function clusterMenu(c: Context): (MenuItem | null)[] {
  return [
    { label: 'Elegir el namespace…', run: () => pickNamespace(c) },
    { label: 'Nuevo namespace…', disabled: c.read_only, run: () => createPage(c, 'namespaces') },
    { label: 'Crear desde YAML…', disabled: c.read_only, run: () => createPage(c, 'deployments.apps') },
    { label: 'Abrir un terminal con este clúster', run: () => guided(() => inTerminal(c, c.context, 'shell'), c) }, null,
    { label: 'Solo lectura', checked: c.read_only, run: async () => { set(await about<Contexts>(c, 'read_only', { on: !c.read_only })); dropPages(`${idOf(c)}/`); } },
    { label: 'Copiar la dirección', run: () => copy(c.server) },
    { label: 'Volver a conectar', run: async () => { forgetRows(idOf(c)); draw(); await openRow(idOf(c)); } }, null,
    { label: 'Quitar…', danger: true, disabled: !c.file, run: async () => {
      const own = c.file.startsWith(known!.own);
      const same = known!.contexts.filter((x) => x.file === c.file).length;
      if (!(await confirm('Quitar el clúster', `${c.context} dejará de salir aquí${same > 1 ? `, con los otros ${same - 1} de su archivo` : ''}. El clúster no se toca${own ? '; se borra la copia de su acceso que guardó el IDE' : ', ni el archivo'}.`, 'Quitar'))) return;
      known!.contexts.filter((x) => x.file === c.file).forEach((x) => { dropPages(`${idOf(x)}/`); forgetRows(idOf(x), true); });
      set(await about<Contexts>(c, 'forget'));
    } }];
}

interface Found { name: string; group?: string; region?: string; version?: string; account?: string }

export async function addCluster() {
  await loadClusters();
  if (!known) return;
  if (!known.kubectl) return draw();
  const way = select([['aks', 'Azure (AKS)'], ['eks', 'AWS (EKS)'], ['gke', 'Google Cloud (GKE)'], ['text', 'Pegar un kubeconfig'], ['file', 'Archivo kubeconfig']], 'aks', { onchange: () => fill() });
  const profile = input();
  const region = input({ placeholder: 'eu-west-1' });
  const name = input({ placeholder: 'produccion' });
  const text = area('', 10, { placeholder: 'apiVersion: v1\nkind: Config\n…', 'aria-label': 'Kubeconfig' });
  const path = input({ placeholder: '~/clusters/mi-cluster.yaml' });
  const list = h('select', { size: '7', 'aria-label': 'Clústeres' });
  const note = h('div', { class: 'db-note' });
  const body = h('div', { class: 'db-form' });
  let found: Found[] = [];
  const PROGRAM: Record<string, string> = { aks: 'az', eks: 'aws', gke: 'gcloud' };
  const search = button('Buscar mis clústeres', async () => {
    note.className = 'db-note';
    note.textContent = 'Buscando…';
    list.replaceChildren();
    const kind = way.value;
    try {
      found = await ask<Found[]>('cloud', { provider: kind, profile: profile.value.trim(), region: region.value.trim() });
      if (way.value !== kind) return;
      list.replaceChildren(...found.map((f, i) => h('option', { value: String(i), selected: i === 0 }, [f.name, f.group, f.region, f.version].filter(Boolean).join(' · '))));
      note.textContent = found.length ? '' : `No hay ninguno${kind === 'eks' ? ' en esa región' : ''}.`;
    } catch (e) {
      if (way.value === kind) note.replaceChildren(troubleView(e as Error, () => search.click()));
    }
  });
  const fill = () => {
    found = [];
    list.replaceChildren();
    note.replaceChildren();
    const w = way.value;
    const cloud = w in PROGRAM;
    if (cloud && !known!.programs[PROGRAM[w]]) note.replaceChildren(troubleView(trouble(`missing-${PROGRAM[w]}|`), () => attempt(async () => { known = await ask<Contexts>('contexts'); fill(); })));
    body.replaceChildren(...(w === 'text' ? [field('Nombre', name), field('Contenido', text), h('p', { class: 'muted' }, 'Se guarda en la carpeta de configuración del IDE, con permisos solo para tu usuario.')]
      : w === 'file' ? [field('Ruta, en la máquina donde se ejecuta el IDE', path)]
        : [w === 'eks' ? h('div', { class: 'db-access' }, field('Región', region), field('Perfil (si no es el de siempre)', profile)) : field(w === 'aks' ? 'Suscripción (si no es la de siempre)' : 'Proyecto (si no es el de siempre)', profile), search, list]));
  };
  fill();
  await form('Añadir un clúster', 'Añadir', [field('De dónde', way), body, note], async () => {
    const w = way.value;
    const before = new Set(known!.contexts.map(idOf));
    let now: Contexts;
    try {
      if (w === 'text') now = await ask<Contexts>('add_text', { name: name.value, text: text.value });
      else if (w === 'file') now = await ask<Contexts>('add_file', { path: path.value });
      else {
        const f = found[Number(list.value)];
        if (!list.value || !f) throw new Error('Busca tus clústeres y elige uno');
        now = await ask<Contexts>('cloud_add', { provider: w, name: f.name, group: f.group ?? '', account: f.account ?? '', profile: profile.value.trim(), region: f.region ?? '' });
      }
    } catch (e) { note.replaceChildren(troubleView(e as Error, () => {})); throw e; }
    set(now);
    const fresh = now.contexts.find((c) => !before.has(idOf(c)));
    if (fresh) attempt(() => openRow(idOf(fresh))); else toast('Ese clúster ya estaba.');
  });
}

/** A cluster found in the panel of a cloud. */
hooks.cluster = async (args) => {
  await loadClusters();
  if (!known) return;
  const before = new Set(known.contexts.map(idOf));
  const now = await guided(() => ask<Contexts>('cloud_add', args));
  set(now);
  const c = now.contexts.find((x) => !before.has(idOf(x)));
  hooks.openLink('panel:kubernetes');
  if (c) await openRow(idOf(c)); else toast('Ese clúster ya estaba en el panel de Kubernetes.');
};

export async function applyYaml(name: string, text: string) {
  await loadClusters();
  if (!known?.kubectl) throw new Error('Falta kubectl. Se instala desde el panel de Kubernetes.');
  await applyFile(name, text, known.contexts);
}
export { hooks as k8sHooks };
