/** The rules of Drools: their colours, what can be written at each place, where names lead and what is wrong in them. */
import * as monaco from 'monaco-editor';
import { api, project } from '../api';
import { getDoc, loadDoc, onDocLoaded, uriOf } from '../docs';
import { debounce } from '../dom';
import { type Block, blockAt, type Drl, type Field, type JavaClass, type Member, type Named, parse, partAt, patternAt, type Problem, problems, readClass } from './parse';

type Model = monaco.editor.ITextModel;
const ID = 'drools';
const L = monaco.languages;

// ---------- The language ----------

const TOP = 'package unit import global function static accumulate acc rule query extends when then end declare trait enum window entry-point dialect';
const ATTRIBUTES: [string, string][] = [
  ['salience', 'salience ${1:10}'], ['no-loop', 'no-loop ${1:true}'], ['lock-on-active', 'lock-on-active ${1:true}'], ['agenda-group', 'agenda-group "$1"'], ['activation-group', 'activation-group "$1"'], ['ruleflow-group', 'ruleflow-group "$1"'], ['auto-focus', 'auto-focus ${1:true}'],
  ['dialect', 'dialect "${1|java,mvel|}"'], ['enabled', 'enabled ${1:true}'], ['date-effective', 'date-effective "$1"'], ['date-expires', 'date-expires "$1"'], ['duration', 'duration ${1:1000}'], ['timer', 'timer (${1|int:,cron:,expr:|} $2)'], ['calendars', 'calendars "$1"'],
];
const WHEN = 'and or not exists forall accumulate collect from eval over in init action reverse result';
const OPERATORS = ['contains', 'not contains', 'matches', 'not matches', 'memberOf', 'not memberOf', 'soundslike', 'str[startsWith]', 'str[endsWith]', 'str[length]', 'in', 'not in'];
const TIMES = ['after', 'before', 'coincides', 'during', 'finishes', 'finishedby', 'includes', 'meets', 'metby', 'overlaps', 'overlappedby', 'starts', 'startedby'];
const SUMS = ['average', 'min', 'max', 'count', 'sum', 'collectList', 'collectSet', 'countDistinct', 'variance', 'standardDeviation'];
const ACTIONS: [string, string][] = [['insert', 'insert(new ${1:Object}());'], ['insertLogical', 'insertLogical(new ${1:Object}());'], ['update', 'update(${1:\\$fact});'], ['modify', 'modify(${1:\\$fact}) {\n\t$0\n}'], ['delete', 'delete(${1:\\$fact});'], ['drools.halt', 'drools.halt();'], ['drools.getRule', 'drools.getRule().getName()'], ['drools.setFocus', 'drools.setFocus("$1");'], ['System.out.println', 'System.out.println($0);']];
const JAVA = 'new return if else for while do switch case default break continue try catch finally throw null true false this super instanceof int long double float boolean char byte short void final var insert insertLogical update modify delete retract';
const HYPHENS = ['entry-point', ...ATTRIBUTES.map(([a]) => a).filter((a) => a.includes('-'))];

