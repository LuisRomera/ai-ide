import '@fontsource-variable/jetbrains-mono/wght.css';
import * as monaco from 'monaco-editor';
import './languages';
import './style.css';
import { api, dirname, project, type Dependencies } from './api';
import * as bp from './breakpoints';
import { command, commandButton, execute, item, items, keyText, listenKeys, register, showKey, submitter } from './commands';
import { keymapText } from './keymap';
import { openThemes } from './themepage';
import { commentParagraph, inCode, setupEditorKeys, trigger } from './editorkeys';
import { addCluster, applyYaml, k8sHooks, kubernetesPanel, loadClusters } from './k8s/panel';
import { cloudPanel, loadCloud } from './cloud/panel';
import { addEngine, dockerFile, dockerPanel, loadDocker } from './docker/panel';
import { canRunQuery, consoleHere, databasePanel, loadDatabases, newConnection, pickConnection, runSql, stopSql, sqlRunning } from './database';
import * as dbg from './debug';
import { breakpointsDialog, buildTools, debugPanel, evaluateDialog, focusConsole, watchSelection } from './debugpanel';
import { absolute, allDocs, beforeSave, checkDisk, onDocSaved, reload, saveAll, saveByUser } from './docs';
import { attempt, confirm, copy, debounce, dialog, h, icon, menu, menuUnder, MenuItem, resizer, toast } from './dom';
import { forgetImports, showFixes } from './fixes';
import * as git from './git';
import { dependenciesChanged, filesChanged, hooks, onStatus, restart, states } from './lsp';
import { menuBar } from './menubar';
import { palette } from './palette';
import { agentsPanel, askAbout, loadAgents, newTalk, panelHooks, waitingCount, watchAgents } from './agents/panel';
import { branchButton, commitPanel, focusSearch, loadTodos, problemCount, problemsPanel, projectTitle, refreshGit, searchPanel, todoPanel } from './panels';
import { applyPrefs, onPrefs, prefs, theme } from './prefs';
import { chooseEnv, pythonStatus } from './python';
import { canRun, debug, edit as editRuns, loadRun, run, runBar, runFile, runWithArguments } from './run';
import { debugInBrowser, openBrowser } from './browser';
import { resultsPanel, resultsHooks } from './results';
import { openSettings } from './settings';
import * as tabs from './tabs';
import { adopt, focusTerminal, isRunning, openTerminal, restoreTerminals, runCommand, setOpenLink, setShowTerminals, stopCommand, terminalPanel } from './terminal';
import * as tree from './tree';
import { hierarchy, showUsages, usagesHooks, usagesPanel } from './usages';
import { chooseProject, goTo, welcome } from './welcome';
import { desktop, fileWindow, isFull, offerInner, shell, solo, soloLine, toggleFull } from './windows';

const app = document.getElementById('app')!;
document.body.classList.add('monaco-component'); // what the editor shows outside itself takes its colours from here
const { activeDoc, activeEditor, activePath } = tabs;

// ---------- Panels ----------

const layout = { side: 'project', sideWidth: 270, bottom: '', bottomHeight: 260, right: '', rightWidth: 420, ...stored() };
function stored() { try { return JSON.parse(localStorage.getItem('ai-ide.layout') ?? '{}'); } catch { return {}; } }

interface Panel { el: HTMLElement; icon: string; label: string; key: string; open?: () => unknown }
const sides: Record<string, Panel> = {
  project: { el: tree.treePanel, icon: 'folder', label: 'Proyecto', key: 'Alt+1' },
  commit: { el: commitPanel, icon: 'commit', label: 'Commit', key: 'Alt+0' },
  search: { el: searchPanel, icon: 'search', label: 'Buscar en el proyecto', key: 'Ctrl+Shift+F' },
  database: { el: databasePanel, icon: 'database', label: 'Bases de datos', key: 'Alt+2', open: loadDatabases },
  kubernetes: { el: kubernetesPanel, icon: 'kubernetes', label: 'Kubernetes', key: 'Alt+4', open: loadClusters },
  docker: { el: dockerPanel, icon: 'docker', label: 'Docker', key: 'Alt+7', open: loadDocker },
  cloud: { el: cloudPanel, icon: 'cloud', label: 'Nube: Azure, AWS y Google Cloud', key: 'Alt+8', open: loadCloud },
};
const bottoms: Record<string, Panel> = {
  usages: { el: usagesPanel, icon: 'usages', label: 'Usos', key: 'Alt+3' },
  results: { el: resultsPanel, icon: 'table', label: 'Resultados de consultas', key: '' },
  debug: { el: debugPanel, icon: 'debug', label: 'Depurar', key: 'Alt+5' },
  todo: { el: todoPanel, icon: 'todo', label: 'TODO', key: '', open: loadTodos },
  git: { el: git.logPanel, icon: 'branch', label: 'Git', key: 'Alt+9', open: git.loadLog },
  problems: { el: problemsPanel, icon: 'problems', label: 'Problemas', key: 'Alt+6' },
  terminal: { el: terminalPanel, icon: 'terminal', label: 'Terminal', key: 'Alt+F12' },
};

const rights: Record<string, Panel> = {
  agents: { el: agentsPanel, icon: 'agent', label: 'Agentes', key: 'Alt+A', open: loadAgents },
};

const side = h('aside', { class: 'side' }, ...Object.values(sides).map((s) => s.el));
const bottom = h('section', { class: 'bottom' }, ...Object.values(bottoms).map((b) => b.el));
const right = h('aside', { class: 'side' }, ...Object.values(rights).map((r) => r.el));
const buttons = new Map<string, HTMLButtonElement>();
const button = (id: string, p: Panel, toggle: () => void) => {
  const b = commandButton(p.icon, p.label, id === 'search' ? 'find-files' : `panel-${id}`, toggle);
  buttons.set(id, b);
  return b;
};
const strip = h('nav', { class: 'strip', 'aria-label': 'Paneles' },
  ...Object.entries(sides).map(([id, p]) => button(id, p, () => showSide(id, true))),
  commandButton('browser', 'Navegador', 'browser'),
  ...Object.entries(rights).map(([id, p]) => button(id, p, () => showRight(id, true))),
  h('span', { class: 'spacer' }),
  ...Object.entries(bottoms).map(([id, p]) => button(id, p, () => showBottom(id, true))));
buttons.get('problems')!.append(problemCount);
buttons.get('agents')!.append(waitingCount);

const sideBar = resizer('x', () => side.offsetWidth, (w) => { layout.sideWidth = Math.max(160, Math.min(w, innerWidth - 300)); arrange(); }, remember);
const rightBar = resizer('x', () => -right.offsetWidth, (w) => { layout.rightWidth = Math.max(280, Math.min(-w, innerWidth - 300)); arrange(); }, remember);
const bottomBar = resizer('y', () => bottom.offsetHeight, (x) => { layout.bottomHeight = Math.max(90, Math.min(x, innerHeight - 200)); arrange(); }, remember);

