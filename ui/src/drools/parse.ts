/** What a file of Drools rules (DRL) has, and what a Java class offers to them. Nothing here knows about the editor. */
export interface Named { name: string; /** Of the name. */ from: number; to: number }
export interface Var extends Named { /** Of a fact; empty if it is a field or the result of something. */ type: string }
export interface Field extends Named { type: string }
export interface Block extends Named {
  kind: 'rule' | 'query' | 'declare' | 'function';
  start: number; end: number;
  /** Where its last word is missing. */
  open: boolean;
  /** Offsets after `when` and after `then`; -1 if it does not have them. */
  when: number; then: number;
  parent: string; vars: Var[]; fields: Field[];
}
export interface Import extends Named { path: string; fn: boolean }
export interface Drl { text: string; /** Without comments nor what is inside the strings, of the same length. */ bare: string; pack: string; blocks: Block[]; imports: Import[]; globals: Field[] }
export interface Problem { code: 'end' | 'then' | 'bracket' | 'repeated'; arg: string; from: number; to: number }

const HIDDEN = /\/\*[\s\S]*?(?:\*\/|$(?![\s\S]))|\/\/[^\n]*|^[ \t]*#[^\n]*|"""[\s\S]*?(?:"""|$(?![\s\S]))|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?/gm;
/** Spaces instead of what is not code; strings keep their quotes. */
export const strip = (text: string) => text.replace(HIDDEN, (x) => {
  const gap = x.replace(/[^\n]/g, ' ');
  return /^["']/.test(x) && x.length > 1 ? x[0] + gap.slice(1, -1) + (x.at(-1) === '\n' ? '\n' : x[0]) : gap;
});

const HEAD = /^[ \t]*(?:(rule|query)[ \t]+("[^"\n]*"|'[^'\n]*'|[\p{L}_$][\p{L}\w$.-]*)|(declare)[ \t]+(?:(?:enum|trait|window|entry-point)[ \t]+)?("[^"\n]*"|[\p{L}_$][\p{L}\w$.]*)|(function)[ \t]+(?:[\w$.<>[\],?]+[ \t]+)?([\p{L}_$][\p{L}\w$]*)[ \t]*\()/gmu;
// In Java code something can be called `end`: that of a rule is alone in its line, or has after it another thing of the file or nothing.
const END = /(?<=^[ \t]*)end[ \t]*;?[ \t]*$|(?<![\w.$])end(?![\w$(])\s*;?(?=\s*(?:(?:rule|query|declare|function|import|global|package|unit|dialect|salience|agenda-group|no-loop)\b|@|$(?![\s\S])))/m;
const word = (w: string) => new RegExp(`(?<![\\w.$"])${w}(?![\\w$"])`);
const find = (s: string, re: RegExp, from: number, to: number) => { const m = re.exec(s.slice(from, to)); return m ? { at: from + m.index, to: from + m.index + m[0].length } : null; };

export function parse(text: string): Drl {
  const bare = strip(text);
  const heads = [...bare.matchAll(HEAD)];
  const blocks = heads.map((m, i): Block => {
    const kind = (m[1] ?? m[3] ?? m[5]) as Block['kind'];
    const said = m[2] ?? m[4] ?? m[6];
    const quoted = /^["']/.test(said) ? 1 : 0;
    const start = m.index + /^[ \t]*/.exec(m[0])![0].length;
    const at = m.index + m[0].lastIndexOf(said) + quoted;
    const to = at + said.length - 2 * quoted;
    const limit = heads[i + 1]?.index ?? bare.length;
    const b: Block = { kind, name: text.slice(at, to), from: at, to, start, end: limit, open: true, when: -1, then: -1, parent: '', vars: [], fields: [] };
    const body = to + quoted;
    if (kind === 'function') {
      let depth = 0;
      for (let k = body; k < limit; k++) {
        if (bare[k] === '{') depth++;
        else if (bare[k] === '}' && --depth === 0) { b.end = k + 1; b.open = false; break; }
      }
    } else {
      // The next block is not in what is looked at, so that the last `end` of this one is at its end.
      const e = find(bare.slice(0, limit), END, body, limit);
      if (e) { b.end = e.at + 3; b.open = false; }
    }
    if (b.open) b.end = body + bare.slice(body, limit).trimEnd().length;
    const inner = b.open ? b.end : b.end - 3;
    if (kind === 'rule') {
      const w = find(bare, word('when'), body, inner);
      const t = find(bare, word('then'), w?.to ?? body, inner);
      b.when = w?.to ?? -1;
      b.then = t?.to ?? -1;
      const up = /\bextends\s+("[^"\n]*"|'[^'\n]*'|[\w.$-]+)/.exec(bare.slice(body, w?.at ?? t?.at ?? inner));
      if (up) { const s = body + up.index + up[0].length - up[1].length; b.parent = text.slice(s, s + up[1].length).replace(/^["']|["']$/g, ''); }
      if (w) vars(bare, w.to, t?.at ?? inner, b.vars);
    } else if (kind === 'query') {
      const args = /^\s*\(([^)]*)\)/.exec(bare.slice(body, inner));
      if (args) for (const a of args[1].matchAll(/([\w$.<>[\]]+)\s+(\$?[\p{L}_][\p{L}\w$]*)/gu)) { const s = body + args[0].indexOf('(') + 1 + a.index + a[0].length - a[2].length; b.vars.push({ name: a[2], from: s, to: s + a[2].length, type: a[1] }); }
      vars(bare, body + (args?.[0].length ?? 0), inner, b.vars);
    } else if (kind === 'declare') {
      const up = /^\s*extends\s+([\w.$]+)/.exec(bare.slice(body, inner));
      if (up) b.parent = up[1];
      for (const f of bare.slice(body, inner).matchAll(/^[ \t]*([\p{L}_$][\p{L}\w$]*)[ \t]*:[ \t]*([\w$.<>[\],]+)/gmu)) { const s = body + f.index + f[0].indexOf(f[1]); b.fields.push({ name: f[1], from: s, to: s + f[1].length, type: f[2] }); }
    }
    return b;
  });
  const top = (at: number) => !blocks.some((b) => at > b.start && at < b.end);
  const imports: Import[] = [];
  for (const m of bare.matchAll(/^[ \t]*import[ \t]+(?:(function|static|accumulate|acc)[ \t]+)?([\w$.]+(?:\.\*)?)/gm)) {
    if (!top(m.index)) continue;
    const name = m[2].slice(m[2].lastIndexOf('.') + 1);
    const to = m.index + m[0].length;
    imports.push({ name, path: m[2], from: to - name.length, to, fn: !!m[1] });
  }
  const globals: Field[] = [];
  for (const m of bare.matchAll(/^[ \t]*global[ \t]+([\w$.<>[\],? ]+?)[ \t]+([\w$]+)[ \t]*;?[ \t]*$/gm)) if (top(m.index)) { const from = m.index + m[0].lastIndexOf(m[2]); globals.push({ name: m[2], type: m[1], from, to: from + m[2].length }); }
  return { text, bare, pack: /^[ \t]*package[ \t]+([\w$.]+)/m.exec(bare)?.[1] ?? '', blocks, imports, globals };
}
/** `$p : Person(`, `$n : name`, `$t := total`. */
function vars(bare: string, from: number, to: number, out: Var[]) {
  for (const m of bare.slice(from, to).matchAll(/(?<![\w$.?])(\$?[\p{L}_][\p{L}\w$]*)\s*:(?!:)=?(?:\s*\(?\s*([\p{Lu}][\p{L}\w$]*(?:\.[\p{L}\w$]+)*)(?=\s*\())?/gu)) {
    if (m[1] === 'window' || out.some((v) => v.name === m[1])) continue;
    out.push({ name: m[1], from: from + m.index, to: from + m.index + m[1].length, type: m[2] ?? '' });
  }
}

export const blockAt = (d: Drl, at: number) => d.blocks.find((b) => at >= b.start && (at <= b.end || (b.open && !d.blocks.some((o) => o.start > b.start && o.start <= at))));
/** The part of a rule where something is. */
export function partAt(d: Drl, at: number): 'top' | 'head' | 'when' | 'then' | 'declare' | 'function' {
  const b = blockAt(d, at);
  if (!b || (!b.open && at >= b.end)) return 'top';
  if (b.kind === 'declare' || b.kind === 'function') return b.kind;
  if (b.kind === 'query') return 'when';
  return b.then >= 0 && at >= b.then ? 'then' : b.when >= 0 && at >= b.when ? 'when' : 'head';
}
/** The pattern, such as `Person(`, whose brackets have something inside. */
export function patternAt(d: Drl, at: number): string {
  const b = blockAt(d, at);
  let depth = 0;
  for (let k = at - 1; b && k >= b.start; k--) {
    if (d.bare[k] === ')') depth++;
    else if (d.bare[k] === '(' && depth-- === 0) return /([\p{Lu}][\p{L}\w$]*(?:\.[\p{L}\w$]+)*)\s*$/u.exec(d.bare.slice(b.start, k))?.[1] ?? '';
  }
  return '';
}

const PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
export function problems(d: Drl): Problem[] {
  const out: Problem[] = [];
  const seen = new Set<string>();
  for (const b of d.blocks) {
    if (b.open && b.kind !== 'function') out.push({ code: 'end', arg: b.name, from: b.from, to: b.to });
    else if (b.kind === 'rule' && b.then < 0) out.push({ code: 'then', arg: b.name, from: b.from, to: b.to });
    if (b.kind === 'rule' || b.kind === 'query') {
      if (seen.has(`${b.kind} ${b.name}`)) out.push({ code: 'repeated', arg: b.name, from: b.from, to: b.to });
      seen.add(`${b.kind} ${b.name}`);
    }
    // Each part by itself, so that one that is missing does not make the rest wrong.
    const parts = b.kind === 'rule' ? [[b.when, b.then < 0 ? b.end : b.then], [b.then, b.end]] : [[b.to, b.end]];
    for (const [from, to] of parts) {
      if (from < 0) continue;
      const stack: number[] = [];
      for (let k = from; k < to; k++) {
        const c = d.bare[k];
        if ('([{'.includes(c)) stack.push(k);
        else if (c in PAIRS) { if (d.bare[stack.at(-1) ?? -1] === PAIRS[c]) stack.pop(); else { out.push({ code: 'bracket', arg: c, from: k, to: k + 1 }); stack.length = 0; break; } }
      }
      if (stack.length) out.push({ code: 'bracket', arg: d.bare[stack.at(-1)!], from: stack.at(-1)!, to: stack.at(-1)! + 1 });
    }
  }
  return out;
}

export interface Member extends Named { type: string; /** Its arguments, if it is a method. */ args?: string }
export interface JavaClass { fields: Member[]; methods: Member[]; parent: string; at: number }
/** What a rule can use of a class of Java, Kotlin or Groovy: its properties and its public methods. */
export function readClass(text: string, name: string): JavaClass {
  const bare = strip(text);
  const head = new RegExp(`\\b(class|interface|enum|record|object)\\s+${name.replace(/\$/g, '\\$')}\\b([^{]*)`).exec(bare);
  const at = head ? head.index + head[0].indexOf(name, head[1].length) : 0;
  const out: JavaClass = { fields: [], methods: [], parent: (/\bextends\s+([\w.]+)/.exec(head?.[2] ?? '') ?? /\)?\s*:\s*([\w.]+)\s*\(/.exec(head?.[2] ?? ''))?.[1] ?? '', at };
  const add = (list: Member[], m: Member) => { if (!list.some((x) => x.name === m.name && x.args === m.args)) list.push(m); };
  const from = head ? head.index : 0;
  const body = bare.slice(from);
  const spot = (m: RegExpMatchArray, n: string) => { const s = from + m.index! + m[0].lastIndexOf(n); return { name: n, from: s, to: s + n.length }; };
  if (head?.[1] === 'record') { const list = /\(([^)]*)\)/.exec(head[2]); if (list) for (const m of list[1].matchAll(/([\w<>[\].,?]+)\s+(\w+)\s*(?=,|$)/g)) { const s = from + head[0].indexOf(head[2]) + list.index + 1 + m.index + m[0].lastIndexOf(m[2]); add(out.fields, { name: m[2], type: m[1], from: s, to: s + m[2].length }); } }
  for (const m of body.matchAll(/\b(?:val|var)\s+(\w+)\s*:\s*([\w<>.?]+)/g)) { const s = from + m.index + m[0].indexOf(m[1]); add(out.fields, { name: m[1], type: m[2], from: s, to: s + m[1].length }); }
  for (const m of body.matchAll(/\b(?:private|protected|public)\s+((?:(?:static|final|transient|volatile)\s+)*)([\w<>[\].,?]+(?:\s*<[^;=(){}]*>)?)\s+(\w+)\s*(?=[=;])/g)) if (!m[1].includes('static')) add(out.fields, { ...spot(m, m[3]), type: m[2] });
  for (const m of body.matchAll(/(?:\bpublic\s+|^[ \t]*(?=[\w<>[\].,?]+\s+\w+\s*\([^)]*\)\s*;))((?:(?:static|final|abstract|synchronized|default)\s+)*)([\w<>[\].,?]+(?:\s*<[^;=(){}]*>)?)\s+(\w+)\s*\(([^)]*)\)/gm)) {
    if (m[2] === 'new' || m[2] === 'return') continue;
    const s = from + m.index + m[0].indexOf(m[3], m[0].indexOf(m[2]) + m[2].length);
    const me = { name: m[3], from: s, to: s + m[3].length, type: m[2] };
    add(out.methods, { ...me, args: m[4].replace(/\s+/g, ' ').trim() });
    const get = /^(?:get|is)(\p{Lu}.*)$/u.exec(m[3]);
    if (get && !m[4].trim()) { const n = get[1][0].toLowerCase() + get[1].slice(1); if (!out.fields.some((f) => f.name === n)) out.fields.push({ ...me, name: n }); }
  }
  return out;
}
