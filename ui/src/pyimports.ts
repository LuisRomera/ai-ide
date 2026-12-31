import * as monaco from 'monaco-editor';
import type { PythonImport } from './api';

/** The imports at the start of a file or function, and where to add another. All lines count from 1. */
interface Header { imports: { from: number; to: number; text: string }[]; /** The new line goes before this one. */ at: number }

const depth = (s: string) => { const code = s.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '').replace(/#.*/, ''); return (code.match(/[([{]/g)?.length ?? 0) - (code.match(/[)\]}]/g)?.length ?? 0); };
const blank = (s: string) => /^\s*(#.*)?$/.test(s);

function header(lines: string[], first: number, last: number): Header {
  const imports: Header['imports'] = [];
  const line = (n: number) => lines[n - 1];
  let n = first;
  // The notes at the start of a file stay there.
  if (first === 1) while (n <= last && /^#/.test(line(n))) n++;
  let at = n;
  while (n <= last && blank(line(n))) n++;
  const doc = /^\s*[rRuU]?("""|'''|"|')/.exec(line(n) ?? '')?.[1];
  if (doc) {
    const after = line(n).indexOf(doc) + doc.length;
    if (doc.length === 3 && !line(n).includes(doc, after)) { n++; while (n < last && !line(n).includes(doc)) n++; }
    at = ++n;
  }
  while (n <= last) {
    if (blank(line(n))) { n++; continue; }
    if (!/^\s*(import|from)\s/.test(line(n))) break;
    const from = n;
    let open = depth(line(n));
    while (n < last && (open > 0 || /\\$/.test(line(n)))) open += depth(line(++n));
    imports.push({ from, to: n, text: lines.slice(from - 1, n).join('\n') });
    at = ++n;
  }
  return { imports, at };
}

interface Body { first: number; last: number; indent: string }
const indentOf = (s: string) => /^\s*/.exec(s)![0];

/** The inside of the function a line is in. */
export function functionAt(lines: string[], line: number): Body | null {
  let limit = blank(lines[line - 1]) ? Infinity : indentOf(lines[line - 1]).length;
  for (let n = line; n >= 1; n--) {
    const text = lines[n - 1];
    if (blank(text) || (n !== line && indentOf(text).length >= limit)) continue;
    const own = indentOf(text).length;
    limit = Math.min(limit, own);
    if (n === line || !/^\s*(async\s+)?def\s/.test(text)) { if (!own) return null; continue; }
    let start = n;
    for (let open = depth(text); open > 0 && start < lines.length;) open += depth(lines[start++]);
    if (start >= line || !/:\s*(#.*)?$/.test(lines[start - 1])) return null;
    let first = start + 1;
    while (first < line && blank(lines[first - 1])) first++;
    let last = line;
    while (last < lines.length && (blank(lines[last]) || indentOf(lines[last]).length > own)) last++;
    return { first: start + 1, last, indent: indentOf(lines[first - 1]) };
  }
  return null;
}

/** How a module is already called at the top of the file, if it is imported. */
function known(h: Header, module: string): string | null {
  for (const i of h.imports) {
    const list = /^\s*import\s+(.+)$/.exec(i.text.replace(/#.*/, ''))?.[1].split(',') ?? [];
    for (const one of list) {
      const [, name, alias] = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(one) ?? [];
      if (name === module) return alias ?? name;
    }
  }
  return null;
}

export interface Option { label: string; edits: monaco.languages.TextEdit[] }

/**
 * The ways to import something for the word at a place.
 * `local`: inside the function, instead of at the top. `uses`: where the name is missing.
 */
export function options(model: monaco.editor.ITextModel, c: PythonImport, uses: monaco.IRange[], line: number, local: boolean): Option[] {
  const lines = model.getLinesContent();
  const top = header(lines, 1, lines.length);
  const body = local ? functionAt(lines, line) : null;
  if (local && !body) return [];
  const place = body ? header(lines, body.first, body.last) : top;
  const indent = body?.indent ?? '';
  const mine = body ? uses.filter((u) => u.startLineNumber >= body.first && u.startLineNumber <= body.last) : uses;

  const add = (statement: string): monaco.languages.TextEdit => {
    if (place.at > lines.length) return { range: new monaco.Range(lines.length, lines[lines.length - 1].length + 1, lines.length, lines[lines.length - 1].length + 1), text: `\n${indent}${statement}` };
    let text = `${indent}${statement}\n`;
    if (!body && !place.imports.length) {
      const next = lines[place.at - 1];
      if (place.at > 1 && !blank(lines[place.at - 2])) text = `\n${text}`;
      if (next.trim()) text += /^(def|class|async|@)/.test(next) ? '\n\n' : '\n';
    }
    return { range: new monaco.Range(place.at, 1, place.at, 1), text };
  };
  /** Adds the name to a line that already imports from the same module. */
  const join = (name: string): monaco.languages.TextEdit | null => {
    const same = place.imports.find((i) => new RegExp(`^\\s*from\\s+${c.module.replaceAll('.', '\\.')}\\s+import\\s+[^*]`).test(i.text));
    if (!same || /\\\n/.test(same.text)) return null;
    const end = lines[same.to - 1];
    const close = end.replace(/#.*/, '').lastIndexOf(')');
    if (close < 0) {
      const col = end.replace(/\s*(#.*)?$/, '').length + 1;
      return { range: new monaco.Range(same.to, col, same.to, col), text: `, ${name}` };
    }
    if (same.from === same.to) {
      const before = end.slice(0, close).trimEnd();
      return { range: new monaco.Range(same.to, before.length + 1, same.to, before.length + 1), text: before.endsWith(',') ? ` ${name}` : `, ${name}` };
    }
    if (end.slice(0, close).trim()) return null; // too peculiar: a line of its own is right as well
    const item = lines[same.to - 2];
    const code = item.replace(/\s*(#.*)?$/, '');
    if (!code.trim() || code.endsWith('(')) return null;
    const rest = item.slice(code.length);
    return { range: new monaco.Range(same.to - 1, code.length + 1, same.to - 1, item.length + 1), text: `${code.endsWith(',') ? '' : ','}${rest}\n${indentOf(item)}${name},` };
  };
  const qualify = (prefix: string) => mine.map((u) => ({ range: monaco.Range.lift(u), text: `${prefix}.${c.name}` }));

  if (!c.name) {
    const text = `import ${c.module}${c.alias ? ` as ${c.alias}` : ''}`;
    return [{ label: text, edits: [add(text)] }];
  }
  const name = c.name;
  const from = { label: `from ${c.module} import ${name}`, edits: [join(name) ?? add(`from ${c.module} import ${name}`)] };
  const already = known(top, c.module) ?? (body ? known(place, c.module) : null);
  if (already) return [...(local ? [] : [{ label: `${already}.${name}, que ya está importado`, edits: qualify(already) }]), from];
  return [from, { label: `import ${c.module}, y escribir ${c.module}.${name}`, edits: [add(`import ${c.module}`), ...qualify(c.module)] }];
}
