import type { Rows } from '../results';

/**
 * JSON whose big whole numbers survive: JavaScript rounds those above 2^53, which many identifiers are. They become
 * texts with a mark in front, and lose it when written.
 */
export function parse(text: string): unknown {
  return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (t) => (/^-?\d{16,}$/.test(t) ? `"\\u0001${t}"` : t)));
}
export const print = (value: unknown, indent = 0) => (JSON.stringify(value, null, indent) ?? 'null').replace(/"\\u0001(-?\d+)"/g, '$1');

/** Laid out in lines if it is JSON, as it is otherwise. */
export function pretty(text: string): string {
  if (!/^\s*[[{]/.test(text)) return text;
  try { return print(parse(text), 2); } catch { return text; }
}

/** MongoDB writes some values as an object with their type, such as `{"$oid": "…"}`. In a cell, the value is enough. */
const TYPED = /^\$(oid|date|numberDecimal|numberLong|uuid)$/;
function cell(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v.replace(/^\x01/, '');
  if (typeof v !== 'object') return String(v);
  const keys = Object.keys(v);
  return keys.length === 1 && TYPED.test(keys[0]) ? cell((v as Record<string, unknown>)[keys[0]]) : print(v);
}

/** A table with a column for each field of some documents. `first` are columns that go before. */
export function table(docs: Record<string, unknown>[], first: string[] = []): Rows {
  const names = new Set<string>(first);
  for (const d of docs) for (const k of Object.keys(d)) if (names.size < 80) names.add(k);
  const columns = [...names].map((name) => ({ name, type: 'campo', number: docs.every((d) => d[name] === undefined || d[name] === null || typeof d[name] === 'number' || /^\x01/.test(String(d[name]))) && docs.some((d) => d[name] !== undefined && d[name] !== null) }));
  return { columns, rows: docs.map((d) => columns.map((c) => cell(d[c.name]))), more: false };
}
