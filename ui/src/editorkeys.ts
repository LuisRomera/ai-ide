import * as monaco from 'monaco-editor';
import { EditorExtensionsRegistry } from 'monaco-editor/editor/browser/editorExtensions';
import { KeybindingsRegistry } from 'monaco-editor/platform/keybinding/common/keybindingsRegistry';
import { Command, commands, keysOf, register } from './commands';
import { onPrefs, prefs } from './prefs';
import { activeEditor } from './tabs';

// The editor brings about 160 actions and its own shortcuts. Here they join the commands of the IDE, so that
// all of them are in one list, can be changed, and no key does something that the list does not say.

interface Chord { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; keyCode?: number }
interface Native { command: string; keybinding: { chords: Chord[] } | null; when?: { serialize(): string } }

const mac = /Mac/.test(navigator.platform);

/** The editor being used: one of the tabs, or a smaller one in a dialog, a panel or a page. */
export const focusedCode = (boxes = false) => monaco.editor.getEditors().find((e) => e.hasTextFocus() || (boxes && e.hasWidgetFocus()));
/** These work also from the box to find, which is part of the editor. */
const SEARCHING = /find|match|replace/i;
export const inCode = (action: string) => !!focusedCode(SEARCHING.test(action));
export function trigger(action: string, args: unknown = null) {
  const e = focusedCode(SEARCHING.test(action)) ?? activeEditor();
  if (!e.hasWidgetFocus()) e.focus();
  e.trigger('menu', action, args);
}

/** Commands of the editor that have a shortcut but no name of their own. */
const NAMED: [string, string][] = [
  ['cursorWordLeft', 'Ir a la palabra anterior'], ['cursorWordEndRight', 'Ir a la palabra siguiente'], ['cursorWordLeftSelect', 'Seleccionar hasta la palabra anterior'], ['cursorWordEndRightSelect', 'Seleccionar hasta la palabra siguiente'],
  ['cursorHome', 'Ir al principio de la línea'], ['cursorEnd', 'Ir al final de la línea'], ['cursorHomeSelect', 'Seleccionar hasta el principio de la línea'], ['cursorEndSelect', 'Seleccionar hasta el final de la línea'],
  ['cursorTop', 'Ir al principio del archivo'], ['cursorBottom', 'Ir al final del archivo'], ['cursorTopSelect', 'Seleccionar hasta el principio del archivo'], ['cursorBottomSelect', 'Seleccionar hasta el final del archivo'],
  ['cursorPageUp', 'Página anterior'], ['cursorPageDown', 'Página siguiente'], ['cursorPageUpSelect', 'Seleccionar una página hacia arriba'], ['cursorPageDownSelect', 'Seleccionar una página hacia abajo'],
  ['scrollLineUp', 'Desplazar una línea hacia arriba sin mover el cursor'], ['scrollLineDown', 'Desplazar una línea hacia abajo sin mover el cursor'], ['scrollPageUp', 'Desplazar una página hacia arriba sin mover el cursor'], ['scrollPageDown', 'Desplazar una página hacia abajo sin mover el cursor'],
  ['deleteWordLeft', 'Borrar hasta el principio de la palabra'], ['deleteWordRight', 'Borrar hasta el final de la palabra'], ['outdent', 'Quitar un nivel de sangría'],
  ['editor.action.replaceOne', 'Reemplazar este resultado'], ['editor.action.replaceAll', 'Reemplazar todos los resultados'], ['editor.action.selectAllMatches', 'Seleccionar todos los resultados'],
  ['toggleFindCaseSensitive', 'Al buscar: distinguir mayúsculas'], ['toggleFindWholeWord', 'Al buscar: palabras completas'], ['toggleFindRegex', 'Al buscar: expresiones regulares'], ['toggleFindInSelection', 'Al buscar: solo en la selección'], ['togglePreserveCase', 'Al reemplazar: conservar las mayúsculas'],
  ['editor.action.goToReferences', 'Ver los usos aquí'], ['editor.action.peekImplementation', 'Ver la implementación aquí'], ['editor.action.revealDefinitionAside', 'Abrir la definición al lado'],
  ['editor.action.quickFix', 'Arreglos del servidor de lenguaje'], ['editor.action.toggleTabFocusMode', 'Que el tabulador cambie de sitio en lugar de sangrar'],
];
/** For those who develop the editor, or that the IDE does in another way. */
const LEFT_OUT = /inspectTokens|\.dev\.|debugEditorGpu|forceRetokenize|Hover$|HoverVerbosity|ColorPicker|inlineSuggest|fontZoom|HighContrast|showContextMenu|quickCommand|findWithArgs|resetSuggestSize/;

/** A shortcut that only applies inside a list, a box or a hint that is open. Those are left as they are. */
const passing = (n: Native) => /Visible|Input|Focused|Focussed|hasNextTabstop|inSnippet|inDiffEditor|anchorSet/i.test((n.when?.serialize() ?? '').replace(/textInputFocus|editorTextFocus/g, ''));

