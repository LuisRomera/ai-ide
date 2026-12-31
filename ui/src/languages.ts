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

const colors = {
  dark: { keyword: 'cf8e6d', string: '6aab73', number: '2aacb8', comment: '7a7e85', type: 'c77dbb', tag: 'd5b778', annotation: 'b3ae60', regexp: '42c3d4' },
  light: { keyword: '0033b3', string: '067d17', number: '1750eb', comment: '8c8c8c', type: '871094', tag: '0033b3', annotation: '9e880d', regexp: '264eff' },
};

function defineTheme(name: 'dark' | 'light', ui: monaco.editor.IColors) {
  const c = colors[name];
  monaco.editor.defineTheme(`ide-${name}`, {
    base: name === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [
      { token: '', foreground: name === 'dark' ? 'bcbec4' : '080808' },
      ...Object.entries(c).map(([token, foreground]) => ({ token, foreground })),
      { token: 'type.identifier', foreground: name === 'dark' ? 'bcbec4' : '000000' },
      { token: 'attribute.name', foreground: name === 'dark' ? 'bababa' : '174ad4' },
      { token: 'attribute.value', foreground: c.string },
      { token: 'string.key.json', foreground: c.type },
      { token: 'delimiter', foreground: name === 'dark' ? 'bcbec4' : '080808' },
    ],
    colors: ui,
  });
}

defineTheme('dark', {
  'editor.background': '#1e1f22', 'editor.foreground': '#bcbec4', 'editorLineNumber.foreground': '#4b5059',
  'editorLineNumber.activeForeground': '#a1a3ab', 'editor.lineHighlightBackground': '#26282e', 'editor.lineHighlightBorder': '#00000000',
  'editor.selectionBackground': '#214283', 'editorCursor.foreground': '#ced0d6', 'editorIndentGuide.background1': '#313438',
  'editorWidget.background': '#2b2d30', 'editorWidget.border': '#43454a', 'editorSuggestWidget.selectedBackground': '#2e436e',
  'editorHoverWidget.background': '#2b2d30', 'editorGutter.background': '#1e1f22', 'focusBorder': '#3574f0',
  'diffEditor.insertedTextBackground': '#54915933', 'diffEditor.removedTextBackground': '#c9474733', 'menu.background': '#2b2d30',
  'peekViewEditor.background': '#25272b', 'peekViewEditorGutter.background': '#25272b', 'peekViewResult.background': '#2b2d30', 'peekViewTitle.background': '#2b2d30', 'peekView.border': '#3574f0',
  'peekViewResult.selectionBackground': '#2e436e', 'peekViewEditor.matchHighlightBackground': '#3c5078', 'peekViewResult.matchHighlightBackground': '#3c5078',
});
defineTheme('light', {
  'editor.background': '#ffffff', 'editorLineNumber.foreground': '#aeb3c2', 'editorLineNumber.activeForeground': '#767a8a',
  'editor.lineHighlightBackground': '#f5f8fe', 'editor.lineHighlightBorder': '#00000000', 'editor.selectionBackground': '#a6d2ff',
  'editorWidget.background': '#f7f8fa', 'editorWidget.border': '#c9ccd6', 'focusBorder': '#3574f0',
  'peekViewEditor.background': '#f7f9fd', 'peekViewEditorGutter.background': '#f7f9fd', 'peekView.border': '#3574f0',
});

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
