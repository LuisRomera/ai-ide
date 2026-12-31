/** One statement of a script, with its place in the text. The final semicolon is outside `text`. */
export interface Statement { text: string; start: number; end: number }

const ROUTINE = /^\s*(create|alter)\s+(or\s+(replace|alter)\s+)?(definer\s*=\s*\S+\s+)?(temp(orary)?\s+|(non)?editionable\s+)?(function|procedure|trigger|package|type\s+body|event)\b/i;
const BLOCK = /^\s*(declare|begin)\b(?!\s*(;|$|transaction|work|tran|isolation|read|deferred|immediate|exclusive))/i;

/** Splits a script at its semicolons, leaving alone those in texts, comments and the bodies of routines. */
export function statements(sql: string, driver: string): Statement[] {
  const out: Statement[] = [];
  const [oracle, mysql] = [driver === 'oracle', driver === 'mysql' || driver === 'mariadb'];
  let depth = 0;
  let blank = true; // nothing but spaces and comments so far
  let begun = 0; // where the first word is
  const cut = (to: number, next: number) => {
    if (!blank) out.push({ text: sql.slice(begun, to).trimEnd(), start: begun, end: next });
    [depth, blank] = [0, true];
  };
  // In order: comments, quoted text, words, and the two marks that can end a statement.
  const token = new RegExp([
    String.raw`--[^\n]*`, mysql ? String.raw`#[^\n]*` : '', String.raw`/\*[\s\S]*?(?:\*/|$)`,
    mysql ? String.raw`'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)` : `'(?:[^']|'')*(?:'|$)`, '"(?:[^"]|"")*(?:"|$)', '`[^`]*(?:`|$)', driver === 'mssql' ? String.raw`\[[^\]]*(?:\]|$)` : '',
    String.raw`(?<![\w$])(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?(?:\1|$)`, String.raw`[A-Za-z_][\w$]*`, ';', String.raw`^[ \t]*/[ \t]*$`, String.raw`\S`,
  ].filter(Boolean).join('|'), 'gm');
  for (let m; (m = token.exec(sql)); ) {
    const t = m[0];
    if (t.startsWith('--') || t.startsWith('/*') || (mysql && t.startsWith('#'))) continue;
    if (oracle && t.trim() === '/' && /(^|\n)[ \t]*$/.test(sql.slice(0, m.index)) && /^[ \t]*(\r?\n|$)/.test(sql.slice(token.lastIndex))) { cut(m.index, token.lastIndex); continue; }
    if (t === ';') {
      const head = sql.slice(begun, begun + 300);
      const block = !blank && (ROUTINE.test(head) || BLOCK.test(head));
      // Oracle's blocks keep their semicolons and end at a line with a slash.
      if (block && (oracle || depth > 0)) continue;
      cut(m.index, token.lastIndex);
      continue;
    }
    if (blank) [blank, begun] = [false, m.index];
    const word = t.toLowerCase();
    if (word === 'begin' || word === 'case') depth++;
    else if (word === 'end' && !/^\s+(if|loop|while|repeat|for)\b/i.test(sql.slice(token.lastIndex, token.lastIndex + 12))) depth--;
  }
  cut(sql.length, sql.length);
  return out;
}

/** The statement the cursor is in or, between two of them, the one it has just left or is about to reach. */
export function statementAt(sql: string, at: number, driver: string): Statement | undefined {
  const all = statements(sql, driver);
  const inside = all.find((s) => s.start <= at && at <= s.end);
  if (inside) return inside;
  const before = all.findLast((s) => s.end < at);
  if (before && !sql.slice(before.end, at).includes('\n')) return before;
  return all.find((s) => s.start > at) ?? before;
}

/** The tables a statement mentions, by the name or alias used for them. */
export function aliases(sql: string): Map<string, string> {
  const out = new Map<string, string>();
  const name = String.raw`((?:[\w$]+|"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\])(?:\.(?:[\w$]+|"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]))*)`;
  const word = /^(where|on|using|set|join|inner|left|right|full|cross|natural|order|group|having|limit|values|select|union|as)$/i;
  for (const m of sql.matchAll(new RegExp(String.raw`(?:\b(?:from|join|update|into)|,)\s+${name}(?:\s+(?:as\s+)?([A-Za-z_]\w*))?`, 'gi'))) {
    const table = m[1].split('.').at(-1)!.replace(/^["\x60[]|["\x60\]]$/g, '');
    out.set(table.toLowerCase(), table);
    if (m[2] && !word.test(m[2])) out.set(m[2].toLowerCase(), table);
  }
  return out;
}
