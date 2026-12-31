import type { Statement } from '../sql';

/** Splits what is written in a console into what is run at once. SQL has a splitter of its own. */
export function pieces(kind: string, text: string): Statement[] {
  if (kind === 'redis') {
    // A command for each line.
    return lines(text).filter((l) => l.text.trim() && !/^\s*(#|\/\/)/.test(l.text)).map((l) => ({ text: l.text.trim(), start: l.start, end: l.start + l.text.length }));
  }
  if (kind === 'elastic') {
    const out: Statement[] = [];
    for (const l of lines(text)) {
      if (/^\s*(GET|POST|PUT|DELETE|HEAD|PATCH)\s+\S/i.test(l.text)) out.push({ text: l.text.trim(), start: l.start, end: l.start + l.text.length });
      else if (out.length && !/^\s*(#|\/\/)/.test(l.text)) {
        const last = out.at(-1)!;
        last.text += `\n${l.text}`;
        if (l.text.trim()) last.end = l.start + l.text.length;
      }
    }
    return out.map((s) => ({ ...s, text: s.text.trimEnd() }));
  }
  // MongoDB: until a semicolon, or a line end where nothing is open and the next line does not go on with a dot.
  const out: Statement[] = [];
  let [depth, begun] = [0, -1];
  const cut = (to: number) => { if (begun >= 0) out.push({ text: text.slice(begun, to).trimEnd(), start: begun, end: begun + text.slice(begun, to).trimEnd().length }); begun = -1; depth = 0; };
  for (const m of text.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|\n|[^\s]/g)) {
    const t = m[0];
    if (t.startsWith('//') || t.startsWith('/*')) continue;
    if (t === '\n') { if (depth <= 0 && !/^\s*\./.test(text.slice(m.index))) cut(m.index); continue; }
    if (t === ';' && depth <= 0) { cut(m.index); continue; }
    if (begun < 0) begun = m.index;
    if ('([{'.includes(t)) depth++;
    else if (')]}'.includes(t)) depth--;
  }
  cut(text.length);
  return out;
}

function lines(text: string) {
  let start = 0;
  return text.split('\n').map((l) => { const x = { text: l.replace(/\r$/, ''), start }; start += l.length + 1; return x; });
}

/** The one the cursor is in, or that it has just left on the same line. */
export function pieceAt(kind: string, text: string, at: number): Statement | undefined {
  return pieces(kind, text).findLast((s) => s.start <= at && !text.slice(s.end, at).includes('\n')) ?? pieces(kind, text).find((s) => s.start >= at && !text.slice(at, s.start).includes('\n'));
}

/** Splits a command into its words, with the quotes of redis-cli. */
export function words(line: string): string[] {
  const out: string[] = [];
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' };
  for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g)) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\(x[0-9a-fA-F]{2}|.)/g, (_, c: string) => (c.length === 3 ? String.fromCharCode(parseInt(c.slice(1), 16)) : escapes[c] ?? c)));
    else if (m[2] !== undefined) out.push(m[2].replace(/\\'/g, "'"));
    else if (/^["']/.test(m[3])) throw new Error('Falta cerrar unas comillas');
    else out.push(m[3]);
  }
  return out;
}
