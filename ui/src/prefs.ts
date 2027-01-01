import * as monaco from 'monaco-editor';
import { chosen } from './i18n';
import { alarms, choice, chosenTheme, onSystem, paint, savedPrefs, Theme } from './themes';

export interface Prefs {
  /** The name of a theme, or `system`: the one for the night or the one for the day, as the system says. */
  theme: string; themeDark: string; themeLight: string;
  /** One of those of `i18n.ts`, or `auto`: that of the browser. */
  language: string;
  /** Those that the user has made. */
  themes: Theme[];
  fontSize: number; font: string; ligatures: boolean; lineHeight: number;
  tabSize: number; insertSpaces: boolean; detectIndent: boolean;
  wrap: boolean; lineNumbers: boolean; whitespace: boolean; minimap: boolean; sticky: boolean; guides: boolean;
  autosave: boolean; formatOnSave: boolean; trimOnSave: boolean;
  inlayHints: boolean; usages: boolean; autoPopup: boolean; autoClose: boolean;
  inlineValues: boolean;
  keys: Record<string, string>;
  /** Where the buttons of the panels are, when they have been moved, and those that are not shown. */
  buttons: { left?: string[]; leftBottom?: string[]; right?: string[]; rightBottom?: string[]; hidden?: string[] };
  sonar: boolean;
  /** Who wrote the line, at its end; what has changed, in the margin; and every how many minutes the remote is asked (0, never). */
  gitBlame: boolean;
  gitMarks: boolean;
  gitFetch: number;
  /** Who writes the messages of the commits, and what it has to know. */
  commitAgent: string;
  commitModel: string;
  commitHint: string;
  /** The rules of SonarLint that are not as they come. */
  sonarRules: Record<string, { level: 'on' | 'off' }>;
  /** Whether the bars with those buttons are shown. */
  bars: boolean;
}

const KEY = 'ai-ide.prefs';
function load(): Partial<Prefs> {
  try { return savedPrefs(); } catch { return {}; }
}
export const defaults: Prefs = {
  ...choice, language: chosen, fontSize: 13, font: 'JetBrains Mono Variable', ligatures: true, lineHeight: 1.6,
  tabSize: 4, insertSpaces: true, detectIndent: true,
  wrap: false, lineNumbers: true, whitespace: false, minimap: false, sticky: true, guides: true,
  autosave: true, formatOnSave: false, trimOnSave: false,
  inlayHints: true, usages: true, autoPopup: true, autoClose: true,
  inlineValues: true,
  keys: {}, buttons: {}, bars: true, sonar: true, gitBlame: true, gitMarks: true, gitFetch: 15, commitAgent: '', commitModel: '', commitHint: '', sonarRules: {},
};
export const prefs: Prefs = { ...defaults, ...load() };
export const onPrefs: (() => void)[] = [];

export const look = (): Theme => chosenTheme(prefs);
export const theme = (): 'dark' | 'light' => (look().dark ? 'dark' : 'light');
onSystem(() => use());

export const editorOptions = () => ({
  fontSize: prefs.fontSize,
  fontFamily: `'${prefs.font}', 'JetBrains Mono Variable', monospace`,
  fontLigatures: prefs.ligatures,
  lineHeight: prefs.lineHeight,
  tabSize: prefs.tabSize, insertSpaces: prefs.insertSpaces, detectIndentation: prefs.detectIndent,
  wordWrap: prefs.wrap ? 'on' as const : 'off' as const,
  lineNumbers: prefs.lineNumbers ? 'on' as const : 'off' as const,
  renderWhitespace: prefs.whitespace ? 'all' as const : 'selection' as const,
  minimap: { enabled: prefs.minimap },
  stickyScroll: { enabled: prefs.sticky },
  guides: { indentation: prefs.guides },
  inlayHints: { enabled: prefs.inlayHints ? 'on' as const : 'off' as const },
  codeLens: prefs.usages,
  quickSuggestions: prefs.autoPopup,
  suggestOnTriggerCharacters: prefs.autoPopup,
  autoClosingBrackets: prefs.autoClose ? 'languageDefined' as const : 'never' as const,
  autoClosingQuotes: prefs.autoClose ? 'languageDefined' as const : 'never' as const,
});

export function applyPrefs(change: Partial<Prefs> = {}) {
  Object.assign(prefs, change);
  localStorage.setItem(KEY, JSON.stringify(prefs));
  use();
}
// Another project or window changed them.
window.addEventListener('storage', (e) => { if (e.key === KEY) { Object.assign(prefs, defaults, load()); use(); } });

