import { keyText } from '../commands';
import { attempt, confirm, copy, h, icon, iconButton, MenuItem } from '../dom';
import { forgetRows, label, openRow, row } from '../database';
import { trouble } from '../live/common';
import { field, form, input, select } from '../services/common';
import { dropPages } from '../tabs';
import { about, ask, Engine, Engines, guided, idOf, inTerminal, isLocal, KINDS, titleOf, troubleView } from './engine';
import { build, clean, composeDown, composeFile, create, isCompose, isDockerfile, listPage, newContainer } from './pages';

const tree = h('div', { class: 'db-tree', role: 'tree', 'aria-label': 'Docker' });
export const dockerPanel = h('section', { class: 'panel' },
  h('header', {}, h('span', { class: 'panel-title' }, 'Docker'), iconButton('plus', 'Conectar al Docker de otra máquina', () => attempt(addEngine)), iconButton('refresh', 'Actualizar', () => attempt(refresh))), tree);

let known: Engines | null = null;
let loading: Promise<void> | null = null;
export function loadDocker(): Promise<void> {
  if (known) return Promise.resolve();
  return (loading ??= read().finally(() => { loading = null; }));
}
async function read() {
  if (!known) tree.replaceChildren(h('p', { class: 'hint' }, 'Buscando Docker…'));
  try {
    const now = await ask<Engines>('contexts');
    set(now);
    // With just one there is nothing to choose.
    if (now.contexts.length === 1) attempt(() => openRow(idOf(now.contexts[0])));
  } catch (e) { tree.replaceChildren(troubleView(e as Error, read)); }
}
function set(e: Engines) {
  known = e;
  e.contexts.forEach((x) => forgetRows(idOf(x)));
  if (!e.docker) return tree.replaceChildren(troubleView(trouble('missing-docker|'), refresh));
  tree.replaceChildren(...e.contexts.map(engineRow));
  tree.querySelector<HTMLElement>('.row')?.setAttribute('tabindex', '0');
}
async function refresh() { known = null; await loadDocker(); }
async function again(e: Engine) { set(known!); await openRow(idOf(e)); }

