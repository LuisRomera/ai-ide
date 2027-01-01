import { forgetRows, label, openRow, row } from '../database';
import { attempt, copy, h, icon, iconButton, MenuItem, toast } from '../dom';
import { input } from '../services/common';
import { dropPages } from '../tabs';
import { Account, Accounts, addProfile, ask, At, Cloud, CLOUDS, hooks, idOf, inTerminal, pickRegion, portal, servicesOf, signIn, troubleView, visit } from './engine';
import { freePage, listPage } from './pages';

const tree = h('div', { class: 'db-tree', role: 'tree', 'aria-label': 'Nube' });
const search = input({ placeholder: 'Buscar un servicio o una cuenta', 'aria-label': 'Buscar un servicio o una cuenta', oninput: () => attempt(find) });
const found = h('div', { class: 'db-tree', hidden: true });
export const cloudPanel = h('section', { class: 'panel' },
  h('header', {}, h('span', { class: 'panel-title' }, 'Nube'), iconButton('refresh', 'Actualizar', () => attempt(refresh))), h('div', { class: 'cloud-find' }, search), found, tree);

const known = new Map<Cloud, Accounts>();
let drawn = false;
export function loadCloud() {
  if (drawn) return;
  drawn = true;
  draw();
}
function draw() {
  tree.replaceChildren(...(Object.keys(CLOUDS) as Cloud[]).map(cloudRow));
  tree.querySelector<HTMLElement>('.row')?.setAttribute('tabindex', '0');
}
function refresh() {
  known.clear();
  forgetRows('cloud:azure|'); forgetRows('cloud:aws|'); forgetRows('cloud:google|');
  drawn = false;
  loadCloud();
}
/** Its accounts have changed: signed in, another region… */
async function again(cloud: Cloud, now?: Accounts) {
  if (now) known.set(cloud, now); else known.delete(cloud);
  for (const a of now?.accounts ?? []) forgetRows(idOf(cloud, a.id));
  forgetRows(idOf(cloud));
  draw();
  await openRow(idOf(cloud));
}
hooks.changed = (cloud) => again(cloud);
hooks.accounts = (cloud, now) => { now.accounts.forEach((a) => dropPages(`${idOf(cloud, a.id)}/`)); return again(cloud, now); };

function cloudRow(cloud: Cloud): HTMLElement {
  const c = CLOUDS[cloud];
  const el = row(idOf(cloud), 0, [icon('cloud'), ...label(c.name)], {
    load: async () => {
      let all = known.get(cloud);
      if (!all) { try { all = await ask<Accounts>(cloud, 'accounts'); } catch (e) { return [troubleView(e as Error, () => again(cloud), cloud)]; } }
      known.set(cloud, all);
      if (!all.accounts.length) return [h('div', { class: 'hint' }, h('p', {}, cloud === 'aws' ? 'No hay ningún perfil de AWS en esta máquina.' : all.users.length ? `${all.users.map((u) => u.name).join(', ')} no tiene ningún ${c.account}.` : `No has iniciado sesión en ${c.name}.`),
        h('button', { class: 'primary', onclick: () => attempt(() => signIn(cloud, '', () => again(cloud))) }, cloud === 'aws' ? 'Añadir un perfil' : 'Iniciar sesión'))];
      el.firstElementChild!.classList.add('connected');
      return [...all.accounts].sort((a, b) => Number(b.current) - Number(a.current) || Number(a.off) - Number(b.off) || a.name.localeCompare(b.name)).map((a) => accountRow(cloud, a));
    },
    menu: () => cloudMenu(cloud),
  });
  return el;
}
function cloudMenu(cloud: Cloud): (MenuItem | null)[] {
  const users = known.get(cloud)?.users ?? [];
  return [
    ...(cloud === 'aws' ? [{ label: 'Añadir un perfil…', run: () => addProfile(() => again(cloud)) }] : [{ label: users.length ? 'Entrar con otra cuenta…' : 'Iniciar sesión…', run: () => signIn(cloud, '', () => again(cloud)) }]),
    ...(cloud === 'google' && users.length > 1 ? [{ label: 'Usuario', sub: () => users.map((u) => ({ label: u.name, checked: u.current, run: async () => again(cloud, await ask<Accounts>(cloud, 'user', { name: u.name })) })) }] : []),
    { label: 'Volver a leer', run: () => again(cloud) },
    ...(cloud !== 'aws' && users.length ? [null, { label: 'Cerrar la sesión…', danger: true, run: async () => { if ((await inTerminal(cloud, '', `Salir de ${CLOUDS[cloud].name}`, 'sign_out')) === 0) await again(cloud); } }] : [])];
}