if (solo) Object.assign(layout, { side: '', bottom: '', right: '' });
function remember() { if (!solo) localStorage.setItem('ai-ide.layout', JSON.stringify(layout)); }
function arrange() {
  side.hidden = sideBar.hidden = !layout.side;
  bottom.hidden = bottomBar.hidden = !layout.bottom;
  right.hidden = rightBar.hidden = !layout.right;
  right.style.width = `${layout.rightWidth}px`;
  // What is written to an agent is not to be covered by the notices.
  document.documentElement.style.setProperty('--right', layout.right && innerWidth > 900 ? `${layout.rightWidth}px` : '0px');
  side.style.width = `${layout.sideWidth}px`;
  bottom.style.height = `${layout.bottomHeight}px`;
  for (const [id, p] of Object.entries(sides)) p.el.hidden = id !== layout.side;
  for (const [id, p] of Object.entries(bottoms)) p.el.hidden = id !== layout.bottom;
  for (const [id, p] of Object.entries(rights)) p.el.hidden = id !== layout.right;
  for (const [id, b] of buttons) b.setAttribute('aria-pressed', String([layout.side, layout.bottom, layout.right].includes(id)));
}
function showSide(id: string, toggle = false) {
  layout.side = toggle && layout.side === id ? '' : id;
  arrange();
  remember();
  if (!layout.side) activeEditor().focus();
  if (layout.side) attempt(() => sides[layout.side].open?.());
  if (layout.side === 'project') tree.treePanel.querySelector<HTMLElement>('.tree')!.focus();
}
function showRight(id: string, toggle = false) {
  layout.right = toggle && layout.right === id ? '' : id;
  arrange();
  remember();
  if (layout.right) attempt(() => rights[id].open?.()); else activeEditor().focus();
}
panelHooks.show = () => { if (layout.right !== 'agents') { layout.right = 'agents'; arrange(); remember(); } };
panelHooks.visible = () => layout.right === 'agents';
/** From the keyboard: go to the panel, or hide it when already there. */
function goSide(id: string) { showSide(id, sides[id].el.contains(document.activeElement)); }
function showBottom(id: string, toggle = false) {
  layout.bottom = toggle && layout.bottom === id ? '' : id;
  arrange();
  remember();
  if (layout.bottom === id) attempt(() => bottoms[id].open?.());
}
function toggleTerminal() {
  showBottom('terminal', true);
  if (layout.bottom === 'terminal') focusTerminal();
  else activeEditor().focus();
}
function hidePanels() {
  if (layout.side || layout.bottom || layout.right) {
    hidden = { side: layout.side, bottom: layout.bottom, right: layout.right };
    Object.assign(layout, { side: '', bottom: '', right: '' });
  } else Object.assign(layout, hidden);
  arrange();
  remember();
}
let hidden = { side: 'project', bottom: '', right: '' };

// ---------- Commands ----------

const selection = () => { const e = activeEditor(); const s = e.getSelection(); return (s && e.getModel()?.getValueInRange(s)) ?? ''; };
const findInFiles = (replace: boolean) => () => { showSide('search'); focusSearch(selection(), replace); };
const hasDoc = () => !!activeDoc();
const isManifest = () => { const d = activeDoc(); return !!d && ['yaml', 'json'].includes(d.model.getLanguageId()) && /^\s*"?apiVersion"?\s*:/m.test(d.model.getValue()) && /^\s*"?kind"?\s*:/m.test(d.model.getValue()); };
const editable = () => hasDoc() && !activeDoc()!.external;
/** In the text itself: the boxes to find or rename inside the editor keep their own keys. */
const editorFocused = () => hasDoc() && activeEditor().hasTextFocus();
const paused = () => dbg.paused();

/** A command of the editor. In a menu it works even if the editor lost the focus. */
const inEditor = () => hasDoc() && (editorFocused() || !!document.querySelector('.menu'));
const own = new Set<string>();
const ed = (id: string, name: string, key: string, action: string, args?: unknown) => {
  own.add(action);
  return { id, name, key, inDialogs: true, run: () => trigger(action, args), when: () => inCode(action) || inEditor() };
};
const action = (kind: string) => ({ kind, apply: 'never', preferred: false });

const clip = (what: 'cut' | 'copy' | 'paste') => async () => {
  const e = activeEditor();
  if (!document.activeElement?.closest('.tree, .monaco-editor, input, textarea')) e.focus();
  if (what === 'paste' && tree.focused()) return tree.pasteHere();
  if (what !== 'paste') return document.execCommand(what);
  // On plain http from another machine the browser only allows pasting with the keyboard.
  if (!navigator.clipboard?.readText) return toast(`El navegador solo permite pegar con ${showKey('Ctrl+V')}.`);
  e.trigger('menu', 'paste', { text: await navigator.clipboard.readText() });
};
/** Tables copy what is chosen in them. */
const clips = () => !document.activeElement?.closest('.grid');
const togglePref = (key: 'wrap' | 'lineNumbers' | 'whitespace' | 'minimap' | 'usages' | 'inlayHints') => ({ run: () => applyPrefs({ [key]: !prefs[key] }), checked: () => prefs[key] });
const zoom = (by: number) => () => applyPrefs({ fontSize: by ? Math.min(32, Math.max(8, prefs.fontSize + by)) : 13 });

