import { $s } from '../i18n';

/** A thing of a list that follows what happens somewhere else. */
export interface Row<M = object> { key: string; ns: string; name: string; uid: string; created: string; cells: string[]; state: '' | 'ok' | 'warn' | 'bad' | 'off'; more: M }
export interface News { columns?: [string, boolean][]; rows?: Row[]; gone?: string[]; failed?: string; lost?: string; note?: string }

/** An error that says what kind it is, to offer a remedy. */
export class Trouble extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export function trouble(text: string): Trouble {
  const at = /^([a-z][a-z-]*)\|/.exec(text);
  return new Trouble(at?.[1] ?? 'error', $s(at ? text.slice(at[0].length) : text));
}

export function ago(when: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(when)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.floor(s / 60)} min`;
  if (s < 172_800) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86_400)} d`;
}
