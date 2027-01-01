import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

self.MonacoEnvironment = {
  getWorker(_, label) {
    if (['css', 'scss', 'less'].includes(label)) return new CssWorker();
    if (['html', 'handlebars', 'razor'].includes(label)) return new HtmlWorker();
    if (label === 'json') return new JsonWorker();
    if (['typescript', 'javascript'].includes(label)) return new TsWorker();
    return new EditorWorker();
  },
};

// The built-in service cannot see node_modules, so its import errors would be noise.
for (const d of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  d.setDiagnosticsOptions({ noSemanticValidation: true });
}

/** Leaves TypeScript and JavaScript to a real language server. */
export function disableBuiltinTypeScript() {
  for (const d of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
    d.setModeConfiguration({});
  }
}

/** Languages Monaco does not know: comment marks, block comment, keywords. */
const EXTRA: Record<string, { ext: string[]; files?: string[]; line?: string; block?: [string, string]; words: string }> = {
  toml: { ext: ['.toml'], files: ['Cargo.lock', 'poetry.lock', 'uv.lock'], line: '#', words: 'true false' },
  makefile: { ext: ['.mk'], files: ['Makefile', 'makefile', 'GNUmakefile'], line: '#', words: 'include ifeq ifneq ifdef ifndef else endif define endef export override' },
  cmake: { ext: ['.cmake'], files: ['CMakeLists.txt'], line: '#', words: 'if else elseif endif foreach endforeach function endfunction macro endmacro set project include add_executable add_library' },
  groovy: { ext: ['.groovy', '.gradle'], line: '//', block: ['/*', '*/'], words: 'def class interface import package if else for while return new try catch finally throw in as static final void true false null this' },
  zig: { ext: ['.zig', '.zon'], line: '//', words: 'const var fn pub return if else while for switch break continue struct enum union error try catch defer errdefer comptime test usingnamespace export extern inline orelse and or null undefined true false' },
  haskell: { ext: ['.hs'], line: '--', block: ['{-', '-}'], words: 'module import where let in do case of if then else data type newtype class instance deriving qualified as hiding infixl infixr' },
  ocaml: { ext: ['.ml', '.mli'], block: ['(*', '*)'], words: 'let rec in fun function match with type module open struct sig end if then else begin of val external mutable and exception try raise true false' },
  erlang: { ext: ['.erl', '.hrl'], line: '%', words: 'case of end if fun when receive after try catch throw module export import' },
  gleam: { ext: ['.gleam'], line: '//', words: 'pub fn let case import type const use if todo panic as opaque' },
  nim: { ext: ['.nim'], line: '#', words: 'proc func method var let const type import from if elif else for while case of return result object ref echo when template macro iterator yield nil true false' },
  crystal: { ext: ['.cr'], line: '#', words: 'def end class module struct if else elsif unless while until case when do return require include extend property getter setter nil true false self' },
  d: { ext: ['.d'], line: '//', block: ['/*', '*/'], words: 'import module void int auto const immutable if else for foreach while return class struct interface new null true false template mixin' },
  v: { ext: ['.v', '.vv'], line: '//', block: ['/*', '*/'], words: 'fn mut pub struct enum interface import module if else for in match return or none true false defer go spawn' },
  odin: { ext: ['.odin'], line: '//', block: ['/*', '*/'], words: 'package import proc struct enum union if else for in switch case return defer when using nil true false' },
  fortran: { ext: ['.f90', '.f95', '.f03', '.f'], line: '!', words: 'program end subroutine function module use implicit none integer real character logical if then else do while call print write read contains return' },
  cobol: { ext: ['.cob', '.cbl'], line: '*>', words: 'IDENTIFICATION DIVISION PROGRAM-ID PROCEDURE DATA WORKING-STORAGE SECTION DISPLAY STOP RUN MOVE TO PERFORM IF ELSE END-IF PIC' },
  racket: { ext: ['.rkt'], line: ';', block: ['#|', '|#'], words: 'define lambda let let* letrec if cond else require provide module struct begin set! quote' },
  commonlisp: { ext: ['.lisp', '.lsp'], line: ';', block: ['#|', '|#'], words: 'defun defvar defparameter defmacro let let* if cond lambda loop format progn setf quote nil t' },
  awk: { ext: ['.awk'], line: '#', words: 'BEGIN END function if else for while do print printf getline next exit return delete in' },
  fish: { ext: ['.fish'], line: '#', words: 'function end if else for in while switch case set return begin and or not' },
};

// And those that it knows without saying how a comment is written. `.env` and the like are plain text.
for (const [id, lineComment, blockComment] of [['plaintext', '#'], ['dockerfile', '#'], ['redis', '#'], ['tcl', '#'], ['restructuredtext', '..'], ['julia', '#', ['#=', '=#']], ['liquid', undefined, ['{% comment %}', '{% endcomment %}']]] as [string, string | undefined, [string, string]?][]) {
  monaco.languages.setLanguageConfiguration(id, { comments: { lineComment, blockComment } });
}