/** Gives the editor the colours of a theme. */
function dress(t: Theme) {
  const sign = JSON.stringify([t.dark, t.colors, t.styles]);
  if (sign === dressed) return;
  dressed = sign;
  const c = t.colors;
  const { mild, serious } = alarms(t);
  const rule = (token: string, kind: string) => ({ token, foreground: c[`code-${kind}`].slice(1), fontStyle: t.styles[kind] ?? '' });
  monaco.editor.defineTheme('ide', {
    base: t.dark ? 'vs-dark' : 'vs',
    inherit: false,
    rules: [
      { token: '', foreground: c['code-text'].slice(1), background: c['edit-bg'].slice(1) },
      ...['keyword', 'string', 'number', 'comment', 'type', 'function', 'class', 'tag', 'annotation', 'regexp', 'operator'].map((k) => rule(k, k)),
      rule('type.identifier', 'class'), rule('attribute.name', 'attribute'), rule('attribute.value', 'string'), rule('attribute.value.number', 'number'), rule('attribute.value.unit', 'number'),
      rule('string.key.json', 'type'), rule('string.escape', 'regexp'), rule('delimiter', 'operator'), rule('metatag', 'tag'), rule('constant', 'number'), rule('predefined', 'function'), rule('variable.predefined', 'number'),
      { token: 'invalid', foreground: c.error.slice(1) }, { token: 'strong', fontStyle: 'bold' }, { token: 'emphasis', fontStyle: 'italic' },
    ],
    colors: {
      'editor.background': c['edit-bg'], 'editor.foreground': c['code-text'], 'editorGutter.background': c['edit-bg'], 'editorLineNumber.foreground': c['edit-number'], 'editorLineNumber.activeForeground': c['edit-number-active'],
      'editor.lineHighlightBackground': c['edit-line'], 'editor.lineHighlightBorder': '#00000000', 'editor.selectionBackground': c['edit-selection'], 'editorCursor.foreground': c['edit-cursor'],
      'editorIndentGuide.background1': c['edit-guide'], 'editorIndentGuide.activeBackground1': c['edit-number'], 'editorWhitespace.foreground': c['edit-number'], 'editorInlayHint.foreground': c.muted, 'editorInlayHint.background': `${c.hover}99`, 'editorCodeLens.foreground': c.muted,
      'editor.findMatchBackground': c.mark, 'editor.findMatchHighlightBackground': `${c.mark}aa`, 'editor.wordHighlightBackground': `${c['edit-selection']}88`, 'editor.wordHighlightStrongBackground': `${c['edit-selection']}bb`, 'editor.selectionHighlightBackground': `${c['edit-selection']}88`,
      'editorWidget.background': c.menu, 'editorWidget.foreground': c.text, 'editorWidget.border': c['input-border'], 'editorHoverWidget.background': c.menu, 'editorHoverWidget.foreground': c.text, 'editorHoverWidget.border': c['input-border'],
      'editorSuggestWidget.background': c.menu, 'editorSuggestWidget.foreground': c.text, 'editorSuggestWidget.selectedBackground': c.selected, 'editorSuggestWidget.selectedForeground': c.text, 'editorSuggestWidget.highlightForeground': c.accent, 'editorSuggestWidget.focusHighlightForeground': c['git-modified'],
      'list.hoverBackground': c.hover, 'list.activeSelectionBackground': c.selected, 'list.activeSelectionForeground': c.text, 'list.focusBackground': c.selected, 'list.focusForeground': c.text, 'list.highlightForeground': c['git-modified'],
      'input.background': c.input, 'input.foreground': c.text, 'input.border': c['input-border'], 'input.placeholderForeground': c.muted, 'quickInput.background': c.menu, 'quickInput.foreground': c.text, 'foreground': c.text, 'descriptionForeground': c.muted,
      'focusBorder': c.accent, 'textLink.foreground': c['git-modified'], 'textLink.activeForeground': c['git-modified'], 'icon.foreground': c.text, 'menu.background': c.menu, 'menu.foreground': c.text, 'button.background': c.accent, 'button.foreground': c['accent-text'],
      'editorError.foreground': c.error, 'editorWarning.foreground': mild, 'editorOverviewRuler.warningForeground': mild, 'editorOverviewRuler.errorForeground': c.error, 'ide.seriousWarning': serious, 'editorInfo.foreground': c['git-modified'], 'editorBracketMatch.background': c['edit-selection'], 'editorBracketMatch.border': c['edit-number'], 'editorLink.activeForeground': c['git-modified'],
      'editorBracketHighlight.foreground1': c['code-number'], 'editorBracketHighlight.foreground2': c['code-type'], 'editorBracketHighlight.foreground3': c['code-function'], 'editorBracketHighlight.unexpectedBracket.foreground': c.error,
      'diffEditor.insertedTextBackground': `${c['edit-added']}99`, 'diffEditor.removedTextBackground': `${c['edit-removed']}99`, 'diffEditor.insertedLineBackground': `${c['edit-added']}80`, 'diffEditor.removedLineBackground': `${c['edit-removed']}80`, 'diffEditor.border': c.border,
      'scrollbarSlider.background': `${c.muted}40`, 'scrollbarSlider.hoverBackground': `${c.muted}66`, 'scrollbarSlider.activeBackground': `${c.muted}88`, 'editorStickyScroll.background': c['edit-bg'], 'editorStickyScrollHover.background': c['edit-line'], 'editorOverviewRuler.border': '#00000000', 'minimap.background': c['edit-bg'], 'editorGhostText.foreground': c['edit-number'],
      'peekView.border': c.accent, 'peekViewEditor.background': c.panel, 'peekViewEditorGutter.background': c.panel, 'peekViewResult.background': c.menu, 'peekViewTitle.background': c.menu, 'peekViewTitleLabel.foreground': c.text, 'peekViewTitleDescription.foreground': c.muted, 'peekViewResult.fileForeground': c.text, 'peekViewResult.lineForeground': c.muted,
      'peekViewResult.selectionBackground': c.selected, 'peekViewResult.selectionForeground': c.text, 'peekViewEditor.matchHighlightBackground': c.mark, 'peekViewResult.matchHighlightBackground': c.mark,
    },
  });
  monaco.editor.setTheme('ide');
}
let dressed = '';

function use() {
  const t = look();
  paint(t);
  if (parent !== window) paint(t, parent.document);
  dress(t);
  for (const m of monaco.editor.getModels()) {
    if (prefs.detectIndent) m.detectIndentation(prefs.insertSpaces, prefs.tabSize);
    else m.updateOptions({ tabSize: prefs.tabSize, insertSpaces: prefs.insertSpaces });
  }
  onPrefs.forEach((f) => f());
}
