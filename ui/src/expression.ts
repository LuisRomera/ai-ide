import * as monaco from 'monaco-editor';
import { complete, frameLanguage, onState } from './debug';
import { onSubmit } from './commands';
import { h } from './dom';
import { editorOptions, onPrefs } from './prefs';

const SCHEME = 'evaluate';
let serial = 0;

export interface Expression {
  el: HTMLElement;
  editor: monaco.editor.IStandaloneCodeEditor;
  get: () => string;
  set: (text: string) => void;
  dispose: () => void;
}

/** A small editor for code to evaluate, in the language of the code where the program stopped. */
export function expression(opts: { label: string; hint?: string; value?: string; lines: number; onEnter: () => void; onUp?: () => void; onDown?: () => void }): Expression {
  const model = monaco.editor.createModel(opts.value ?? '', frameLanguage().id, monaco.Uri.from({ scheme: SCHEME, path: `/${++serial}` }));
  // Inside the element, so that a dialog does not cover the suggestions.
  const lists = h('div', { class: 'monaco-editor expression-lists' });
  const host = h('div', { class: 'expression-text' });
  const el = h('div', { class: `expression${opts.lines === 1 ? ' one' : ''}`, style: `--lines:${opts.lines}` }, host, lists);
  const own = () => ({ ...editorOptions(), fontSize: Math.min(editorOptions().fontSize, opts.lines === 1 ? 12 : 32), minimap: { enabled: false }, stickyScroll: { enabled: false }, lineNumbers: 'off' as const, codeLens: false, wordWrap: 'off' as const, guides: { indentation: false } });
  const editor = monaco.editor.create(host, {
    model, automaticLayout: true, fixedOverflowWidgets: true, overflowWidgetsDomNode: lists, scrollBeyondLastLine: false, renderLineHighlight: 'none', overviewRulerLanes: 0, hideCursorInOverviewRuler: true,
    glyphMargin: false, folding: false, lineDecorationsWidth: 4, lineNumbersMinChars: 0, contextmenu: false, occurrencesHighlight: 'off', wordBasedSuggestions: 'off', acceptSuggestionOnEnter: 'smart', links: false,
    padding: opts.lines === 1 ? { top: 4, bottom: 4 } : { top: 6, bottom: 6 }, ariaLabel: opts.label, placeholder: opts.hint,
    scrollbar: opts.lines === 1 ? { vertical: 'hidden', horizontal: 'hidden', handleMouseWheel: false } : { alwaysConsumeMouseWheel: false }, ...own(),
  });
  const K = monaco.KeyCode;
  const free = '!suggestWidgetVisible';
  // With the name already complete, the list has nothing to add and Enter is for evaluating.
  const enter = '!suggestWidgetVisible || !suggestionMakesTextEdit';
  const key = (id: string, keybindings: number[], precondition: string | undefined, run: () => void) => editor.addAction({ id: `expression.${id}`, label: id, keybindings, precondition, run });
  // An open bracket or a block that starts asks for another line.
  const unfinished = () => { const t = model.getValue(); return opts.lines > 1 && (/[:{([,\\]\s*$/.test(t) || (t.includes('\n') && !/\n\s*$/.test(t))); };
  key('enter', [K.Enter], enter, () => { if (unfinished()) editor.trigger('keyboard', 'type', { text: '\n' }); else opts.onEnter(); });
  const unlisten = onSubmit(host, opts.onEnter);
  if (opts.onUp) key('up', [K.UpArrow], free, opts.onUp);
  if (opts.onDown) key('down', [K.DownArrow], free, opts.onDown);
  if (opts.lines === 1) model.onDidChangeContent(() => { if (model.getLineCount() > 1) model.setValue(model.getValue().replace(/\s*\n\s*/g, ' ')); });

  const recognise = () => { if (!model.isDisposed() && model.getLanguageId() !== frameLanguage().id) monaco.editor.setModelLanguage(model, frameLanguage().id); };
  const restyle = () => editor.updateOptions(own());
  onState.push(recognise);
  onPrefs.push(restyle);
  return {
    el, editor,
    get: () => model.getValue().trim(),
    set: (text) => { model.setValue(text); editor.setPosition(model.getFullModelRange().getEndPosition()); },
    dispose: () => {
      for (const [list, f] of [[onState, recognise], [onPrefs, restyle]] as const) list.splice(list.indexOf(f), 1);
      unlisten();
      editor.dispose();
      model.dispose();
    },
  };
}

const K = monaco.languages.CompletionItemKind;
const KINDS: Record<string, monaco.languages.CompletionItemKind> = {
  method: K.Method, function: K.Function, constructor: K.Constructor, field: K.Field, class: K.Class, interface: K.Interface, module: K.Module,
  property: K.Property, enum: K.Enum, keyword: K.Keyword, snippet: K.Snippet, text: K.Text, value: K.Value,
};
// The program knows better than anybody what there is, so nobody else suggests here.
monaco.languages.registerCompletionItemProvider({ scheme: SCHEME, exclusive: true }, {
  triggerCharacters: ['.', '>', ':'],
  async provideCompletionItems(model, position) {
    const before = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
    if (/(^|[^:]):$|(^|[^-])>$/.test(before)) return { suggestions: [] }; // only `::` and `->` ask for a list
    const word = model.getWordUntilPosition(position);
    const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column);
    const found = await complete(model.getLineContent(position.lineNumber), position.column).catch(() => []);
    return { suggestions: found.map((t) => ({ label: t.label, insertText: t.text, detail: t.detail, range,
      // Internal names, such as those of Python with underscores, go last.
      sortText: `${/^_/.test(t.text) ? 1 : 0}${t.sort ?? ''}${t.label}`,
      kind: KINDS[t.type ?? ''] ?? K.Variable })) };
  },
});