L.register({ id: ID, aliases: ['Drools', 'DRL'], extensions: ['.drl', '.rdrl', '.dslr', '.rdslr', '.drlx'] });
// The tables, processes and decisions of the same family are XML.
L.register({ id: 'xml', extensions: ['.gdst', '.scesim', '.dmn', '.bpmn', '.bpmn2', '.rf', '.template'] });
L.setLanguageConfiguration(ID, {
  comments: { lineComment: '//', blockComment: ['/*', '*/'] },
  brackets: [['{', '}'], ['[', ']'], ['(', ')']],
  autoClosingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"', notIn: ['string', 'comment'] }],
  wordPattern: new RegExp(`${HYPHENS.join('|')}|[$\\p{L}_][\\p{L}\\w$]*|\\d+(?:\\.\\d+)?`, 'gu'),
  indentationRules: { increaseIndentPattern: /^\s*(?:(?:rule|query|declare)\b(?!.*\bend\b).*|when|then)\s*$|^.*[{(]\s*$/, decreaseIndentPattern: /^\s*(?:when|then|end|[})].*)\s*;?\s*$/ },
});
L.setMonarchTokensProvider(ID, {
  words: [...new Set(`${TOP} ${WHEN} ${JAVA} contains matches memberOf soundslike str excludes ${TIMES.join(' ')} ${ATTRIBUTES.map(([a]) => a).join(' ')}`.split(' '))],
  tokenizer: {
    root: [
      [/^\s*#.*$/, 'comment'], [/\/\/.*$/, 'comment'], [/\/\*/, 'comment', '@block'],
      [/"""/, 'string', '@long'], [/"(?:[^"\\]|\\.)*"?/, 'string'], [/'(?:[^'\\]|\\.)*'?/, 'string'],
      [new RegExp(`(?:${HYPHENS.join('|')})(?![\\w-])`), 'keyword'], [/window(?=:)/, 'keyword'],
      [/@[a-zA-Z][\w.-]*/, 'annotation'], [/\$[\w$]*/, 'variable'],
      // A member of something is never a word of the language.
      [/\.\s*[a-zA-Z_][\w$]*/, 'identifier'],
      [/[a-zA-Z_][\w$]*/, { cases: { '@words': 'keyword', '@default': 'identifier' } }],
      [/\d[\d_]*(?:\.\d+)?(?:[eE][-+]?\d+)?(?:ms|[dhmsLlFfDdBI])?\b/, 'number'], [/[=!<>&|+\-*/%?:]+/, 'operator'],
    ],
    block: [[/\*\//, 'comment', '@pop'], [/./, 'comment']],
    long: [[/"""/, 'string', '@pop'], [/./, 'string']],
  },
} as monaco.languages.IMonarchLanguage);
// The sentences that a `.dslr` is written with.
L.register({ id: 'drools-dsl', aliases: ['Drools DSL'], extensions: ['.dsl'] });
L.setLanguageConfiguration('drools-dsl', { comments: { lineComment: '#' } });
L.setMonarchTokensProvider('drools-dsl', { tokenizer: { root: [[/^\s*#.*$/, 'comment'], [/^\s*\[(?:when|then|condition|consequence|keyword|\*)\]/, 'keyword'], [/\[[^\]]*\]/, 'type'], [/\{[^}]*\}/, 'variable'], [/"[^"]*"/, 'string'], [/=/, 'operator']] } });

// ---------- What the project has ----------

const own = new WeakMap<Model, { version: number; drl: Drl }>();
function drlOf(m: Model): Drl {
  const version = m.getVersionId();
  const old = own.get(m);
  if (old?.version === version) return old.drl;
  // The offsets of the editor count the ends of the lines as they are in it.
  const drl = parse(m.getValue());
  own.set(m, { version, drl });
  return drl;
}
/** What is read from the disk is kept for a moment: while somebody writes, it is asked for at each letter. */
const KEEP = 15_000;
const kept = new Map<string, { at: number; text: Promise<string> }>();
function textOf(path: string): Promise<string> {
  const open = getDoc(uriOf(path));
  if (open) return Promise.resolve(open.model.getValue());
  const old = kept.get(path);
  if (old && Date.now() - old.at < KEEP) return old.text;
  const text = api.read(path).then((f) => f.content, () => '');
  kept.set(path, { at: Date.now(), text });
  return text;
}
let listed: { root: string; at: number; files: Promise<string[]> } | null = null;
function files() {
  if (listed?.root !== project.root || Date.now() - listed.at > KEEP) { kept.clear(); listed = { root: project.root, at: Date.now(), files: api.files().catch(() => []) }; }
  return listed.files;
}
const parsed = new Map<string, { text: string; drl: Drl }>();
interface Source { uri: string; drl: Drl }
/** This file first, then the others with rules. */
async function sources(m: Model): Promise<Source[]> {
  const here = m.uri.toString();
  const all = (await files()).filter((f) => /\.r?drl$/.test(f) && uriOf(f) !== here).slice(0, 300);
  const rest = await Promise.all(all.map(async (f) => {
    const text = await textOf(f);
    let p = parsed.get(f);
    if (p?.text !== text) parsed.set(f, (p = { text, drl: parse(text) }));
    return { uri: uriOf(f), drl: p.drl };
  }));
  return [{ uri: here, drl: drlOf(m) }, ...rest];
}

const SOURCE = /(?:^|\/)([\p{L}\w$]+)\.(?:java|kt|groovy)$/u;
/** `com.x.Person` of `src/main/java/com/x/Person.java`. */
const fullName = (path: string) => path.replace(/^(?:.*?\/)??(?:src\/\w+\/(?:java|kotlin|groovy)|src)\//, '').replace(/\.\w+$/, '').replaceAll('/', '.');
const simple = (type: string) => type.replace(/<.*$/, '').split('.').pop()!;
/** The file of a class of the project: the one that is imported, of the same package or, if there is only one, the one with that name. */
async function classFile(d: Drl, type: string): Promise<string | null> {
  const name = simple(type);
  const found = (await files()).filter((f) => SOURCE.exec(f)?.[1] === name);
  const wanted = [type, d.imports.find((i) => i.name === name && !i.fn)?.path, `${d.pack}.${name}`, ...d.imports.filter((i) => i.name === '*').map((i) => i.path.replace('*', name))];
  return wanted.map((w) => found.find((f) => w?.includes('.') && fullName(f).endsWith(w))).find(Boolean) ?? (found.length === 1 ? found[0] : null);
}
interface Shape { uri: string; fields: Field[]; methods: Member[]; at: Named | null }
/** What a type has: one declared in the rules, or a class with those that it extends. */
async function shapeOf(all: Source[], type: string, depth = 0): Promise<Shape[]> {
  if (!type || depth > 5) return [];
  const d = all[0].drl;
  for (const s of all) {
    const b = s.drl.blocks.find((x) => x.kind === 'declare' && simple(x.name) === simple(type));
    if (b) return [{ uri: s.uri, fields: b.fields, methods: b.fields.flatMap((f) => [{ ...f, name: `${/^boolean$/i.test(f.type) ? 'is' : 'get'}${f.name[0].toUpperCase()}${f.name.slice(1)}`, args: '' }, { ...f, name: `set${f.name[0].toUpperCase()}${f.name.slice(1)}`, type: 'void', args: `${f.type} ${f.name}` }]), at: b }, ...(await shapeOf(all, b.parent, depth + 1))];
  }
  const path = await classFile(d, type);
  if (!path) return [];
  const c: JavaClass = readClass(await textOf(path), simple(type));
  return [{ uri: uriOf(path), fields: c.fields, methods: c.methods, at: { name: simple(type), from: c.at, to: c.at + simple(type).length } }, ...(await shapeOf(all, c.parent, depth + 1))];
}

/** The variables that a rule can use, those of the rule it extends included. */
function varsOf(all: Source[], b: Block | undefined, depth = 0): { uri: string; v: Block['vars'][number] }[] {
  if (!b || depth > 5) return [];
  const mine = all.find((s) => s.drl.blocks.includes(b))!;
  const up = b.kind === 'rule' && b.parent ? all.flatMap((s) => s.drl.blocks).find((x) => x.kind === 'rule' && x.name === b.parent && x !== b) : undefined;
  return [...b.vars.map((v) => ({ uri: mine.uri, v })), ...varsOf(all, up, depth + 1)];
}

// ---------- What can be written ----------

const K = L.CompletionItemKind;
const SNIPPET = L.CompletionItemInsertTextRule.InsertAsSnippet;
const hidden = (d: Drl, at: number) => at > 0 && at <= d.text.length && d.bare[at - 1] !== d.text[at - 1];

L.registerCompletionItemProvider(ID, {
  triggerCharacters: ['.', '(', '$', ','],
  async provideCompletionItems(m, p) {
    const d = drlOf(m);
    const at = m.getOffsetAt(p);
    const line = m.getLineContent(p.lineNumber).slice(0, p.column - 1);
    if (hidden(d, at) && !/^\s*$/.test(line)) return null;
    const w = m.getWordUntilPosition(p);
    const range = new monaco.Range(p.lineNumber, w.startColumn, p.lineNumber, w.endColumn);
    const suggestions: monaco.languages.CompletionItem[] = [];
    const seen = new Set<string>();
    const add = (label: string, kind: number, text = label, detail = '', order = '5', extra: Partial<monaco.languages.CompletionItem> = {}) => {
      if (seen.has(label)) return;
      seen.add(label);
      suggestions.push({ label, kind, insertText: text, detail, range, sortText: `${order}${label}`, insertTextRules: text === label ? undefined : SNIPPET, ...extra });
    };
    const words = (list: string[], order = '6') => list.forEach((x) => add(x, K.Keyword, x, '', order));
    const snip = (list: [string, string][], order = '4') => list.forEach(([label, text]) => add(label, K.Snippet, text, '', order));

    if (/^\s*import\s+[\w.$]*$/.test(line)) {
      const typed = /[\w.$]*$/.exec(line)![0];
      const whole = new monaco.Range(p.lineNumber, p.column - typed.length, p.lineNumber, p.column);
      for (const f of await files()) if (SOURCE.test(f)) { const n = fullName(f); add(n, K.Class, n, '', '5', { range: whole }); }
      return { suggestions };
    }
    const part = partAt(d, at);
    const b = blockAt(d, at);
    if (part === 'top') {
      snip([
        ['rule', 'rule "${1:name}"\n\twhen\n\t\t$2\n\tthen\n\t\t$0\nend'], ['query', 'query "${1:name}"(${2:String value})\n\t$0\nend'], ['declare', 'declare ${1:Type}\n\t${2:name} : ${3:String}\nend'],
        ['declare enum', 'declare enum ${1:Type}\n\t${2:ONE, TWO};\nend'], ['function', 'function ${1:void} ${2:name}(${3}) {\n\t$0\n}'], ['global', 'global ${1:java.util.List} ${2:name};'], ['import', 'import ${0};'], ['package', 'package ${0};'],
      ]);
      return { suggestions };
    }
    if (part === 'head') {
      snip(ATTRIBUTES);
      snip([['when', 'when\n\t$0'], ['then', 'then\n\t$0']], '3');
      words(['extends', 'end']);
      if (/\bextends\s+["\w]*$/.test(line)) for (const s of await sources(m)) for (const r of s.drl.blocks) if (r.kind === 'rule' && r !== b) add(r.name, K.Event, `"${r.name.replace(/[$}\\]/g, '\\$&')}"`, '', '1');
      return { suggestions };
    }

    const all = await sources(m);
    const mine = varsOf(all, b);
    const globals = all.flatMap((s) => s.drl.globals);
    // After a dot, what the type of that has.
    const owner = /([\p{L}$_][\p{L}\w$]*)\s*(?:\(\s*\)\s*)?\.\s*[\p{L}\w$]*$/u.exec(line);
    if (owner) {
      const type = mine.find((x) => x.v.name === owner[1])?.v.type || globals.find((g) => g.name === owner[1])?.type || '';
      for (const s of await shapeOf(all, type)) {
        if (part === 'when') for (const f of s.fields) add(f.name, K.Field, f.name, f.type, '1');
        for (const x of s.methods) add(x.name, K.Method, x.args ? `${x.name}($0)` : `${x.name}()`, `(${x.args}) ${x.type}`, '2');
      }
      return { suggestions };
    }
    /** Writes the import of a class that is still not known in the file. */
    const importing = (full: string): Partial<monaco.languages.CompletionItem> => {
      const pack = full.slice(0, full.lastIndexOf('.'));
      if (!pack || pack === d.pack || d.imports.some((i) => i.path === full || i.path === `${pack}.*`)) return {};
      const last = d.imports.at(-1);
      const n = last ? m.getPositionAt(last.to).lineNumber + 1 : (m.getLinesContent().findIndex((l) => /^\s*package\b/.test(l)) + 1 || 0) + 1;
      const text = `${last || n === 1 ? '' : '\n'}import ${full};\n`;
      const end = m.getLineCount();
      return { additionalTextEdits: [{ range: n > end ? new monaco.Range(end, m.getLineMaxColumn(end), end, m.getLineMaxColumn(end)) : new monaco.Range(n, 1, n, 1), text: n > end ? `\n${text.trimEnd()}` : text }] };
    };
    const types = async (suffix: string) => {
      const own = all.flatMap((s) => s.drl.blocks.filter((x) => x.kind === 'declare').map((x) => x.name));
      for (const t of own) add(t, K.Struct, `${t}${suffix}`, '', '2');
      for (const i of d.imports) if (!i.fn && i.name !== '*') add(i.name, K.Class, `${i.name}${suffix}`, i.path, '2');
      // Of the project, those of tests are not for the rules.
      for (const f of await files()) if (SOURCE.test(f) && !/(^|\/)(test|androidTest)\//.test(f)) { const full = fullName(f); add(SOURCE.exec(f)![1], K.Class, `${SOURCE.exec(f)![1]}${suffix}`, full, '4', importing(full)); }
    };
    const variables = () => { for (const { v } of mine) if (!(at >= v.from && at <= v.to)) add(v.name, K.Variable, v.name.replaceAll('$', '\\$'), v.type, '1'); for (const g of globals) add(g.name, K.Variable, g.name, g.type, '3'); };
    const functions = () => { for (const s of all) for (const f of s.drl.blocks) if (f.kind === 'function') add(f.name, K.Function, `${f.name}($0)`, '', '3'); for (const i of d.imports) if (i.fn && i.name !== '*') add(i.name, K.Function, `${i.name}($0)`, i.path, '3'); };

    if (part === 'declare') {
      if (/:\s*[\w.$]*$/.test(line)) { ['String', 'int', 'long', 'double', 'boolean', 'java.util.Date', 'java.util.List', 'java.math.BigDecimal'].forEach((t) => add(t, K.Class, t, '', '3')); await types(''); } else if (/@\w*$/.test(line)) ['key', 'position', 'role', 'timestamp', 'duration', 'expires', 'propertyReactive'].forEach((t) => add(t, K.Property, ['key', 'propertyReactive'].includes(t) ? t : `${t}($0)`, '', '1'));
      else words(['extends', 'end']);
      return { suggestions };
    }
    if (part === 'when') {
      const type = patternAt(d, at);
      variables();
      if (type) {
        for (const s of await shapeOf(all, type)) for (const f of s.fields) add(f.name, K.Field, f.name, f.type, '0');
        words([...OPERATORS, 'this', 'null', 'true', 'false']);
        words(TIMES, '7');
        functions();
        return { suggestions };
      }
      if (/\bfrom\s+[\p{L}\w$-]*$/u.test(line)) snip([['accumulate', 'accumulate(${1:Type()}, ${2:sum(\\$value)})'], ['collect', 'collect(${1:Type()})'], ['entry-point', 'entry-point "${1:name}"']], '0');
      if (/\bover\s+[\w:]*$/.test(line)) snip([['window:time', 'window:time(${1:10m})'], ['window:length', 'window:length(${1:10})']], '0');
      if (/\b(?:accumulate|acc)\s*\(/.test(line)) snip(SUMS.map((s) => [s, `${s}($0)`]), '3');
      await types('($0)');
      functions();
      snip([['not', 'not ${1:Type}($0)'], ['exists', 'exists ${1:Type}($0)'], ['forall', 'forall($0)'], ['eval', 'eval($0)'], ['accumulate', 'accumulate(${1:\\$x : Type(\\$value : field)};\n\t\\$total : ${2:sum}(\\$value))'], ['then', 'then\n\t$0']]);
      words(['and', 'or', 'from', 'over', 'end']);
      return { suggestions };
    }
    variables();
    functions();
    if (/\bnew\s+\w*$/.test(line)) { await types('($0)'); return { suggestions }; }
    if (part === 'then') { snip(ACTIONS); words(['drools', 'kcontext', 'end']); }
    await types('');
    words(JAVA.split(' ').filter((x) => x.length > 2), '7');
    return { suggestions };
  },
});

// ---------- Where names lead ----------

interface Target { uri: string; at: Named }
async function target(m: Model, p: monaco.Position): Promise<Target | null> {
  const d = drlOf(m);
  const at = m.getOffsetAt(p);
  const all = await sources(m);
  const b = blockAt(d, at);
  // The rule that another one extends, which may have any name.
  if (b?.kind === 'rule' && b.parent) {
    const from = d.text.indexOf(b.parent, b.to);
    if (at >= from && at <= from + b.parent.length) for (const s of all) for (const r of s.drl.blocks) if (r.kind === 'rule' && r.name === b.parent && r !== b) return { uri: s.uri, at: r };
  }
  if (b && at >= b.from && at <= b.to) return { uri: m.uri.toString(), at: b };
  const word = m.getWordAtPosition(p);
  if (!word || (hidden(d, at) && hidden(d, at + 1))) return null;
  const name = word.word;
  const before = m.getLineContent(p.lineNumber).slice(0, word.startColumn - 1);
  const mine = varsOf(all, b);
  const member = async (type: string) => {
    for (const s of await shapeOf(all, type)) { const f = s.methods.find((x) => x.name === name && !s.fields.includes(x)) ?? s.fields.find((x) => x.name === name); if (f) return { uri: s.uri, at: f }; }
    return null;
  };
  const owner = /([\p{L}$_][\p{L}\w$]*)\s*\.\s*$/u.exec(before);
  if (owner && !/^\s*import\b/.test(before)) {
    const type = mine.find((x) => x.v.name === owner[1])?.v.type || all.flatMap((s) => s.drl.globals).find((g) => g.name === owner[1])?.type;
    if (type) return member(type);
  }
  const v = mine.find((x) => x.v.name === name);
  if (v && !(b && patternAt(d, at) && !name.startsWith('$') && !(at >= v.v.from && at <= v.v.to) && (await member(patternAt(d, at))))) return { uri: v.uri, at: v.v };
  if (partAt(d, at) === 'when' && patternAt(d, at)) { const f = await member(patternAt(d, at)); if (f) return f; }
  // What is called in the `modify` of a fact.
  const changed = /\bmodify\s*\(\s*([\p{L}\w$]+)\s*\)\s*\{[^}]*$/u.exec(d.bare.slice(b?.start ?? 0, at));
  if (changed) { const f = await member(mine.find((x) => x.v.name === changed[1])?.v.type ?? ''); if (f) return f; }
  const field = b?.fields.find((f) => at >= f.from && at <= f.to);
  if (field) return { uri: m.uri.toString(), at: field };
  for (const s of all) {
    const g = s.drl.globals.find((x) => x.name === name) ?? s.drl.blocks.find((x) => x.kind !== 'rule' && x.name === name);
    if (g) return { uri: s.uri, at: g };
  }
  const shape = (await shapeOf(all, /^\s*import\s/.test(before) ? (d.imports.find((i) => at >= i.from && at <= i.to)?.path ?? name) : name))[0];
  return shape?.at ? { uri: shape.uri, at: shape.at } : null;
}
const spot = (m: Model, x: { from: number; to: number }) => monaco.Range.fromPositions(m.getPositionAt(x.from), m.getPositionAt(x.to));
/** The text of a file that is not open is the one it has on disk, so its model is needed to know the lines. */
const modelOf = async (uri: string) => monaco.editor.getModel(monaco.Uri.parse(uri)) ?? (await loadDoc(uri)).model;

L.registerDefinitionProvider(ID, { async provideDefinition(m, p) {
  const t = await target(m, p);
  if (!t) return null;
  const to = await modelOf(t.uri);
  return [{ uri: to.uri, range: spot(to, t.at) }];
} });
L.registerHoverProvider(ID, { async provideHover(m, p) {
  const t = await target(m, p);
  const word = m.getWordAtPosition(p);
  if (!t || !word) return null;
  const to = await modelOf(t.uri);
  const b = to.getLanguageId() === ID ? blockAt(drlOf(to), t.at.from) : undefined;
  const line = to.getPositionAt(t.at.from).lineNumber;
  // Of what is declared, all; of the rest, its line.
  const last = b?.kind === 'declare' && b.from === t.at.from ? Math.min(line + 20, to.getPositionAt(b.end).lineNumber) : line;
  const text = Array.from({ length: last - line + 1 }, (_, i) => to.getLineContent(line + i)).join('\n').trim();
  return { range: new monaco.Range(p.lineNumber, word.startColumn, p.lineNumber, word.endColumn), contents: [{ value: `\`\`\`${to.getLanguageId()}\n${text}\n\`\`\`` }] };
} });
L.registerReferenceProvider(ID, { async provideReferences(m, p) {
  const t = await target(m, p);
  if (!t) return [];
  const all = await sources(m);
  const home = all.find((s) => s.uri === t.uri)?.drl;
  const inside = home?.blocks.find((b) => t.at.from > b.to && t.at.from < b.end);
  const isRule = home?.blocks.some((b) => b.kind === 'rule' && b === t.at);
  const found = await Promise.all(all.map(async (s) => {
    // A variable is only of its rule, and of those that extend it.
    const ranges = inside && inside.kind !== 'declare' ? s.drl.blocks.filter((b) => b === inside || varsOf(all, b).some((x) => x.v === t.at)).map((b) => [b.start, b.end]) : [[0, s.drl.text.length]];
    const name = t.at.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hits = [...(isRule ? s.drl.text : s.drl.bare).matchAll(new RegExp(isRule ? `(?<=\\b(?:rule|extends)\\s+["']?)${name}(?=["'\\s])` : `(?<![\\p{L}\\w$])${name}(?![\\p{L}\\w$])`, 'gu'))].filter((h) => ranges.some(([a, b]) => h.index >= a && h.index < b));
    if (!hits.length) return [];
    const to = await modelOf(s.uri);
    return hits.map((h) => ({ uri: to.uri, range: spot(to, { from: h.index, to: h.index + h[0].length }) }));
  }));
  return found.flat();
} });

// ---------- Its parts, and what is wrong ----------

const KINDS = { rule: L.SymbolKind.Event, query: L.SymbolKind.Method, declare: L.SymbolKind.Struct, function: L.SymbolKind.Function };
L.registerDocumentSymbolProvider(ID, { displayName: 'Drools', provideDocumentSymbols(m) {
  const d = drlOf(m);
  const one = (x: Named, kind: number, detail: string, whole: { from: number; to: number } = x): monaco.languages.DocumentSymbol => ({ name: x.name, detail, kind, tags: [], range: spot(m, whole), selectionRange: spot(m, x), children: [] });
  return [...d.globals.map((g) => one(g, L.SymbolKind.Variable, g.type)), ...d.blocks.map((b) => ({ ...one(b, KINDS[b.kind], b.kind, { from: b.start, to: b.end }), children: b.kind === 'declare' ? b.fields.map((f) => one(f, L.SymbolKind.Field, f.type)) : b.vars.map((v) => one(v, L.SymbolKind.Variable, v.type)) }))];
} });
L.registerFoldingRangeProvider(ID, { provideFoldingRanges(m) {
  const d = drlOf(m);
  const line = (at: number) => m.getPositionAt(at).lineNumber;
  const out: monaco.languages.FoldingRange[] = [];
  const add = (start: number, end: number, kind?: monaco.languages.FoldingRangeKind) => { if (end > start) out.push({ start, end, kind }); };
  for (const b of d.blocks) {
    add(line(b.start), line(b.end));
    if (b.when >= 0) add(line(b.when), (b.then < 0 ? line(b.end) : line(b.then)) - 1);
    if (b.then >= 0) add(line(b.then), line(b.end) - 1);
  }
  if (d.imports.length > 1) add(line(d.imports[0].from), line(d.imports.at(-1)!.to), L.FoldingRangeKind.Imports);
  for (const c of d.text.matchAll(/\/\*[\s\S]*?\*\//g)) add(line(c.index), line(c.index + c[0].length), L.FoldingRangeKind.Comment);
  return out;
} });

function tell({ code, arg }: Problem): string {
  switch (code) {
    case 'end': return `A «${arg}» le falta el end del final`;
    case 'then': return `A la regla «${arg}» le falta la parte then`;
    case 'repeated': return `«${arg}» está repetido en este archivo`;
    case 'bracket': return '([{'.includes(arg) ? `Este ${arg} no se cierra` : `Este ${arg} no cierra nada`;
  }
}
onDocLoaded.push(({ model: m }) => {
  // In a `.dslr` the conditions are sentences.
  if (m.getLanguageId() !== ID || /dslr$/.test(m.uri.path)) return;
  const check = debounce(300, () => {
    if (m.isDisposed()) return;
    monaco.editor.setModelMarkers(m, 'drools', problems(drlOf(m)).map((x) => { const r = spot(m, x); return { startLineNumber: r.startLineNumber, startColumn: r.startColumn, endLineNumber: r.endLineNumber, endColumn: r.endColumn, message: tell(x), severity: 8, source: 'Drools' }; }));
  });
  m.onDidChangeContent(check);
  check();
});