register('Archivo',
  { id: 'new-file', name: 'Nuevo archivo…', key: 'Ctrl+Alt+Insert', run: () => tree.newFile(dirname(activePath() ?? '')) },
  { id: 'new-dir', name: 'Nueva carpeta…', run: () => tree.newDir(dirname(activePath() ?? '')) },
  { id: 'open', name: 'Abrir o crear un proyecto…', run: () => chooseProject(project.root) },
  { id: 'clone', name: 'Clonar un repositorio…', run: () => git.clone(dirname(project.root) || '/') },
  { id: 'close-project', name: 'Cerrar proyecto', run: () => goTo('') },
  { id: 'next-project', name: 'Proyecto siguiente', key: 'Ctrl+Alt+PageDown', run: () => shell()?.step(1) },
  { id: 'previous-project', name: 'Proyecto anterior', key: 'Ctrl+Alt+PageUp', run: () => shell()?.step(-1) },
  { id: 'file-window', name: 'Abrir el archivo en una ventana nueva', key: 'Shift+F4', run: () => { fileWindow(activeDoc()!.uri, activeEditor().getPosition()?.lineNumber ?? 1); void saveAll().catch(() => {}); }, when: () => !!activeDoc() },
  { id: 'db-new', name: 'Conectar a una base de datos, Kafka, Redis…', run: () => { showSide('database'); return newConnection(); } },
  { id: 'k8s-new', name: 'Conectar a Kubernetes (AKS, EKS, GKE…)', run: () => { showSide('kubernetes'); return addCluster(); } },
  { id: 'docker-new', name: 'Conectar al Docker de otra máquina…', run: () => { showSide('docker'); return addEngine(); } },
  { id: 'cloud-open', name: 'Conectar a Azure, AWS o Google Cloud…', run: () => showSide('cloud') },
  { id: 'k8s-apply', name: 'Aplicar este YAML en Kubernetes…', run: () => applyYaml(activeDoc()!.name, activeDoc()!.model.getValue()), when: isManifest },
  { id: 'settings', name: 'Ajustes…', key: 'Ctrl+Alt+S', run: () => openSettings() },
  { id: 'languages', name: 'Lenguajes y herramientas…', run: () => openSettings('Lenguajes') },
  { id: 'python-env', name: 'Entorno de Python…', run: () => chooseEnv(pythonStatus.hidden ? '' : pythonStatus.dataset.folder) },
  { id: 'save', name: 'Guardar todo', key: 'Ctrl+S', run: saveByUser },
  { id: 'reload', name: 'Recargar todo del disco', key: 'Ctrl+Alt+Y', run: reloadAll },
  { id: 'revert-file', name: 'Recargar este archivo del disco', run: async () => reload(activeDoc()!), when: editable },
  { id: 'download', name: 'Descargar este archivo', run: download, when: hasDoc },
  { id: 'history', name: 'Historial local…', run: () => git.localHistory(activePath()!), when: editable },
  { id: 'rename-file', name: 'Cambiar nombre o mover el archivo…', run: () => tree.rename(activePath()!), when: editable },
  { id: 'delete-file', name: 'Mover el archivo a la papelera…', run: () => tree.remove(activePath()!), when: editable },
);
register('Edición',
  ed('undo', 'Deshacer', 'Ctrl+Z', 'undo'), ed('redo', 'Rehacer', 'Ctrl+Shift+Z', 'redo'),
  // The browser does these, which also reaches what a page can only do with its permission.
  { id: 'cut', name: 'Cortar', key: 'Ctrl+X', native: () => true, run: clip('cut'), when: () => clips() && (editable() || tree.focused()) },
  { id: 'copy', name: 'Copiar', key: 'Ctrl+C', native: () => true, run: clip('copy'), when: () => clips() && (hasDoc() || tree.focused()) },
  { id: 'paste', name: 'Pegar', key: 'Ctrl+V', native: () => true, run: clip('paste'), when: () => clips() && (editable() || tree.focused()) },
  { id: 'copy-path', name: 'Copiar la ruta del archivo', key: 'Ctrl+Shift+C', run: () => copy(activeDoc()!.external ? activeDoc()!.path : absolute(activePath()!)), when: hasDoc },
  { id: 'copy-reference', name: 'Copiar referencia (archivo:línea)', key: 'Ctrl+Alt+Shift+C', run: () => copy(`${activeDoc()!.path}:${activeEditor().getPosition()!.lineNumber}`), when: hasDoc },
  ed('find', 'Buscar en el archivo', 'Ctrl+F', 'actions.find'), ed('replace', 'Reemplazar en el archivo', 'Ctrl+R', 'editor.action.startFindReplaceAction'),
  ed('find-next', 'Siguiente resultado', 'F3', 'editor.action.nextMatchFindAction'), ed('find-previous', 'Resultado anterior', 'Shift+F3', 'editor.action.previousMatchFindAction'),
  { id: 'find-files', name: 'Buscar en el proyecto…', key: 'Ctrl+Shift+F', run: findInFiles(false) },
  { id: 'replace-files', name: 'Reemplazar en el proyecto…', key: 'Ctrl+Shift+R', run: findInFiles(true) },
  ed('select-all', 'Seleccionar todo', 'Ctrl+A', 'editor.action.selectAll'), ed('expand', 'Ampliar la selección', 'Ctrl+W', 'editor.action.smartSelect.expand'), ed('shrink', 'Reducir la selección', 'Ctrl+Shift+W', 'editor.action.smartSelect.shrink'),
  { id: 'column', name: 'Selección por columnas', key: 'Alt+Shift+Insert', run: () => { column = !column; tabs.codeEditors().forEach((e) => e.updateOptions({ columnSelection: column })); }, checked: () => column },
  ed('next-occurrence', 'Añadir la siguiente aparición', 'Alt+J', 'editor.action.addSelectionToNextFindMatch'), ed('all-occurrences', 'Seleccionar todas las apariciones', 'Ctrl+Alt+Shift+J', 'editor.action.selectHighlights'),
  ed('cursor-above', 'Añadir un cursor arriba', '', 'editor.action.insertCursorAbove'), ed('cursor-below', 'Añadir un cursor abajo', '', 'editor.action.insertCursorBelow'),
  ed('duplicate', 'Duplicar la línea', 'Ctrl+D', 'editor.action.copyLinesDownAction'), ed('delete-line', 'Borrar la línea', 'Ctrl+Y', 'editor.action.deleteLines'), ed('join', 'Unir líneas', 'Ctrl+Shift+J', 'editor.action.joinLines'),
  ed('new-line', 'Empezar una línea nueva', 'Shift+Enter', 'editor.action.insertLineAfter'), ed('sort', 'Ordenar las líneas', '', 'editor.action.sortLinesAscending'),
  ed('upper', 'Pasar a mayúsculas', 'Ctrl+Shift+U', 'editor.action.transformToUppercase'), ed('lower', 'Pasar a minúsculas', '', 'editor.action.transformToLowercase'),
);
register('Ver',
  ...Object.entries(sides).filter(([id]) => id !== 'search').map(([id, p]) => ({ id: `panel-${id}`, name: `Panel ${p.label}`, key: p.key, run: () => goSide(id), checked: () => layout.side === id })),
  ...Object.entries(bottoms).filter(([id]) => id !== 'terminal').map(([id, p]) => ({ id: `panel-${id}`, name: `Panel ${p.label}`, key: p.key, run: () => showBottom(id, true), checked: () => layout.bottom === id })),
  ...Object.entries(rights).map(([id, p]) => ({ id: `panel-${id}`, name: `Panel ${p.label}`, key: p.key, run: () => showRight(id, rights[id].el.contains(document.activeElement)), checked: () => layout.right === id })),
  { id: 'panel-terminal', name: 'Panel Terminal', key: 'Alt+F12', run: toggleTerminal, checked: () => layout.bottom === 'terminal' },
  { id: 'hide-panels', name: 'Ocultar o mostrar todos los paneles', key: 'Ctrl+Shift+F12', run: hidePanels },
  { id: 'fullscreen', name: 'Pantalla completa', key: 'F11', run: toggleFull, native: () => !desktop(), checked: isFull },
  ...([['code', 'solo el código'], ['both', 'código y vista previa'], ['preview', 'solo la vista previa']] as const).map(([m, name]) => (
    { id: `md-${m}`, name: `Markdown: ${name}`, run: () => tabs.setMode(m), when: () => !!tabs.activeMode(), checked: () => tabs.activeMode() === m })),
  { id: 'theme', name: 'Cambiar entre tema claro y oscuro', run: () => applyPrefs({ theme: theme() === 'dark' ? prefs.themeLight : prefs.themeDark }) },
  { id: 'themes', name: 'Temas de color…', run: openThemes },
  { id: 'zoom-in', name: 'Letra más grande', key: 'Alt+Shift+Period', run: zoom(1) }, { id: 'zoom-out', name: 'Letra más pequeña', key: 'Alt+Shift+Comma', run: zoom(-1) }, { id: 'zoom-reset', name: 'Letra de tamaño normal', run: zoom(0) },
  { id: 'wrap', name: 'Ajustar las líneas largas', ...togglePref('wrap') }, { id: 'line-numbers', name: 'Números de línea', ...togglePref('lineNumbers') },
  { id: 'whitespace', name: 'Espacios y tabuladores', ...togglePref('whitespace') }, { id: 'minimap', name: 'Minimapa', ...togglePref('minimap') },
  { id: 'usage-counts', name: 'Usos encima de las funciones', ...togglePref('usages') }, { id: 'inlay', name: 'Tipos y parámetros en el código', ...togglePref('inlayHints') },
  ed('doc', 'Documentación rápida', 'Ctrl+Q', 'editor.action.showHover'), ed('peek', 'Ver la definición aquí', 'Ctrl+Shift+I', 'editor.action.peekDefinition'), ed('params', 'Información de los parámetros', 'Ctrl+P', 'editor.action.triggerParameterHints'),
);
register('Navegar',
  { id: 'everywhere', name: 'Buscar en todo…', key: 'Shift+Shift', run: () => palette('all') },
  { id: 'go-symbol', name: 'Ir a una clase o símbolo…', key: 'Ctrl+N', run: () => palette('symbols') },
  { id: 'go-file', name: 'Ir a un archivo…', key: 'Ctrl+Shift+N', run: () => palette('files') },
  { id: 'recent', name: 'Archivos recientes…', key: 'Ctrl+E', run: () => palette('recent') },
  { id: 'find-action', name: 'Buscar una acción…', key: 'Ctrl+Shift+A F1', run: () => palette('actions') },
  { id: 'back', name: 'Atrás', key: 'Ctrl+Alt+ArrowLeft', run: tabs.back, when: tabs.canGoBack }, { id: 'forward', name: 'Adelante', key: 'Ctrl+Alt+ArrowRight', run: tabs.forward, when: tabs.canGoForward },
  ed('definition', 'Ir a la definición o a los usos', 'Ctrl+B', 'editor.action.revealDefinition'), ed('implementation', 'Ir a la implementación', 'Ctrl+Alt+B', 'editor.action.goToImplementation'), ed('type', 'Ir al tipo', 'Ctrl+Shift+B', 'editor.action.goToTypeDefinition'),
  { id: 'usages', name: 'Buscar usos', key: 'Alt+F7', run: showUsages, when: hasDoc },
  { id: 'callers', name: 'Jerarquía: quién llama aquí', key: 'Ctrl+Alt+H', run: () => hierarchy('callers'), when: hasDoc }, { id: 'callees', name: 'Jerarquía: a quién llama', run: () => hierarchy('callees'), when: hasDoc },
  { id: 'subtypes', name: 'Jerarquía: clases que heredan', key: 'Ctrl+H', run: () => hierarchy('subtypes'), when: hasDoc }, { id: 'supertypes', name: 'Jerarquía: de qué hereda', run: () => hierarchy('supertypes'), when: hasDoc },
  ed('structure', 'Estructura del archivo', 'Ctrl+F12', 'editor.action.quickOutline'), ed('line', 'Ir a la línea…', 'Ctrl+G', 'editor.action.gotoLine'),
  ed('next-problem', 'Siguiente problema', 'F2', 'editor.action.marker.nextInFiles'), ed('previous-problem', 'Problema anterior', 'Shift+F2', 'editor.action.marker.prevInFiles'),
  ed('bracket', 'Ir a la llave que corresponde', 'Ctrl+Shift+M', 'editor.action.jumpToBracket'),
  { id: 'reveal', name: 'Mostrar el archivo en el proyecto', key: 'Alt+F1', run: () => { showSide('project'); return tree.revealActive(); }, when: editable },
);
register('Código',
  ed('generate', 'Generar…', 'Alt+Insert', 'editor.action.sourceAction', action('source')), ed('complete', 'Completar', 'Ctrl+Space', 'editor.action.triggerSuggest'), { id: 'fix', name: 'Importar o arreglar…', key: 'Alt+Enter', run: () => showFixes(activeEditor()), when: inEditor },
  { id: 'fix-too', name: 'Importar o arreglar (otro atajo)', key: 'Ctrl+Enter', run: () => showFixes(activeEditor()), when: () => inEditor() && !canRunQuery() },
  // On a keyboard whose / is Shift+7, such as the Spanish one, that is the key people press.
  ed('comment', 'Comentar la línea o las líneas elegidas', 'Ctrl+Slash Ctrl+Shift+7 Ctrl+NumDivide', 'editor.action.commentLine'),
  { id: 'comment-paragraph', name: 'Comentar el párrafo', key: 'Ctrl+Alt+Slash Ctrl+Alt+7 Ctrl+Alt+NumDivide', inDialogs: true, run: commentParagraph, when: () => inCode('comment') || inEditor() },
  ed('comment-block', 'Comentar la selección como bloque', 'Ctrl+Shift+Slash Ctrl+Shift+NumDivide', 'editor.action.blockComment'),
  ed('format', 'Dar formato al archivo', 'Ctrl+Alt+L', 'editor.action.formatDocument'), ed('format-selection', 'Dar formato a la selección', '', 'editor.action.formatSelection'),
  ed('imports', 'Organizar las importaciones', 'Ctrl+Alt+O', 'editor.action.organizeImports'), ed('indent', 'Corregir la sangría', 'Ctrl+Alt+I', 'editor.action.reindentselectedlines'),
  ed('line-up', 'Mover la línea arriba', 'Alt+Shift+ArrowUp', 'editor.action.moveLinesUpAction'), ed('line-down', 'Mover la línea abajo', 'Alt+Shift+ArrowDown', 'editor.action.moveLinesDownAction'),
  ed('fold', 'Plegar', 'Ctrl+NumSubtract', 'editor.fold'), ed('unfold', 'Desplegar', 'Ctrl+NumAdd', 'editor.unfold'), ed('fold-all', 'Plegar todo', 'Ctrl+Shift+NumSubtract', 'editor.foldAll'), ed('unfold-all', 'Desplegar todo', 'Ctrl+Shift+NumAdd', 'editor.unfoldAll'),
);
register('Agentes',
  { id: 'agent-ask', name: 'Preguntar al agente por esto', key: 'Ctrl+Alt+A', run: () => askAbout(), when: () => editable() && !solo },
  { id: 'agent-new', name: 'Conversación nueva con el agente', run: newTalk, when: () => !solo },
);
register('Refactorizar',
  ed('refactor', 'Refactorizar esto…', 'Ctrl+Alt+Shift+T', 'editor.action.refactor', action('refactor')), ed('rename', 'Cambiar nombre…', 'Shift+F6', 'editor.action.rename'),
  ed('extract', 'Extraer variable, método o constante…', 'Ctrl+Alt+M', 'editor.action.refactor', action('refactor.extract')), ed('inline', 'Integrar en su sitio (inline)…', 'Ctrl+Alt+N', 'editor.action.refactor', action('refactor.inline')),
  ed('rewrite', 'Reescribir…', '', 'editor.action.refactor', action('refactor.rewrite')),
);
register('Ejecutar y depurar',
  { id: 'run', name: 'Ejecutar', key: 'Shift+F10', run, when: canRun }, { id: 'debug', name: 'Depurar', key: 'Shift+F9', run: debug, when: canRun },
  { id: 'run-file', name: 'Ejecutar el archivo actual', key: 'Ctrl+Shift+F10', run: () => runFile(activePath()!), when: editable }, { id: 'debug-file', name: 'Depurar el archivo actual', key: 'Ctrl+Shift+F9', run: () => dbg.debugFile(activePath()!), when: editable },
  { id: 'sql-run', name: 'Ejecutar la consulta', key: 'Ctrl+Enter', run: runSql, when: () => canRunQuery() && (editorFocused() || !!document.querySelector('.menu')) },
  { id: 'sql-stop', name: 'Detener la consulta', run: stopSql, when: sqlRunning },
  { id: 'sql-console', name: 'Abrir una consola de base de datos…', run: consoleHere }, { id: 'sql-connection', name: 'Elegir la base de datos de este archivo SQL…', run: pickConnection, when: () => editable() && activeDoc()!.model.getLanguageId() === 'sql' },
  { id: 'run-args', name: 'Ejecutar con argumentos…', run: runWithArguments, when: editable }, { id: 'run-edit', name: 'Editar configuraciones…', run: editRuns },
  { id: 'attach', name: 'Conectar el depurador a un programa…', run: attachDialog },
  { id: 'browser', name: 'Abrir el navegador', key: 'Alt+F2', run: () => openBrowser() }, { id: 'browser-debug', name: 'Depurar una página web en el navegador', run: debugInBrowser },
  { id: 'stop', name: 'Detener', key: 'Ctrl+F2', run: () => (dbg.active() ? dbg.stop() : stopCommand()), when: () => dbg.active() || isRunning() },
  { id: 'debug-restart', name: 'Volver a empezar la depuración', run: dbg.restartDebug, when: dbg.active },
  { id: 'resume', name: 'Continuar', key: 'F9', run: dbg.resume, when: paused }, { id: 'pause', name: 'Pausar', run: dbg.pause, when: () => dbg.active() && !paused() },
  { id: 'step-over', name: 'Siguiente línea', key: 'F8', run: dbg.stepOver, when: paused }, { id: 'step-into', name: 'Entrar en la función', key: 'F7', run: dbg.stepInto, when: paused },
  { id: 'step-out', name: 'Salir de la función', key: 'Shift+F8', run: dbg.stepOut, when: paused }, { id: 'run-to-cursor', name: 'Ejecutar hasta el cursor', key: 'Alt+F9', run: dbg.runToCursor, when: paused },
  { id: 'show-current', name: 'Mostrar dónde está parado', key: 'Alt+F10', run: dbg.showCurrent, when: paused },
  { id: 'evaluate', name: 'Evaluar expresión…', key: 'Alt+F8', run: evaluateDialog, when: paused }, { id: 'watch', name: 'Observar una expresión…', run: watchSelection },
  { id: 'console', name: 'Consola de depuración', run: () => { showBottom('debug'); focusConsole(); } },
  { id: 'breakpoint', name: 'Poner o quitar un punto de interrupción', key: 'Ctrl+F8', run: bp.toggleHere, when: hasDoc }, { id: 'breakpoints', name: 'Ver los puntos de interrupción…', key: 'Ctrl+Shift+F8', run: breakpointsDialog },
  { id: 'mute', name: 'Silenciar los puntos de interrupción', run: bp.toggleMuted, checked: () => bp.muted },
);
register('Git',
  { id: 'commit', name: 'Commit…', key: 'Ctrl+K', run: () => showSide('commit'), when: git.inRepo }, { id: 'push', name: 'Push', key: 'Ctrl+Shift+K', run: git.push, when: git.inRepo },
  { id: 'pull', name: 'Pull', key: 'Ctrl+T', run: git.pull, when: git.inRepo }, { id: 'fetch', name: 'Fetch', run: git.fetchAll, when: git.inRepo },
  { id: 'log', name: 'Ver el historial', run: () => git.showLog(), when: git.inRepo }, { id: 'file-log', name: 'Historial de este archivo', run: () => git.showLog(activePath()!), when: () => git.inRepo() && editable() },
  { id: 'blame', name: 'Autor de cada línea (blame)', run: git.blame, when: () => git.inRepo() && editable(), checked: () => git.isBlamed() },
  { id: 'diff', name: 'Ver los cambios de este archivo', key: 'Ctrl+Alt+D', run: () => tabs.openDiff(activePath()!), when: () => git.inRepo() && editable() }, { id: 'diff-branch', name: 'Comparar con otra rama…', run: () => git.compareWithBranch(activePath()!), when: () => git.inRepo() && editable() },
  { id: 'branch-new', name: 'Nueva rama…', key: 'Ctrl+Alt+Shift+N', run: () => git.newBranch(), when: git.inRepo }, { id: 'branch-switch', name: 'Cambiar de rama…', run: () => branchButton.click(), when: git.inRepo },
  { id: 'branch-rename', name: 'Cambiar el nombre de la rama…', run: git.renameBranch, when: git.inRepo }, { id: 'branch-delete', name: 'Borrar una rama…', run: git.deleteBranch, when: git.inRepo },
  { id: 'merge', name: 'Fusionar (merge)…', run: git.merge, when: git.inRepo }, { id: 'rebase', name: 'Rebase…', run: git.rebase, when: git.inRepo },
  { id: 'op-continue', name: 'Continuar la operación a medias', run: git.operation('--continue'), when: git.inRepo }, { id: 'op-abort', name: 'Cancelar la operación a medias', run: git.operation('--abort'), when: git.inRepo },
  { id: 'stash', name: 'Guardar cambios aparte (stash)…', run: git.stash, when: git.inRepo }, { id: 'unstash', name: 'Recuperar cambios guardados…', run: git.unstash, when: git.inRepo },
  { id: 'tag', name: 'Nueva etiqueta…', run: () => git.tag(), when: git.inRepo }, { id: 'remote', name: 'Repositorio remoto…', run: git.remotes, when: git.inRepo },
  { id: 'git-init', name: 'Crear un repositorio Git', run: async () => { await api.gitDo('init'); await refreshGit(); }, when: () => !git.inRepo() },
);
register('Ventana',
  { id: 'terminal', name: 'Nuevo terminal', run: () => openTerminal('') }, { id: 'terminal-here', name: 'Terminal en la carpeta del archivo', run: () => openTerminal(dirname(activePath()!)), when: editable },
  { id: 'split-right', name: 'Dividir a la derecha', run: () => tabs.split('row'), when: hasDoc }, { id: 'split-down', name: 'Dividir abajo', run: () => tabs.split('column'), when: hasDoc },
  { id: 'open-right', name: 'Abrir otro archivo a la derecha…', run: () => palette('files', 'row') }, { id: 'open-down', name: 'Abrir otro archivo abajo…', run: () => palette('files', 'column') },
  { id: 'unsplit', name: 'Quitar la división', run: tabs.unsplit, when: tabs.isSplit }, { id: 'other-pane', name: 'Pasar al otro lado de la división', run: tabs.otherPane, when: tabs.isSplit },
  { id: 'next-tab', name: 'Pestaña siguiente', key: 'Alt+ArrowRight', run: () => tabs.cycle(1) }, { id: 'previous-tab', name: 'Pestaña anterior', key: 'Alt+ArrowLeft', run: () => tabs.cycle(-1) },
  { id: 'close', name: 'Cerrar la pestaña', key: 'Ctrl+F4', run: tabs.closeActive, when: hasDoc }, { id: 'close-others', name: 'Cerrar las demás pestañas', run: tabs.closeOthers }, { id: 'close-all', name: 'Cerrar todas las pestañas', run: tabs.closeAll },
  { id: 'restart-lsp', name: 'Reiniciar los servidores de lenguaje', run: restart },
);
register('Ayuda',
  { id: 'keys', name: 'Atajos de teclado', run: showKeys }, { id: 'keys-edit', name: 'Cambiar los atajos de teclado…', run: () => openSettings('Atajos') }, { id: 'about', name: 'Acerca de AI IDE', run: about },
);
const elsewhere = { run: () => {}, local: true };
register('Árbol, listas y tablas',
  { id: 'list-open', name: 'Abrir lo elegido', key: 'Enter', ...elsewhere }, { id: 'tree-beside', name: 'Abrir el archivo al lado', key: 'Shift+Enter', ...elsewhere },
  { id: 'list-delete', name: 'Borrar lo elegido…', key: 'Delete', ...elsewhere }, { id: 'tree-rename', name: 'Cambiar el nombre en el árbol…', key: 'F2', ...elsewhere },
  { id: 'list-copy', name: 'Copiar los nombres o el valor de una tabla', key: 'Ctrl+C', ...elsewhere }, { id: 'list-all', name: 'Elegir todas las filas', key: 'Ctrl+A', ...elsewhere },
  { id: 'list-menu', name: 'Abrir el menú de lo elegido', key: 'ContextMenu Shift+F10', ...elsewhere },
  { id: 'submit', name: 'Evaluar o aplicar lo escrito en un cuadro de varias líneas', key: 'Ctrl+Enter', inDialogs: true, run: () => submitter()?.(), when: () => !!submitter() },
);
register('Navegador web',
  { id: 'web-reload', name: 'Recargar la página', key: 'F5 Ctrl+R', ...elsewhere }, { id: 'web-reload-all', name: 'Recargar la página sin usar la caché', key: 'Ctrl+F5 Ctrl+Shift+R', ...elsewhere },
  { id: 'web-tools', name: 'Herramientas de la página', key: 'F12', ...elsewhere }, { id: 'web-address', name: 'Ir a la dirección', key: 'Ctrl+L', ...elsewhere },
);
setupEditorKeys(own);
let column = false;