const NUMBERED = monaco.KeyCode as unknown as Record<number, string>;
function nameOf(c: Chord): string {
  const k = NUMBERED[c.keyCode ?? 0];
  if (!k || (c.metaKey && !mac)) return '';
  const key = k.replace(/^Key(?=[A-Z]$)|^Digit(?=\d$)/, '').replace(/^(Left|Right|Up|Down)Arrow$/, 'Arrow$1').replace(/^Numpad/, 'Num');
  return [(mac ? c.metaKey : c.ctrlKey) && 'Ctrl', mac && c.ctrlKey && 'Control', c.altKey && 'Alt', c.shiftKey && 'Shift', key].filter(Boolean).join('+');
}
const numberOf = (c: Chord) => ((mac ? c.metaKey : c.ctrlKey) ? monaco.KeyMod.CtrlCmd : 0) | ((mac ? c.ctrlKey : c.metaKey) ? monaco.KeyMod.WinCtrl : 0)
  | (c.altKey ? monaco.KeyMod.Alt : 0) | (c.shiftKey ? monaco.KeyMod.Shift : 0) | (c.keyCode ?? 0);

/** What to tell the editor so that it forgets a shortcut. */
const without = (n: Native): monaco.editor.IKeybindingRule => {
  const [a, b] = n.keybinding!.chords.map(numberOf);
  return { keybinding: b ? monaco.KeyMod.chord(a, b) : a, command: `-${n.command}` };
};

/** `own`: the actions of the editor that are already commands of the IDE. */
export function setupEditorKeys(own: Set<string>) {
  const natives = new Map<string, Native[]>();
  for (const n of KeybindingsRegistry.getDefaultKeybindings() as Native[]) if (n.keybinding) natives.set(n.command, [...(natives.get(n.command) ?? []), n]);
  const taken = new Set(commands().flatMap((c) => (c.key ?? '').split(' ')));
  const gone: Native[] = [];
  const kept = new Map<string, Native[]>();

  for (const id of own) gone.push(...(natives.get(id) ?? []).filter((n) => !passing(n)));
  for (const id of ['editor.action.quickCommand', 'editor.action.showContextMenu']) gone.push(...(natives.get(id) ?? []));
  const add = (id: string, name: string, mine: Native[]): Command => {
    const keys: string[] = [];
    for (const n of mine) {
      const chords = n.keybinding!.chords;
      const key = chords.length === 1 ? nameOf(chords[0]) : '';
      // The IDE uses it for something else, or it needs two strokes and the IDE takes the first one.
      if (!key || taken.has(key)) { gone.push(n); continue; }
      kept.set(id, [...(kept.get(id) ?? []), n]);
      if (!keys.includes(key)) keys.push(key);
    }
    return { id, name, key: keys.join(' '), builtIn: true, inDialogs: true, run: () => trigger(id), when: () => inCode(id) || (document.querySelector('.menu, .palette') !== null) };
  };
  const named = new Set(NAMED.map(([id]) => id));
  const actions = [...EditorExtensionsRegistry.getEditorActions() as { id: string; label: string }[]]
    .filter((a) => !own.has(a.id) && !named.has(a.id) && !LEFT_OUT.test(a.id)).sort((a, b) => a.label.localeCompare(b.label));
  register('Editor: cursor, búsqueda y borrado', ...NAMED.filter(([id]) => !own.has(id)).map(([id, name]) => add(id, name, natives.get(id) ?? [])));
  register('Editor: otras acciones', ...actions.map((a) => add(a.id, a.label, (natives.get(a.id) ?? []).filter((n) => !passing(n)))));

  monaco.editor.addKeybindingRules(gone.map(without));
  let changed: monaco.IDisposable | null = null;
  const use = () => {
    changed?.dispose();
    // Once changed, the IDE looks for the new key and the editor must not do it with the old one.
    changed = monaco.editor.addKeybindingRules([...kept].filter(([id]) => prefs.keys[id] !== undefined).flatMap(([, list]) => list.map(without)));
  };
  use();
  onPrefs.push(use);
}

/** The lines of text without a blank one between them, around each cursor or selection. */
function paragraphs(model: monaco.editor.ITextModel, selections: monaco.Selection[]): monaco.Selection[] {
  const blank = (n: number) => !model.getLineContent(n).trim();
  const found: [number, number][] = [];
  for (const s of selections) {
    let [from, to] = [s.startLineNumber, s.endLineNumber];
    while (from > 1 && !blank(from) && !blank(from - 1)) from--;
    while (to < model.getLineCount() && !blank(to) && !blank(to + 1)) to++;
    const same = found.find(([a, b]) => from <= b && to >= a);
    if (same) { same[0] = Math.min(same[0], from); same[1] = Math.max(same[1], to); } else found.push([from, to]);
  }
  return found.map(([a, b]) => new monaco.Selection(a, 1, b, model.getLineMaxColumn(b)));
}

/** Comments the whole paragraph, or uncomments it, and leaves the cursor where it was. */
export async function commentParagraph() {
  const e = focusedCode() ?? activeEditor();
  const model = e.getModel();
  const before = e.getSelections();
  if (!model || !before) return;
  e.focus();
  const marks = model.deltaDecorations([], before.map((range) => ({ range, options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } })));
  e.setSelections(paragraphs(model, before));
  await e.getAction('editor.action.commentLine')?.run();
  e.setSelections(marks.map((id, i) => {
    const r = model.getDecorationRange(id) ?? before[i];
    return monaco.Selection.fromRange(r, before[i].getDirection());
  }));
  model.deltaDecorations(marks, []);
}

export const keysInUse = (chosen: Record<string, string>) => {
  const use = new Map<string, Command[]>();
  for (const c of commands()) for (const k of keysOf(c, chosen)) use.set(k, [...(use.get(k) ?? []), c]);
  return use;
};