function accountRow(cloud: Cloud, a: Account): HTMLElement {
  const id = idOf(cloud, a.id);
  return row(id, 1, [icon('person'), ...label(a.name, [a.current ? 'la de siempre' : '', a.region, a.off ? 'desactivada' : '', a.read_only ? 'solo lectura' : ''].filter(Boolean).join(' · '))], {
    title: `${a.name}\n${a.id}${a.detail ? `\n${a.detail}` : ''}`, menu: () => accountMenu(cloud, a),
    load: async () => {
      const at: At = { cloud, account: a, services: await servicesOf(cloud) };
      const top = at.services.filter((s) => !s.up);
      return [...[...new Set(top.map((s) => s.group))].map((g) => row(`${id}/${g}`, 2, [icon('folder'), ...label(g)], { load: async () => top.filter((s) => s.group === g).map((s) => serviceRow(at, s, 3)) })),
        row(`${id}/free`, 2, [icon('terminal'), ...label('Cualquier otra orden')], { quick: true, open: () => (a.read_only ? toast(`${a.name} está en solo lectura`) : freePage(at)) })];
    },
  });
}
const serviceRow = (at: At, s: At['services'][number], depth: number, detail = '') => row(`${idOf(at.cloud, at.account.id)}/${detail ? 'found/' : ''}${s.id}`, depth, [icon('table'), ...label(s.name, detail)], { quick: true, open: () => listPage(at, s), menu: () => [{ label: 'Abrir', key: 'Intro', run: () => listPage(at, s) }] });

function accountMenu(cloud: Cloud, a: Account): (MenuItem | null)[] {
  const c = CLOUDS[cloud];
  const at: At = { cloud, account: a, services: [] };
  const url = portal(at);
  return [
    { label: `Usar como ${c.account} de siempre`, disabled: a.current || cloud === 'aws', checked: a.current, run: async () => { const now = await ask<Accounts>(cloud, 'use', { account: a.id }); await again(cloud, now); toast(`${c.program} usará ${a.name} cuando no se le diga otra cosa.`); } },
    ...(cloud === 'aws' ? [{ label: 'Región…', run: () => pickRegion(a, (now) => hooks.accounts(cloud, now)) }] : []),
    { label: 'Solo lectura', checked: a.read_only, run: async () => { const now = await ask<Accounts>(cloud, 'read_only', { account: a.id, on: !a.read_only }); dropPages(`${idOf(cloud, a.id)}/`); await again(cloud, now); } }, null,
    { label: 'Volver a iniciar sesión…', run: () => signIn(cloud, a.id, () => again(cloud)) },
    ...(cloud === 'azure' ? [] : [{ label: `Abrir un terminal con este ${c.account}`, run: () => inTerminal(cloud, a.id, a.name, 'shell') }]),
    { label: 'Copiar el identificador', run: () => copy(a.id) }, ...(url ? [visit(`Abrir en la web de ${c.name}`, url)] : [])];
}

/** Among seventy services, writing is faster than looking. */
async function find() {
  const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  found.hidden = !words.length;
  tree.hidden = !!words.length;
  if (!words.length) return;
  const out: HTMLElement[] = [];
  for (const [cloud, all] of known) {
    const services = await servicesOf(cloud);
    for (const account of all.accounts) {
      const at: At = { cloud, account, services };
      for (const s of services.filter((x) => !x.up)) {
        const text = `${s.name} ${s.group} ${s.id} ${account.name} ${CLOUDS[cloud].name}`.toLowerCase();
        if (out.length < 80 && words.every((w) => text.includes(w))) out.push(serviceRow(at, s, 0, `${CLOUDS[cloud].name} · ${account.name}`));
      }
    }
  }
  found.replaceChildren(...(out.length ? out : [h('p', { class: 'hint' }, known.size ? 'Nada coincide.' : 'Abre antes una nube para saber qué cuentas tienes.')]));
}