const recentProjects = async (): Promise<(MenuItem | null)[]> => {
  const { recent } = await api.info();
  const list = recent.filter((p) => p !== project.root).map((p) => ({ label: p, run: () => goTo(p) }));
  return list.length ? list : [{ label: 'No hay otros proyectos', disabled: true }];
};
const sub = (label: string, ids: string): MenuItem => ({ label, sub: () => items(ids) });

const bar = menuBar([
  ['Archivo', () => [...items('new-file new-dir - open db-new k8s-new docker-new cloud-open'), { label: 'Proyectos recientes', sub: recentProjects }, ...items('clone close-project next-project previous-project - settings themes languages python-env - save reload revert-file history - rename-file delete-file download file-window')]],
  ['Editar', () => [...items('undo redo - cut copy paste copy-path copy-reference - find replace find-next find-previous find-files replace-files -'),
    sub('Selección y cursores', 'select-all expand shrink column - next-occurrence all-occurrences cursor-above cursor-below'), sub('Líneas y texto', 'duplicate delete-line join new-line sort - upper lower')]],
  ['Ver', () => [sub('Paneles', 'panel-project panel-commit panel-database panel-kubernetes panel-docker panel-cloud panel-agents panel-results panel-usages panel-debug panel-todo panel-git panel-problems panel-terminal - hide-panels'), sub('Apariencia', 'themes theme - zoom-in zoom-out zoom-reset'),
    sub('Editor', 'line-numbers wrap whitespace minimap usage-counts inlay'), sub('Markdown', 'md-code md-both md-preview'), null, ...items('fullscreen browser - doc peek params - recent')]],
  ['Navegar', () => items('back forward - everywhere go-symbol go-file line structure - definition implementation type usages - callers callees subtypes supertypes - next-problem previous-problem bracket reveal')],
  ['Código', () => [...items('agent-ask agent-new - generate complete fix - comment comment-paragraph comment-block - format format-selection imports indent - line-up line-down'), sub('Plegar', 'fold unfold fold-all unfold-all')]],
  ['Refactorizar', () => items('refactor - rename extract inline rewrite - rename-file delete-file')],
  ['Ejecutar', () => [...items('run debug run-file debug-file run-args run-edit - browser browser-debug attach - stop debug-restart - resume pause step-over step-into step-out run-to-cursor show-current - evaluate watch console - breakpoint breakpoints mute'), null, sub('Consultas', 'sql-run sql-stop - sql-console sql-connection')]],
  ['Git', () => (git.inRepo()
    ? [...items('commit push pull fetch - log'), sub('Este archivo', 'diff diff-branch file-log blame'), sub('Ramas', 'branch-switch branch-new branch-rename branch-delete - merge rebase - op-continue op-abort'), ...items('stash unstash tag remote - clone')]
    : items('git-init clone'))],
  ['Ventana', () => items('terminal terminal-here - open-right open-down split-right split-down unsplit other-pane - next-tab previous-tab - close close-others close-all - restart-lsp')],
  ['Ayuda', () => items('find-action keys keys-edit - about')],
]);