function engineRow(e: Engine): HTMLElement {
  const el = row(idOf(e), 0, [icon('docker'), ...label(titleOf(e), e.read_only ? 'solo lectura' : isLocal(e) && e.context !== 'default' ? 'local' : isLocal(e) ? '' : e.host.replace(/^\w+:\/\//, ''))], {
    title: `${e.context}\n${e.host}${e.description ? `\n${e.description}` : ''}`,
    load: async () => {
      try { await about(e, 'version'); } catch (err) { return [troubleView(err as Error, () => again(e), e)]; }
      el.firstElementChild!.classList.add('connected');
      return KINDS.map(([kind, name, sign]) => row(`${idOf(e)}/${kind}`, 1, [icon(sign), ...label(name)], { quick: true, open: () => listPage(e, kind),
        menu: () => [{ label: 'Abrir', key: keyText('list-open'), run: () => listPage(e, kind) }, ...(kind === 'compose' ? [] : [{ label: kind === 'images' ? 'Bajar una imagen…' : 'Crear…', disabled: e.read_only, run: () => create(e, kind) }])] }));
    },
    menu: () => engineMenu(e),
  });
  return el;
}
const engineMenu = (e: Engine): (MenuItem | null)[] => [
  { label: 'Crear un contenedor…', disabled: e.read_only, run: () => newContainer(e) }, { label: 'Bajar una imagen…', disabled: e.read_only, run: () => create(e, 'images') },
  { label: 'Iniciar sesión en un registro…', run: async () => { const r = input({ placeholder: 'Docker Hub' }); await form('Iniciar sesión en un registro', 'Continuar', [field('Registro', r), h('p', { class: 'muted' }, 'El usuario y la contraseña se piden en el terminal.')], () => { attempt(() => inTerminal(e, 'Entrar en el registro', 'login', { registry: r.value.trim() })); }); } },
  { label: 'Abrir un terminal con este Docker', run: () => guided(() => inTerminal(e, titleOf(e), 'shell'), e) }, null,
  { label: 'Liberar espacio…', disabled: e.read_only, run: () => clean(e) },
  { label: 'Solo lectura', checked: e.read_only, run: async () => { const now = await about<Engines>(e, 'read_only', { on: !e.read_only }); dropPages(`${idOf(e)}/`); set(now); } },
  { label: 'Copiar la dirección', run: () => copy(e.host) }, { label: 'Volver a conectar', run: () => again(e) }, null,
  { label: 'Quitar…', danger: true, disabled: e.context === 'default', run: async () => {
    if (!(await confirm('Quitar el Docker', `Se quitará el contexto ${e.context}, también para el programa docker de esta máquina. La otra máquina no se toca.`, 'Quitar'))) return;
    dropPages(`${idOf(e)}/`);
    forgetRows(idOf(e), true);
    set(await about<Engines>(e, 'remove_context'));
  } }];

export async function addEngine() {
  await loadDocker();
  if (!known?.docker) return;
  const way = select([['ssh', 'Por SSH'], ['tcp', 'Por TCP']], 'ssh', { onchange: () => fill() });
  const [name, host, certs] = [input({ placeholder: 'servidor' }), input(), input({ placeholder: '~/.docker/servidor' })];
  const body = h('div', { class: 'db-form' });
  const fill = () => {
    const ssh = way.value === 'ssh';
    host.placeholder = ssh ? 'usuario@192.168.1.20' : '192.168.1.20:2376';
    body.replaceChildren(field(ssh ? 'Usuario y máquina' : 'Máquina y puerto', host), ...(ssh ? [h('p', { class: 'muted' }, 'Entra con tu clave de SSH, desde la máquina donde se ejecuta el IDE. Allí tu usuario tiene que poder usar Docker.')]
      : [field('Carpeta con ca.pem, cert.pem y key.pem', certs), h('p', { class: 'muted' }, 'Sin certificados, cualquiera de esa red puede usar ese Docker, que es como ser su administrador.')]));
  };
  fill();
  await form('Conectar al Docker de otra máquina', 'Conectar', [field('Nombre', name), field('Cómo', way), body], async () => {
    const at = host.value.trim().replace(/^\w+:\/\//, '');
    if (!at) throw new Error('Escribe la máquina');
    const called = name.value.trim() || at.replace(/^.*@/, '').replace(/[^\w.-]/g, '-');
    set(await ask<Engines>('add_context', { name: called, host: `${way.value}://${at}`, certs: way.value === 'tcp' ? certs.value : '' }));
    attempt(() => openRow(`docker:${called}`));
  });
}

/** For the menus of a file: only those that Docker understands. */
export function dockerFile(path: string, absolute: (p: string) => string): (MenuItem | null)[] {
  const run = (f: (e: Engine, file: string) => unknown) => async () => {
    await loadDocker();
    const e = known?.contexts.find((x) => x.current) ?? known?.contexts[0];
    if (!e) throw new Error('No hay ningún Docker. Mira el panel de Docker.');
    if (e.read_only) throw new Error(`${titleOf(e)} está en solo lectura`);
    await f(e, absolute(path));
  };
  if (isCompose(path)) return [{ label: 'Docker Compose', sub: () => [{ label: 'Levantar (up)', run: run((e, f) => composeFile(e, f, 'up')) }, { label: 'Construir y levantar', run: run((e, f) => composeFile(e, f, 'rebuild')) }, { label: 'Bajar las imágenes nuevas', run: run((e, f) => composeFile(e, f, 'pull')) }, null, { label: 'Quitar (down)…', danger: true, run: run(composeDown) }] }];
  return isDockerfile(path) ? [{ label: 'Construir la imagen…', run: run(build) }] : [];
}
