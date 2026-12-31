import * as monaco from 'monaco-editor';

export interface Prefs {
  theme: 'dark' | 'light' | 'system';
  fontSize: number; font: string; ligatures: boolean; lineHeight: number;
  tabSize: number; insertSpaces: boolean; detectIndent: boolean;
  wrap: boolean; lineNumbers: boolean; whitespace: boolean; minimap: boolean; sticky: boolean; guides: boolean;
  autosave: boolean; formatOnSave: boolean; trimOnSave: boolean;
  inlayHints: boolean; usages: boolean; autoPopup: boolean; autoClose: boolean;
  inlineValues: boolean;
  keys: Record<string, string>;
}

const KEY = 'ai-ide.prefs';
function load(): Partial<Prefs> {
  try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; }
}
export const defaults: Prefs = {
  theme: 'dark', fontSize: 13, font: 'JetBrains Mono Variable', ligatures: true, lineHeight: 1.6,
  tabSize: 4, insertSpaces: true, detectIndent: true,
  wrap: false, lineNumbers: true, whitespace: false, minimap: false, sticky: true, guides: true,
  autosave: true, formatOnSave: false, trimOnSave: false,
  inlayHints: true, usages: true, autoPopup: true, autoClose: true,
  inlineValues: true,
  keys: {},
};
export const prefs: Prefs = { ...defaults, ...load() };
export const onPrefs: (() => void)[] = [];

const system = matchMedia('(prefers-color-scheme: dark)');
export const theme = (): 'dark' | 'light' => (prefs.theme === 'system' ? (system.matches ? 'dark' : 'light') : prefs.theme);
system.addEventListener('change', () => use());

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

function use() {
  document.documentElement.dataset.theme = theme();
  if (parent !== window) parent.document.documentElement.dataset.theme = theme();
  monaco.editor.setTheme(`ide-${theme()}`);
  for (const m of monaco.editor.getModels()) {
    if (prefs.detectIndent) m.detectIndentation(prefs.insertSpaces, prefs.tabSize);
    else m.updateOptions({ tabSize: prefs.tabSize, insertSpaces: prefs.insertSpaces });
  }
  onPrefs.forEach((f) => f());
}
