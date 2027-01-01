// Parts of the editor that it does not publish: the list of its actions and of its shortcuts.
declare module 'monaco-editor/editor/browser/editorExtensions' {
  export const EditorExtensionsRegistry: { getEditorActions(): unknown[] };
}
declare module 'monaco-editor/platform/keybinding/common/keybindingsRegistry' {
  export const KeybindingsRegistry: { getDefaultKeybindings(): unknown[] };
}