async function reloadAll() {
  await saveAll();
  await Promise.all([tree.refreshDirs(tree.visibleDirs()), checkDisk(new Set(tabs.openPaths().map(dirname))), refreshGit()]);
}
function download() {
  const d = activeDoc()!;
  const a = h('a', { href: URL.createObjectURL(new Blob([d.model.getValue()])), download: d.name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function showKeys() {
  let change = false;
  await dialog({ title: 'Atajos de teclado', ok: 'Cerrar', cancel: '', wide: true, body: [
    h('p', {}, h('button', { type: 'button', onclick: (e: Event) => { change = true; (e.target as HTMLElement).closest('dialog')!.close(); } }, 'Cambiar los atajos…')),
    h('div', { class: 'keys' }, ...keymapText().map(([group, list]) => h('section', {}, h('h3', {}, group), h('dl', {}, ...list.flatMap(([name, keys]) => [h('dt', {}, name), h('dd', {}, ...keys.map((k) => h('kbd', {}, k)))]))))),
  ] });
  if (change) await openSettings('Atajos');
}
async function about() {
  const i = await api.info();
  await dialog({ title: 'AI IDE', ok: 'Cerrar', cancel: '', body: [h('p', {}, `Versión ${i.version}`), h('p', { class: 'muted' }, `Servidor en ${i.os} ${i.arch}`)] });
}
async function attachDialog() {
  const kind = h('select', {}, h('option', { value: 'python' }, 'Python (debugpy)'), h('option', { value: 'node' }, 'Node.js (--inspect)'), h('option', { value: 'java' }, 'Java (JDWP)'));
  const host = h('input', { value: '127.0.0.1' });
  const port = h('input', { type: 'number', value: '5678' });
  kind.addEventListener('change', () => { port.value = { python: '5678', node: '9229', java: '5005' }[kind.value]!; });
  await dialog({ title: 'Conectar el depurador', ok: 'Conectar', body: [h('label', {}, 'Tipo de programa', kind), h('label', {}, 'Equipo', host), h('label', {}, 'Puerto', port)],
    submit: () => dbg.attach(kind.value as 'python', host.value.trim(), Number(port.value)) });
}

beforeSave.push(async (d) => {
  if (prefs.trimOnSave && d.path.slice(-3) !== '.md') {
    const edits = d.model.getLinesContent().flatMap((l, i) => { const t = l.trimEnd().length; return t < l.length ? [{ range: new monaco.Range(i + 1, t + 1, i + 1, l.length + 1), text: '' }] : []; });
    d.model.pushEditOperations([], edits, () => null);
  }
  if (prefs.formatOnSave && d === activeDoc()) await activeEditor().getAction('editor.action.formatDocument')?.run();
});

hooks.install = async (tool) => {
  const code = await adopt(await api.installTool(tool));
  if (code !== 0) return toast('La instalación no ha terminado bien. Mira el terminal.', 'error');
  // Monaco's own support for these languages can only be replaced on a fresh page. Terminals survive.
  if (tool === 'typescript') { await saveAll(); location.reload(); return; }
  toast('Herramienta instalada.');
  restart();
};
resultsHooks.show = () => showBottom('results');
usagesHooks.show = () => showBottom('usages');
git.gitHooks.showLog = () => { layout.bottom = 'git'; arrange(); remember(); };
dbg.onStart.push(() => showBottom('debug'));
let wasPaused = false;
dbg.onState.push(() => {
  // Show the variables when the program stops, but do not cover its terminal on every step.
  if (dbg.paused() && !wasPaused) showBottom('debug');
  wasPaused = dbg.paused();
});
tabs.tabMenu.push((doc) => (doc.external ? [] : [
  null, { label: 'Mostrar en el proyecto', run: () => { showSide('project'); return tree.revealActive(); } }, ...fileExtras(doc.path)]));
const fileExtras = (path: string): (MenuItem | null)[] => [
  ...(solo ? [] : [{ label: 'Preguntar al agente por esto', run: () => askAbout(`@${path} `, false) }]),
  ...dockerFile(path, absolute),
  ...(git.inRepo() ? [{ label: 'Historial en Git', run: () => git.showLog(path) }, { label: 'Comparar con otra rama…', run: () => git.compareWithBranch(path) }] : []),
  { label: 'Historial local…', run: () => git.localHistory(path) },
  ...(/\.(html?|svg)$/i.test(path) ? [{ label: 'Abrir en el navegador', run: () => openBrowser(monaco.Uri.file(absolute(path)).toString(true)) }] : []),
];

// The menu of the editor itself.
tabs.extendEditors((editor) => {
  editor.updateOptions({ contextmenu: false }); // that of Monaco has other names and shortcuts
  editor.onContextMenu((e) => {
    const T = monaco.editor.MouseTargetType;
    const at = e.target.position;
    if (!editor.getModel() || [T.GUTTER_GLYPH_MARGIN, T.GUTTER_LINE_NUMBERS, T.SCROLLBAR, T.OVERLAY_WIDGET].includes(e.target.type)) return;
    e.event.preventDefault();
    if (at && !editor.getSelection()?.containsPosition(at)) editor.setPosition(at);
    editor.focus();
    const usable = (ids: string) => { const list = items(ids).filter((i) => !i?.disabled); return list.filter((i, n) => i || (n > 0 && list[n - 1] && n < list.length - 1)); };
    menu(e.event.browserEvent.clientX, e.event.browserEvent.clientY, usable('fix - definition implementation type usages callers - rename refactor format - comment comment-paragraph comment-block - cut copy paste - sql-run run-file debug-file evaluate watch - blame file-log - agent-ask'));
  });
});

setOpenLink(openBrowser);
k8sHooks.openLink = (url) => (url.startsWith('panel:') ? showSide(url.slice(6)) : openBrowser(url));
k8sHooks.install = (tool) => hooks.install(tool);

// ---------- Status bar ----------

const where = h('span', { class: 'path' });
const cursor = h('button', { title: 'Ir a la línea', onclick: () => { activeEditor().focus(); execute('line'); } });
const eol = h('button', { title: 'Fin de línea', onclick: () => menuUnder(eol, [
  { label: 'LF (Linux y macOS)', run: () => activeDoc()?.model.pushEOL(monaco.editor.EndOfLineSequence.LF) },
  { label: 'CRLF (Windows)', run: () => activeDoc()?.model.pushEOL(monaco.editor.EndOfLineSequence.CRLF) },
]) });
const indent = h('button', { title: 'Sangría de este archivo', onclick: () => menuUnder(indent, [
  ...[2, 4, 8].map((n) => ({ label: `${n} espacios`, run: () => { activeDoc()?.model.updateOptions({ tabSize: n, insertSpaces: true }); drawStatus(); } })),
  { label: 'Tabuladores', run: () => { activeDoc()?.model.updateOptions({ insertSpaces: false }); drawStatus(); } },
]) });
const language = h('button', { title: 'Lenguaje de este archivo', onclick: () => attempt(async () => {
  const all = monaco.languages.getLanguages().map((l) => ({ id: l.id, name: l.aliases?.[0] ?? l.id })).sort((a, b) => a.name.localeCompare(b.name));
  const name = await git.choose('Lenguaje de este archivo', 'Lenguaje', all.map((l) => l.name), 'Usar');
  const d = activeDoc();
  if (name && d) { monaco.editor.setModelLanguage(d.model, all.find((l) => l.name === name)!.id); drawStatus(); }
}) });
const server = h('button', { onclick: () => attempt(serverInfo) });
const offline = h('span', { class: 'offline', hidden: true }, 'Sin conexión, reintentando…');
const statusBar = h('footer', { class: 'status' }, where, offline, h('span', { class: 'spacer' }), server, pythonStatus, cursor, eol, indent, language);

function drawStatus() {
  const d = activeDoc();
  const p = activeEditor().getPosition();
  where.textContent = d ? (d.external ? d.path : `${project.name}/${d.path}`) : project.root;
  const id = d?.model.getLanguageId() ?? '';
  language.textContent = d ? monaco.languages.getLanguages().find((l) => l.id === id)?.aliases?.[0] ?? id : '';
  cursor.hidden = !d || !p;
  cursor.textContent = p ? `${p.lineNumber}:${p.column}` : '';
  eol.hidden = indent.hidden = language.hidden = !d;
  eol.textContent = d?.model.getEOL() === '\r\n' ? 'CRLF' : 'LF';
  const o = d?.model.getOptions();
  indent.textContent = o ? (o.insertSpaces ? `${o.tabSize} espacios` : 'Tabuladores') : '';
  const s = states.get(id);
  server.hidden = !d || !s;
  server.textContent = s?.text ?? '';
  server.classList.toggle('offer', !!s?.tool);
  server.title = s?.hint ?? 'Servidor de lenguaje';
}
function serverInfo() {
  const s = states.get(activeDoc()?.model.getLanguageId() ?? '');
  if (s?.tool) return hooks.install(s.tool);
  if (!s?.hint) return toast('El servidor de lenguaje está en marcha.');
  if (s.text.endsWith('detenido')) return restart();
  toast(`Para tener autocompletado y navegación, instálalo en la máquina donde se ejecuta el IDE: ${s.hint}. Después usa «Reiniciar los servidores de lenguaje».`);
}
tabs.onActive.push(drawStatus);
tabs.onCursor.push(drawStatus);
onStatus.push(drawStatus);

// ---------- Changes on disk ----------

let watcher: WebSocket | null = null;
let watchedNow = '';

function watch() {
  const dirs = [...new Set(['', '.git', '.git/refs/heads', ...tree.visibleDirs(), ...allDocs().filter((d) => !d.external).map((d) => dirname(d.path))])].sort();
  const text = JSON.stringify(dirs);
  if (watcher?.readyState === WebSocket.OPEN && text !== watchedNow) watcher.send((watchedNow = text));
}

function connectWatcher() {
  watcher = api.socket('/ws/watch', { root: project.root });
  watcher.onopen = () => {
    const back = !offline.hidden;
    offline.hidden = true;
    watchedNow = '';
    watch();
    if (back) attempt(reloadAll);
  };
  watcher.onmessage = (e) => {
    const message = JSON.parse(e.data) as { changed: string[]; files?: Record<string, boolean>; dependencies?: Dependencies };
    if (message.dependencies) return newDependencies(message.dependencies);
    filesChanged(message.files ?? {});
    const changed = new Set<string>(message.changed);
    refreshGitSoon();
    const dirs = [...changed].filter((d) => !d.startsWith('.git/') && d !== '.git');
    if (dirs.length) attempt(() => Promise.all([tree.refreshDirs(dirs), checkDisk(changed)]));
  };
  watcher.onclose = () => {
    offline.hidden = false;
    setTimeout(connectWatcher, 2000);
  };
}
/** What is new can be imported and completed at once, if it is installed. */
function newDependencies(d: Dependencies) {
  forgetImports();
  dependenciesChanged(d.changed);
  for (const m of d.missing) {
    const names = m.names.length > 3 ? `${m.names.slice(0, 3).join(', ')} y ${m.names.length - 3} más` : m.names.join(', ');
    toast(`${m.file} pide ${names}, que no está instalado.`, 'info', { label: 'Instalar', run: () => runCommand('Instalar dependencias', m.command, m.cwd) });
  }
}
const refreshGitSoon = debounce(300, () => { refreshGit().catch(() => {}); });

// ---------- Start ----------

/** This window is for one file. */
async function openSolo(uri: string) {
  tabs.forgetTabs();
  await tabs.openUri(uri, { startLineNumber: soloLine, startColumn: 1, endLineNumber: soloLine, endColumn: 1 });
  const title = () => { const d = activeDoc(); if (d) document.title = `${d.name} – ${project.name}`; else window.close(); };
  tabs.onActive.push(title);
  title();
}

/** Before closing the project. */
async function leave() {
  await saveAll().catch(() => {});
  const left = allDocs().filter((d) => d.dirty);
  return !left.length || confirm('Cerrar el proyecto', `No se ha podido guardar ${left.map((d) => d.name).join(', ')}. Si cierras, esos cambios se pierden.`, 'Cerrar sin guardar');
}

async function openProject(root: string) {
  Object.assign(project, await api.open(root));
  document.title = projectTitle();
  bp.restoreBreakpoints();
  const searchKey = h('kbd', {});
  const search = h('button', { class: 'search-everywhere', onclick: () => palette('all') }, icon('search'), 'Buscar en todo', searchKey);
  const projectButton = h('button', { class: 'picker project-name', title: project.root, onclick: () => attempt(async () => {
    menuUnder(projectButton, [item('open'), item('close-project'), null, ...(await recentProjects())]);
  }) }, h('span', { class: 'name' }, project.name), icon('down'));
  buildTools([['resume', 'resume'], ['pause', 'pause'], ['stop', 'stop'], ['debug-restart', 'restart'], ['step-over', 'over'], ['step-into', 'into'], ['step-out', 'out'], ['run-to-cursor', 'cursor'], ['evaluate', 'evaluate'], ['breakpoints', 'points'], ['mute', 'mute']]);
  app.replaceChildren(h('div', { class: solo ? 'ide solo' : 'ide' },
    h('div', { class: 'menu-row' }, bar),
    h('header', { class: 'top' }, projectButton, branchButton, h('span', { class: 'spacer' }), search, h('span', { class: 'spacer' }), runBar, commandButton('fullscreen', 'Pantalla completa', 'fullscreen'), commandButton('settings', 'Ajustes', 'settings')),
    h('div', { class: 'body' }, strip, side, sideBar, h('div', { class: 'center' }, tabs.editorArea, bottomBar, bottom), rightBar, right),
    statusBar));
  const showHints = () => {
    searchKey.textContent = keyText('everywhere');
    tabs.setEmpty(h('dl', {}, ...['everywhere', 'recent', 'find-files', 'panel-terminal', 'run', 'debug'].filter(keyText).flatMap((id) => [h('dt', {}, command(id).name.replace('…', '')), h('dd', {}, h('kbd', {}, keyText(id)))])));
  };
  showHints();
  onPrefs.push(showHints);
  setShowTerminals(() => showBottom('terminal'));
  tree.setupTree({ watched: watch, runFile, debugFile: dbg.debugFile, openTerminal, extra: (p) => [null, ...fileExtras(p)] });
  arrange();
  drawStatus();
  listenKeys();
  window.addEventListener('blur', () => { saveAll().catch(() => {}); });
  window.addEventListener('beforeunload', (e) => { if (allDocs().some((d) => d.dirty)) e.preventDefault(); });
  tabs.onActive.push(watch);
  onDocSaved.push(refreshGitSoon);
  connectWatcher();
  await Promise.all([tree.loadTree(), refreshGit(), loadRun(project.root), ...(solo ? [openSolo(solo)] : [tabs.restoreTabs(), restoreTerminals()])]);
  shell()?.ready(window, project.root);
  if (layout.side === 'database') await loadDatabases();
  if (layout.side === 'kubernetes') await loadClusters();
  if (layout.side === 'docker') await loadDocker();
  if (layout.side === 'cloud') loadCloud();
  if (!solo) watchAgents();
  if (layout.right) await rights[layout.right]?.open?.();
  if (layout.bottom) await bottoms[layout.bottom]?.open?.();
}

applyPrefs();
const wanted = decodeURI(location.hash.slice(1));
window.addEventListener('hashchange', () => location.reload());
offerInner({ leave });
try {
  if (wanted) await openProject(wanted);
  else app.replaceChildren(welcome(await api.info()));
} catch (e) {
  toast((e as Error).message, 'error');
  if (!project.root) {
    app.replaceChildren(welcome(await api.info()));
    shell()?.ready(window, '');
  }
}
