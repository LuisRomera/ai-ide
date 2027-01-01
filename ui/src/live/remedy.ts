import { attempt, dialog, h, toast } from '../dom';
import { runCommand } from '../terminal';
import { Trouble, trouble } from './common';

export const hooks = { install: (_: string): unknown => undefined, openLink: (_: string): unknown => undefined, /** Adds a cluster of a cloud to the panel of Kubernetes. */ cluster: (_: object): unknown => undefined };

/** What to do about an error. `run` says whether it is worth trying again. */
export interface Remedy { text: string; label?: string; run?: () => Promise<boolean>; /** What the program said adds nothing. */ enough?: boolean }
export type RemedyOf = (t: Trouble) => Remedy | null;

export const command = (title: string, text: string) => async () => (await (await runCommand(title, text, '')).finished) === 0;
export const install = (tool: string) => async () => { await hooks.install(tool); return true; };

export function troubleBox(e: Error, of: RemedyOf, retry: () => unknown): HTMLElement {
  const t = e instanceof Trouble ? e : trouble(e.message);
  const r = of(t);
  const does = r?.run && h('button', { class: 'primary', onclick: () => attempt(async () => { if (await r.run!()) await retry(); }) }, r.label!);
  return h('div', { class: 'hint k8s-trouble' }, r ? h('p', {}, r.text) : null, r && (r.enough || t.code.startsWith('missing')) ? null : h('pre', { class: 'text-view' }, t.message),
    h('div', { class: 'page-actions' }, does ?? null, h('button', { onclick: () => attempt(retry) }, 'Reintentar')));
}
/** The same in a dialog, for what the user has just asked. */
export async function guided<T>(work: () => Promise<T>, of: RemedyOf): Promise<T> {
  try { return await work(); } catch (e) {
    const r = e instanceof Trouble ? of(e) : null;
    if (!r?.run) throw e;
    void dialog({ title: 'Hace falta algo antes', ok: r.label, body: [h('p', {}, r.text)], submit: () => { attempt(async () => { if (await r.run!()) toast('Listo. Vuelve a intentarlo.'); }); } });
    throw new Error(r.text);
  }
}