const known = new Set(monaco.languages.getLanguages().map((l) => l.id));
for (const [id, l] of Object.entries(EXTRA)) {
  if (known.has(id)) continue;
  monaco.languages.register({ id, extensions: l.ext, filenames: l.files });
  monaco.languages.setLanguageConfiguration(id, {
    comments: { lineComment: l.line, blockComment: l.block },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: ['{}', '[]', '()', '""'].map(([open, close]) => ({ open, close })),
  });
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const root: monaco.languages.IMonarchLanguageRule[] = [];
  if (l.block) root.push([new RegExp(esc(l.block[0])), 'comment', '@block']);
  if (l.line) root.push([new RegExp(`${esc(l.line)}.*$`), 'comment']);
  root.push(
    [/"(?:[^"\\]|\\.)*"/, 'string'],
    [/'(?:[^'\\]|\\.)*'/, 'string'],
    [/\b\d[\w.]*/, 'number'],
    [/[A-Za-z_][\w\-!*]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
  );
  monaco.languages.setMonarchTokensProvider(id, {
    keywords: l.words.split(' '),
    ignoreCase: id === 'fortran' || id === 'cobol',
    tokenizer: { root, ...(l.block ? { block: [[new RegExp(esc(l.block[1])), 'comment', '@pop'], [/./, 'comment']] } : {}) },
  } as monaco.languages.IMonarchLanguage);
}

// Without a language server that says it, a name before a bracket is a function and one that starts in capitals
// is a class. Only the lines that are seen are looked at, and the editor already knows what is a text or a comment.
const NOT_CALLS = new Set('if else elif for foreach while until switch case match when catch except return yield await async with not and or in is as of do def fn func function fun lambda new delete typeof sizeof assert raise throw import from export use class struct enum interface void int long short byte char float double bool boolean string var let const val print unless select where values into join on exists table'.split(' '));
NOT_CALLS.delete('print');
const PLAIN = new Set(['markdown', 'plaintext', 'html', 'xml', 'css', 'scss', 'less', 'json', 'yaml', 'ini', 'toml', 'csv', 'sql', 'restructuredtext', 'dockerfile', 'mongo', 'elastic', 'redis']);
monaco.languages.registerDocumentRangeSemanticTokensProvider('*', {
  getLegend: () => ({ tokenTypes: ['function', 'class'], tokenModifiers: [] }),
  provideDocumentRangeSemanticTokens(model, range) {
    const data: number[] = [];
    if (PLAIN.has(model.getLanguageId())) return { data: new Uint32Array() };
    const known = (model as unknown as { tokenization: { getLineTokens(n: number): { findTokenIndexAtOffset(o: number): number; getStandardTokenType(i: number): number } } }).tokenization;
    let line = 1;
    for (let n = range.startLineNumber; n <= range.endLineNumber; n++) {
      const text = model.getLineContent(n);
      if (text.length > 1000) continue;
      const tokens = known.getLineTokens(n);
      let column = 0;
      for (const m of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)(?=(\s*\()?)/g)) {
        const kind = m[2] && !NOT_CALLS.has(m[1].toLowerCase()) && !/^[A-Z][a-z]/.test(m[1]) ? 0 : /^[A-Z]\w*[a-z]/.test(m[1]) ? 1 : -1;
        if (kind < 0 || tokens.getStandardTokenType(tokens.findTokenIndexAtOffset(m.index)) !== 0) continue;
        data.push(n - line, n === line ? m.index - column : m.index, m[1].length, kind, 0);
        line = n;
        column = m.index;
      }
    }
    return { data: new Uint32Array(data) };
  },
});

monaco.languages.register({ id: 'sql', extensions: ['.ddl', '.dml', '.pgsql'] });
// The consoles of what is not SQL. These are not JavaScript or JSON files, so no language server should look at them.
const STRINGS: monaco.languages.IMonarchLanguageRule[] = [[/"(?:[^"\\]|\\.)*"(?=\s*:)/, 'type'], [/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/, 'string'], [/-?\d+(?:\.\d+)?/, 'number'], [/\b(?:true|false|null)\b/, 'keyword']];
for (const [id, extra] of Object.entries<monaco.languages.IMonarchLanguageRule[]>({
  mongo: [[/\/\/.*$/, 'comment'], [/\b(?:db|show|use)\b/, 'keyword'], [/\$\w+/, 'type'], [/\.[a-zA-Z]\w*(?=\s*\()/, 'keyword']],
  elastic: [[/^\s*(?:#|\/\/).*$/, 'comment'], [/^\s*(?:GET|POST|PUT|DELETE|HEAD|PATCH)\b/, 'keyword']],
})) {
  monaco.languages.register({ id });
  monaco.languages.setMonarchTokensProvider(id, { tokenizer: { root: [...extra, ...STRINGS] } });
  monaco.languages.setLanguageConfiguration(id, { comments: { lineComment: id === 'mongo' ? '//' : '#' }, brackets: [['{', '}'], ['[', ']'], ['(', ')']], autoClosingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"' }] });
}
