import { isAlias, isMap, isScalar, isSeq, LineCounter, type Node, parseDocument, type Pair } from 'yaml';
import { at, type Checked, escapeKey, inside, isObj, METHODS, type Obj, type Problem, shapesOf, type Value, versionOf } from './spec';

/** The most alike, for who has made a mistake. */
function alike(word: string, all: string[]): string {
  const far = (a: string, b: string) => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) { const next = [i]; for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1)); row = next; }
    return row[b.length];
  };
  const best = all.map((w) => [far(word, w), w] as const).sort((a, b) => a[0] - b[0])[0];
  return best && best[0] <= Math.max(1, Math.floor(word.length / 3)) ? best[1] : '';
}

function check(text: string): Checked {
  const version = versionOf(text);
  const shapes = shapesOf(version);
  const doc = parseDocument(text, { lineCounter: new LineCounter(), prettyErrors: false, uniqueKeys: true, merge: true });
  const problems: Problem[] = doc.errors.slice(0, 20).map((e) => ({ code: 'syntax', args: [e.message], from: e.pos[0], to: Math.max(e.pos[1], e.pos[0] + 1) }));
  let value: Value = null;
  try { value = doc.toJS({ maxAliasCount: 1000 }) as Value; } catch { /* an alias without its anchor: it is already told */ }
  const places: Record<string, number> = {};
  const files: Checked['files'] = [];
  const ids = new Map<string, number>();
  const range = (n: unknown): [number, number] => { const r = (n as Node | null)?.range; return r ? [r[0], Math.max(r[1], r[0] + 1)] : [0, 1]; };
  const say = (code: Problem['code'], n: unknown, args: string[] = [], weak = false) => { if (problems.length < 500) { const [from, to] = range(n); problems.push({ code, args, from, to, weak }); } };
  const schemes = at(value, version === 2 ? '/securityDefinitions' : '/components/securitySchemes');

  const reference = (node: unknown, n: unknown) => {
    const ref = isScalar(n) ? n.value : null;
    if (typeof ref !== 'string') return say('type', n ?? node, ['string']);
    if (ref.startsWith('#')) { if (ref !== '#' && !(ref.startsWith('#/') ? at(value, ref.slice(1)) !== undefined : version >= 3.1)) say('ref', n, [ref]); } else if (!/^[a-z][a-z\d+.-]*:/i.test(ref)) { const [from, to] = range(n); files.push({ ref, from, to }); }
  };
  /** A list of parameters, with those of other places already followed. */
  const parameters = (v: Value | undefined): Obj[] => (Array.isArray(v) ? v : []).map((p) => (isObj(p) && typeof p.$ref === 'string' ? (p.$ref.startsWith('#') ? at(value, p.$ref.slice(1)) : null) : p) as Value).filter((p): p is Obj => p === null || isObj(p));

  const walk = (node: unknown, typed: string, path: string, key: unknown, depth: number) => {
    if (depth > 80) return;
    if (isAlias(node)) return;
    const type = typed.replace(/[!&]+$/, '');
    if (type === 'any') return;
    const empty = !node || (isScalar(node) && node.value === null);
    if (type.startsWith('=') || ['string', 'boolean', 'number'].includes(type)) {
      if (empty && type === 'string') return;
      if (!isScalar(node)) return say('type', node ?? key, [type.startsWith('=') ? 'string' : type]);
      if (type.startsWith('=')) { const all = type.slice(1).split(','); if (!all.includes(String(node.value))) say('enum', node, [String(node.value), all.join(', ')]); }
      else if (typeof node.value !== type && !(type === 'string' && typeof node.value === 'number')) say('type', node, [type]);
      return;
    }
    if (type.startsWith('[')) {
      if (!isSeq(node)) return say('type', empty ? key : node, ['list']);
      node.items.forEach((item, i) => walk(item, type.slice(1, -1), `${path}/${i}`, item, depth + 1));
      return;
    }
    if (type === 'Schema' && isScalar(node) && typeof node.value === 'boolean' && version >= 3.1) return;
    if (!isMap(node)) { if (!(empty && (type.startsWith('{') || type === 'Paths'))) say('type', empty ? key : node, ['object']); return; }
    const pairs = node.items as Pair[];
    const keys = pairs.map((p) => String(isScalar(p.key) ? p.key.value : p.key));
    const ref = keys.indexOf('$ref');
    if (ref >= 0) { reference(node, pairs[ref].value); if (typed.includes('&') && !(type === 'Schema' && version >= 3.1)) return; }
    const shape = shapes[type];
    pairs.forEach((p, i) => {
      const k = keys[i];
      const here = `${path}/${escapeKey(k)}`;
      if (depth < 5 || /\/(properties|parameters)$/.test(path)) places[here] = range(p.key)[0];
      if (k === '$ref' || k === '<<' || k.startsWith('x-')) return;
      if (shape && !(k in shape.keys) && !shape.rest) return say('unknown', p.key, [k, alike(k, Object.keys(shape.keys))], true);
      if (type === 'Paths' && !k.startsWith('/')) say('slash', p.key, [k]);
      walk(p.value, inside(type, k, version), here, p.key, depth + 1);
      if (type === 'Operation' && k === 'responses' && isMap(p.value)) for (const r of p.value.items as Pair[]) { const c = String(isScalar(r.key) ? r.key.value : ''); if (!/^([1-5](\d\d|XX)|default|x-.*)$/.test(c)) say('status', r.key, [c]); }
      if (type === 'Security' && !(isObj(schemes) && k in schemes)) say('security', p.key, [k]);
    });
    if (!shape) return;
    const where = key ?? pairs[0]?.key;
    for (const [k, t] of Object.entries(shape.keys)) if (t.endsWith('!') && !keys.includes(k) && !keys.includes('<<')) say('missing', where, [k]);
    const v = (path ? at(value, path) : value) as Obj;
    if (!isObj(v)) return;
    const of = (k: string) => pairs[keys.indexOf(k)];
    if (type === 'Operation') {
      if (typeof v.operationId === 'string') { if (ids.has(v.operationId)) say('operation-id', of('operationId').value, [v.operationId]); ids.set(v.operationId, 1); }
      if (['get', 'head'].includes(path.slice(path.lastIndexOf('/') + 1)) && v.requestBody && version === 3) say('body', of('requestBody').key, [], true);
    } else if (type === 'PathItem' && path.startsWith('/paths/')) {
      const route = String(isScalar(key) ? key.value : '');
      const names = [...route.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      for (const m of METHODS) {
        const op = v[m];
        if (!isObj(op)) continue;
        const all = [...parameters(v.parameters), ...parameters(op.parameters)];
        // One of another file may be it.
        if (all.some((p) => p === null)) continue;
        const inPath = all.filter((p) => p.in === 'path').map((p) => String(p.name));
        for (const n of names) if (!inPath.includes(n)) say('param', of(m).key, [n, m.toUpperCase()]);
        for (const n of inPath) if (!names.includes(n)) say('param-extra', of(m).key, [n, route]);
      }
    } else if (type === 'Parameter') {
      if (v.in === 'path' && v.required !== true) say('param-required', of('name')?.value ?? where, [String(v.name)]);
    } else if (type === 'Schema') {
      if (v.type === 'array' && !('items' in v) && version < 3.1) say('items', of('type').value);
      if (Array.isArray(v.required) && isObj(v.properties) && !v.allOf && isSeq(of('required').value)) (of('required').value as { items: unknown[] }).items.forEach((n, i) => { const r = (v.required as Value[])[i]; if (typeof r === 'string' && !Object.hasOwn(v.properties as Obj, r)) say('required', n, [r], true); });
    }
  };
  if (doc.contents) walk(doc.contents, 'Root', '', null, 0);
  return { version, value, problems, places, files };
}

self.onmessage = (e: MessageEvent<{ id: number; text: string }>) => {
  try { self.postMessage({ id: e.data.id, made: check(e.data.text) }); } catch (x) { self.postMessage({ id: e.data.id, error: String(x) }); }
};
