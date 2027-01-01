import * as monaco from 'monaco-editor';
import { api, basename, LspServer, project } from './api';
import { beforeModel, absolute, allDocs, Doc, getDoc, loadDoc, normal, onDocSaved, pathOf, rawUri, save, schemes } from './docs';
import { toast } from './dom';
import { disableBuiltinTypeScript } from './languages';
import { prefs } from './prefs';

/* eslint-disable @typescript-eslint/no-explicit-any -- LSP payloads are validated by use */
type Json = any;
export type Range = { start: { line: number; character: number }; end: { line: number; character: number } };

const L = monaco.languages;
export const toRange = (r: Range): monaco.IRange => ({
  startLineNumber: r.start.line + 1, startColumn: r.start.character + 1,
  endLineNumber: r.end.line + 1, endColumn: r.end.character + 1,
});
const fromRange = (r: monaco.IRange): Range => ({
  start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
  end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
});
const fromPosition = (p: monaco.Position) => ({ line: p.lineNumber - 1, character: p.column - 1 });
export const list = <T>(v: T | T[] | null | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const markdown = (v: Json): monaco.IMarkdownString[] => list(v).map((m) => ({
  value: typeof m === 'string' ? m : m.language ? `\`\`\`${m.language}\n${m.value}\n\`\`\`` : m.value ?? '',
}));

/** Diagnostics of every file, including those not open, by URI. */
/** As the servers gave them: some need theirs back to offer a fix. */
const given = new Map<string, Json[]>();
export const diagnostics = new Map<string, monaco.editor.IMarkerData[]>();
export const onDiagnostics: (() => void)[] = [];
export const onStatus: (() => void)[] = [];

const clients = new Map<string, Client>();
const lookups = new Map<string, Promise<LspServer>>();
/** What the status bar says about a language. */
export const states = new Map<string, { text: string; hint?: string; tool?: string }>();
/** Set by modules that know how; keeps this one free of UI. */
export const hooks = {
  install: (_tool: string): unknown => undefined,
  moveFile: async (_from: string, _to: string): Promise<void> => {},
  usages: (_uri: string, _position: monaco.IPosition): unknown => undefined,
};

function setState(languages: string[], text: string, hint?: string, tool?: string) {
  for (const l of languages) states.set(l, { text, hint, tool });
  onStatus.forEach((f) => f());
}

/** Starts the server of a file's language, or attaches the file to the running one. */
export async function attach(doc: Doc) {
  const language = doc.model.getLanguageId();
  let lookup = lookups.get(language);
  if (!lookup) lookups.set(language, (lookup = api.lsp(language)));
  let info: LspServer;
  try {
    info = await lookup;
  } catch {
    lookups.delete(language);
    return;
  }
  if (!info.command) {
    if (info.install && !states.has(language)) {
      const { tool } = info;
      setState(info.languages, tool ? 'Instalar soporte del lenguaje' : 'Sin servidor de lenguaje', info.install, tool ?? undefined);
      if (tool) toast('Para tener autocompletado y navegar por el código de este lenguaje falta una herramienta.', 'info', { label: 'Instalar', run: () => hooks.install(tool) });
    }
    return;
  }
  let client = clients.get(language);
  if (!client) {
    client = new Client(language, info);
    for (const l of info.languages) clients.set(l, client);
  }
  await client.ready;
  if (!doc.model.isDisposed()) client.open(doc);
}

/** The running server of a language, once it is ready to answer. */
// Monaco's own TypeScript support is only turned off before the first such file opens.
let decided: Promise<void> | null = null;
beforeModel.run = (path) => {
  if (!/\.([cm]?[jt]s|[jt]sx)$/.test(path)) return Promise.resolve();
  if (!lookups.has('typescript')) lookups.set('typescript', api.lsp('typescript'));
  decided ??= lookups.get('typescript')!.then((s) => { if (s.command) disableBuiltinTypeScript(); }, () => {});
  return decided;
};

export async function clientFor(language: string): Promise<Client | null> {
  const c = clients.get(language);
  if (!c) return null;
  await c.ready;
  await c.indexed;
  return c;
}

/** Files that others made, changed or deleted: whether each still exists. */
export function filesChanged(files: Record<string, boolean>) {
  const changes = Object.entries(files).map(([path, there]) => ({ uri: monaco.Uri.file(path).toString(), type: there ? 2 : 3 }));
  if (changes.length) for (const c of new Set(clients.values())) c?.changedOutside(changes);
}
/** Something was added to what the project depends on, so that servers look again. */
export function dependenciesChanged(paths: string[]) {
  const uris = paths.map((p) => monaco.Uri.file(p).toString());
  for (const c of new Set(clients.values())) c?.dependencies(uris);
}

/** Forgets which servers are installed and starts them again. */
export function restart() {
  for (const c of new Set(clients.values())) c.close();
  clients.clear();
  lookups.clear();
  states.clear();
  given.clear();
  diagnostics.clear();
  onDiagnostics.forEach((f) => f());
  onStatus.forEach((f) => f());
  for (const d of allDocs()) void attach(d);
}

onDocSaved.push((d) => clients.get(d.model.getLanguageId())?.saved(d));

const EXEC = 'ai-ide.lsp.execute';
monaco.editor.registerCommand(EXEC, (_, client: Client, command: Json) =>
  client.request('workspace/executeCommand', { command: command.command, arguments: command.arguments }));

const APPLY = 'ai-ide.lsp.apply';
monaco.editor.registerCommand(APPLY, (_, edit: Json) => applyEdit(edit));
const USAGES = 'ai-ide.usages';
monaco.editor.registerCommand(USAGES, (_, uri: string, at: monaco.IPosition) => hooks.usages(uri, at));

/** Applies an edit to files whether or not they are open, then saves them. */
export const applyLspEdit = (edit: Json) => applyEdit(edit);
async function applyEdit(edit: Json) {
  const we = await toEdit({ ...edit, documentChanges: edit.documentChanges?.filter((c: Json) => !c.kind) });
  const byUri = Map.groupBy(we.edits as monaco.languages.IWorkspaceTextEdit[], (e) => e.resource.toString());
  for (const [uri, edits] of byUri) {
    const doc = await loadDoc(uri);
    doc.model.pushStackElement();
    doc.model.pushEditOperations([], edits.map((e) => e.textEdit), () => null);
    doc.model.pushStackElement();
    await save(doc);
  }
  for (const c of edit.documentChanges ?? []) {
    const path = (uri: string) => {
      const p = pathOf(uri);
      if (p === null) throw new Error('El cambio afecta a un archivo fuera del proyecto');
      return p;
    };
    if (c.kind === 'create') await api.createFile(path(c.uri));
    else if (c.kind === 'rename') await hooks.moveFile(path(c.oldUri), path(c.newUri));
    else if (c.kind === 'delete') await api.remove(path(c.uri));
  }
}

/** Changes that also create or move files are applied here; the editor only knows text. */
async function toEditOrApply(edit: Json): Promise<monaco.languages.WorkspaceEdit> {
  if (!edit.documentChanges?.some((c: Json) => c.kind)) return toEdit(edit);
  await applyEdit(edit);
  return { edits: [] };
}

async function toEdit(edit: Json): Promise<monaco.languages.WorkspaceEdit> {
  const files: [string, Json[]][] = edit.documentChanges
    ? edit.documentChanges.map((c: Json) => [c.textDocument.uri, c.edits])
    : Object.entries(edit.changes ?? {});
  // Monaco only edits files that are loaded.
  await Promise.all(files.map(([uri]) => loadDoc(uri)));
  return {
    edits: files.flatMap(([uri, edits]) => edits.map((e) => ({
      resource: monaco.Uri.parse(uri), versionId: undefined, textEdit: { range: toRange(e.range), text: e.newText },
    }))),
  };
}

/** What servers say when something can be imported. */
const inSpanish = (title: string) => title
  .replace(/^Add import from (.+)$/, 'Importar de $1').replace(/^Update import from (.+)$/, 'Añadir a lo que se importa de $1').replace(/^Add all missing imports$/, 'Importar todo lo que falta')
  .replace(/^Import '(.+?)' \((.+)\)$/, 'Importar $1 de $2').replace(/^Add import: (.+)$/, 'Importar $1').replace(/^Import `(.+)`$/, 'Importar $1')
  .replace(/^Include ([<"][^>"]+[>"])(?: for symbol .+)?$/, 'Incluir $1');
export const isImport = (a: { title: string }) => /^(Importar|Incluir|Añadir a lo que se importa) /.test(a.title);

export class Client {
  readonly ready: Promise<void>;
  /** Java needs to import the project before it can answer. */
  readonly indexed: Promise<void>;
  private setIndexed = () => {};
  private socket: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private opened = new Map<string, monaco.IDisposable[]>();
  private disposables: monaco.IDisposable[] = [];
  private caps: Json = {};
  private closed = false;
  private name: string;
  private progress = new Map<string | number, string>();

  constructor(language: string, private info: LspServer) {
    this.name = info.languages.includes('java') ? 'jdtls' : info.command![0].split(/[\\/]/).pop()!.replace(/\.(exe|cmd)$/, '');
    setState(info.languages, `${this.name}: iniciando…`);
    this.indexed = info.languages.includes('java') ? new Promise((r) => { this.setIndexed = r; }) : Promise.resolve();
    this.socket = api.socket('/ws/lsp', { root: project.root, language });
    this.socket.onmessage = (e) => this.receive(JSON.parse(e.data));
    this.socket.onclose = () => this.lost();
    this.ready = new Promise<void>((resolve, reject) => {
      this.socket.onopen = () => resolve();
      this.socket.onerror = () => reject(new Error(`No se pudo iniciar ${this.name}`));
    }).then(() => this.initialize());
    this.ready.catch(() => {});
  }

  request<T = Json>(method: string, params: Json, token?: monaco.CancellationToken): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`${this.name} no está en marcha`));
    const id = this.nextId++;
    this.send({ id, method, params });
    token?.onCancellationRequested(() => { if (this.pending.has(id)) this.notify('$/cancelRequest', { id }); });
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  private notify(method: string, params: Json) { this.send({ method, params }); }
  private send(m: Json) { if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ jsonrpc: '2.0', ...m })); }

  private receive(m: Json) {
    if (m.method) {
      if (m.id === undefined) return this.notified(m.method, m.params);
      this.asked(m.method, m.params).then(
        (result) => this.send({ id: m.id, result }),
        (e: Error) => this.send({ id: m.id, error: { code: -32601, message: e.message } }));
      return;
    }
    const p = this.pending.get(m.id);
    this.pending.delete(m.id);
    if (m.error) p?.reject(new Error(m.error.message));
    else p?.resolve(m.result);
  }

  private async asked(method: string, params: Json): Promise<Json> {
    switch (method) {
      case 'workspace/configuration': return params.items.map((i: Json) => {
        const folder = this.info.folders.filter((f) => i.scopeUri && monaco.Uri.parse(i.scopeUri).fsPath.startsWith(monaco.Uri.file(absolute(f.path)).fsPath)).at(-1);
        const settings: Json = folder?.settings ?? this.info.settings;
        return settings[i.section] ?? i.section?.split('.').reduce((v: Json, k: string) => v?.[k], settings) ?? null;
      });
      case 'workspace/applyEdit': await applyEdit(params.edit); return { applied: true };
      case 'workspace/workspaceFolders': return this.folders();
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
      case 'window/showMessageRequest':
      case 'workspace/diagnostic/refresh':
      case 'workspace/inlayHint/refresh':
      case 'workspace/semanticTokens/refresh':
      case 'workspace/codeLens/refresh': return null;
      default: throw new Error(`Unsupported: ${method}`);
    }
  }

  private notified(method: string, p: Json) {
    if (method === 'textDocument/publishDiagnostics') {
      const uri = normal(p.uri);
      const markers = p.diagnostics.map((d: Json): monaco.editor.IMarkerData => ({
        ...toRange(d.range),
        message: d.message,
        severity: [8, 8, 4, 2, 1][d.severity ?? 1],
        source: d.source,
        code: d.code === undefined ? undefined : String(d.code),
        tags: d.tags,
      }));
      given.set(uri, p.diagnostics);
      if (markers.length) diagnostics.set(uri, markers);
      else diagnostics.delete(uri);
      const model = monaco.editor.getModel(monaco.Uri.parse(uri));
      if (model) monaco.editor.setModelMarkers(model, 'lsp', markers);
      onDiagnostics.forEach((f) => f());
    } else if (method === 'language/status') {
      if (p.type === 'ServiceReady') { this.setIndexed(); this.showState(); }
      else if (p.type === 'Starting') setState(this.info.languages, `${this.name}: ${p.message}`);
    } else if (method === '$/progress') {
      const v = p.value;
      if (v.kind === 'end') this.progress.delete(p.token);
      else {
        const title = v.title ?? this.progress.get(p.token)?.split(' ·')[0] ?? '';
        this.progress.set(p.token, title + (v.percentage ? ` · ${v.percentage}%` : ''));
      }
      this.showState();
    }
  }

  private showState() {
    const busy = [...this.progress.values()].at(-1);
    setState(this.info.languages, busy ? `${this.name}: ${busy}` : this.name);
  }

  private folders() {
    return [
      { uri: monaco.Uri.file(project.root).toString(), name: project.name },
      ...this.info.folders.map((f) => ({ uri: monaco.Uri.file(absolute(f.path)).toString(), name: basename(f.path) })),
    ];
  }

  private async initialize() {
    const markup = ['markdown', 'plaintext'];
    const result = await this.request('initialize', {
      processId: null,
      clientInfo: { name: 'ai-ide' },
      rootUri: this.folders()[0].uri,
      workspaceFolders: this.folders(),
      initializationOptions: Object.keys(this.info.init).length ? this.info.init : undefined,
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        window: { workDoneProgress: true },
        workspace: { applyEdit: true, configuration: true, workspaceFolders: true, workspaceEdit: { documentChanges: true, resourceOperations: ['create', 'rename', 'delete'] }, symbol: {}, executeCommand: {} },
        textDocument: {
          synchronization: { didSave: true },
          publishDiagnostics: { tagSupport: { valueSet: [1, 2] } },
          completion: {
            contextSupport: true,
            completionItem: {
              snippetSupport: true, documentationFormat: markup, insertReplaceSupport: true, deprecatedSupport: true,
              resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
            },
          },
          hover: { contentFormat: markup },
          signatureHelp: { signatureInformation: { documentationFormat: markup, parameterInformation: { labelOffsetSupport: true } } },
          definition: { linkSupport: true },
          implementation: { linkSupport: true },
          typeDefinition: { linkSupport: true },
          references: {},
          callHierarchy: {},
          typeHierarchy: {},
          documentHighlight: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          rename: { prepareSupport: true },
          formatting: {},
          rangeFormatting: {},
          inlayHint: {},
          codeAction: {
            codeActionLiteralSupport: { codeActionKind: { valueSet: ['', 'quickfix', 'refactor', 'source', 'source.organizeImports'] } },
            resolveSupport: { properties: ['edit'] },
            dataSupport: true,
          },
        },
      },
    });
    this.caps = result.capabilities;
    this.notify('initialized', {});
    if (this.info.languages.includes('java')) {
      schemes.jdt = async (raw) => ({
        content: (await this.request<string>('java/classFileContents', { uri: raw })) || '// No hay código para esta clase',
        name: decodeURIComponent(raw.split('?')[0].replace('jdt://contents/', '')), language: 'java',
      });
    }
    this.registerProviders();
    this.showState();
  }

  open(doc: Doc) {
    if (this.opened.has(doc.uri) || this.closed) return;
    const { model, uri } = doc;
    this.notify('textDocument/didOpen', {
      textDocument: { uri: rawUri(uri), languageId: this.languageId(doc), version: model.getVersionId(), text: model.getValue() },
    });
    const sync = this.caps.textDocumentSync;
    const incremental = (typeof sync === 'number' ? sync : sync?.change) === 2;
    this.opened.set(uri, [
      model.onDidChangeContent((e) => this.notify('textDocument/didChange', {
        textDocument: { uri: rawUri(uri), version: e.versionId },
        contentChanges: incremental
          ? e.changes.map((c) => ({ range: fromRange(c.range), text: c.text }))
          : [{ text: model.getValue() }],
      })),
      model.onWillDispose(() => {
        this.notify('textDocument/didClose', { textDocument: { uri: rawUri(uri) } });
        this.opened.get(uri)?.forEach((d) => d.dispose());
        this.opened.delete(uri);
      }),
    ]);
    const known = diagnostics.get(uri);
    if (known) monaco.editor.setModelMarkers(model, 'lsp', known);
  }

  private languageId(doc: Doc) {
    const id = doc.model.getLanguageId();
    if (doc.path.endsWith('.tsx')) return 'typescriptreact';
    if (doc.path.endsWith('.jsx')) return 'javascriptreact';
    return id === 'shell' ? 'shellscript' : id;
  }

  changedOutside(changes: { uri: string; type: number }[]) {
    if (!this.closed) this.ready.then(() => this.notify('workspace/didChangeWatchedFiles', { changes }), () => {});
  }

  dependencies(uris: string[]) {
    this.changedOutside(uris.map((uri) => ({ uri, type: 2 })));
    // It may be another environment, or have packages in other folders.
    if (this.info.languages.includes('python')) void api.lsp('python').then((now) => {
      // Pyright remembers which packages there were until it is told its settings again.
      this.info = { ...this.info, settings: now.settings, folders: now.folders };
      return this.ready.then(() => this.notify('workspace/didChangeConfiguration', { settings: now.settings }));
    }).catch(() => {});
    const some = (re: RegExp) => uris.filter((u) => re.test(u));
    this.ready.then(() => {
      for (const uri of some(/\/(pom\.xml|[^/]+\.gradle(\.kts)?)$/)) if (this.info.languages.includes('java')) this.notify('java/projectConfigurationUpdate', { uri });
      if (this.info.languages.includes('rust') && some(/\/Cargo\.(toml|lock)$/).length) void this.quiet('rust-analyzer/reloadWorkspace', null);
    }, () => {});
  }

  saved(doc: Doc) {
    if (this.opened.has(doc.uri)) this.notify('textDocument/didSave', { textDocument: { uri: doc.uri }, text: doc.model.getValue() });
  }

  close() {
    this.closed = true;
    this.disposables.forEach((d) => d.dispose());
    this.opened.forEach((ds) => ds.forEach((d) => d.dispose()));
    for (const p of this.pending.values()) p.reject(new Error(`${this.name} se ha detenido`));
    this.pending.clear();
    this.setIndexed();
    this.socket.close();
  }

  private lost() {
    if (this.closed) return;
    this.close();
    for (const l of this.info.languages) clients.delete(l);
    setState(this.info.languages, `${this.name}: detenido`, 'Haz clic para reiniciarlo');
  }

  /** Requests that fail while the user types are normal; they just give no result. */
  private async quiet<T>(method: string, params: Json, token?: monaco.CancellationToken): Promise<T | null> {
    try { return await this.request<T>(method, params, token); } catch { return null; }
  }

  private async locations(method: string, model: monaco.editor.ITextModel, position: monaco.Position, token: monaco.CancellationToken, extra = {}) {
    let found = list<Json>(await this.quiet<Json>(method, { ...this.at(model, position), ...extra }, token));
    // Python libraries answer with the code and with a file of types only: the code is what one wants to read.
    const code = found.filter((l) => !(l.targetUri ?? l.uri).endsWith('.pyi'));
    if (code.length && method !== 'textDocument/references') found = code;
    const result = found.map((l) => ({ uri: monaco.Uri.parse(normal(l.targetUri ?? l.uri)), range: toRange(l.targetSelectionRange ?? l.range) }));
    // The preview needs the text of every target.
    const uris = [...new Set(result.map((r) => r.uri.toString()))].slice(0, 60);
    const loaded = new Set<string>();
    await Promise.all(uris.map((u) => loadDoc(u).then((d) => loaded.add(d.uri), () => {})));
    return result.filter((r) => loaded.has(r.uri.toString()));
  }

  private at(model: monaco.editor.ITextModel, position: monaco.Position) {
    return { textDocument: { uri: rawUri(model.uri.toString()) }, position: fromPosition(position) };
  }

  private registerProviders() {
    const c = this.caps;
    const sel = this.info.languages;
    const add = (when: unknown, make: () => monaco.IDisposable) => { if (when) this.disposables.push(make()); };

    add(c.completionProvider, () => L.registerCompletionItemProvider(sel, {
      triggerCharacters: c.completionProvider.triggerCharacters,
      provideCompletionItems: async (model, position, context, token) => {
        const r = await this.quiet<Json>('textDocument/completion', {
          ...this.at(model, position),
          context: { triggerKind: context.triggerKind + 1, triggerCharacter: context.triggerCharacter },
        }, token);
        const word = model.getWordUntilPosition(position);
        const fallback = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column);
        return {
          incomplete: r?.isIncomplete ?? false,
          suggestions: (r?.items ?? r ?? []).map((i: Json): monaco.languages.CompletionItem => ({
            label: i.labelDetails ? { label: i.label, detail: i.labelDetails.detail, description: i.labelDetails.description } : i.label,
            kind: KINDS[i.kind ?? 1],
            detail: i.detail,
            documentation: i.documentation && markdown(i.documentation)[0],
            sortText: i.sortText,
            filterText: i.filterText,
            preselect: i.preselect,
            tags: i.deprecated ? [1] : i.tags,
            insertText: i.textEdit?.newText ?? i.insertText ?? i.label,
            insertTextRules: i.insertTextFormat === 2 ? L.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
            range: i.textEdit?.insert
              ? { insert: toRange(i.textEdit.insert), replace: toRange(i.textEdit.replace) }
              : i.textEdit ? toRange(i.textEdit.range) : fallback,
            additionalTextEdits: i.additionalTextEdits?.map((e: Json) => ({ range: toRange(e.range), text: e.newText })),
            command: i.command && this.command(i.command),
            ...{ lsp: i },
          })),
        };
      },
      resolveCompletionItem: async (item, token) => {
        if (!c.completionProvider.resolveProvider) return item;
        const r = await this.quiet<Json>('completionItem/resolve', (item as Json).lsp, token);
        if (r) {
          item.detail = r.detail ?? item.detail;
          if (r.documentation) item.documentation = markdown(r.documentation)[0];
          item.additionalTextEdits = r.additionalTextEdits?.map((e: Json) => ({ range: toRange(e.range), text: e.newText }));
        }
        return item;
      },
    }));

    add(c.hoverProvider, () => L.registerHoverProvider(sel, {
      provideHover: async (model, position, token) => {
        const r = await this.quiet<Json>('textDocument/hover', this.at(model, position), token);
        return r && { contents: markdown(r.contents), range: r.range && toRange(r.range) };
      },
    }));

    add(c.signatureHelpProvider, () => L.registerSignatureHelpProvider(sel, {
      signatureHelpTriggerCharacters: c.signatureHelpProvider.triggerCharacters,
      signatureHelpRetriggerCharacters: c.signatureHelpProvider.retriggerCharacters,
      provideSignatureHelp: async (model, position, token) => {
        const r = await this.quiet<Json>('textDocument/signatureHelp', this.at(model, position), token);
        if (!r?.signatures.length) return null;
        return {
          dispose() {},
          value: {
            activeSignature: r.activeSignature ?? 0,
            activeParameter: r.activeParameter ?? 0,
            signatures: r.signatures.map((s: Json) => ({
              label: s.label,
              documentation: s.documentation && markdown(s.documentation)[0],
              parameters: (s.parameters ?? []).map((p: Json) => ({ label: p.label, documentation: p.documentation && markdown(p.documentation)[0] })),
              activeParameter: s.activeParameter,
            })),
          },
        };
      },
    }));

    add(c.definitionProvider, () => L.registerDefinitionProvider(sel, { provideDefinition: (m, p, t) => this.locations('textDocument/definition', m, p, t) }));
    add(c.implementationProvider, () => L.registerImplementationProvider(sel, { provideImplementation: (m, p, t) => this.locations('textDocument/implementation', m, p, t) }));
    add(c.typeDefinitionProvider, () => L.registerTypeDefinitionProvider(sel, { provideTypeDefinition: (m, p, t) => this.locations('textDocument/typeDefinition', m, p, t) }));
    add(c.referencesProvider, () => L.registerReferenceProvider(sel, {
      // Without the definition, a single use opens directly.
      provideReferences: (m, p, _, t) => this.locations('textDocument/references', m, p, t, { context: { includeDeclaration: false } }),
    }));

    add(c.referencesProvider && c.documentSymbolProvider, () => this.registerUsages(sel));

    add(c.documentHighlightProvider, () => L.registerDocumentHighlightProvider(sel, {
      provideDocumentHighlights: async (m, p, t) =>
        list<Json>(await this.quiet('textDocument/documentHighlight', this.at(m, p), t)).map((x) => ({ range: toRange(x.range), kind: (x.kind ?? 1) - 1 })),
    }));

    add(c.documentSymbolProvider, () => L.registerDocumentSymbolProvider(sel, {
      provideDocumentSymbols: async (m, t) => {
        const convert = (s: Json): monaco.languages.DocumentSymbol => ({
          name: s.name, detail: s.detail ?? '', kind: s.kind - 1, tags: s.tags ?? [],
          range: toRange(s.range ?? s.location.range), selectionRange: toRange(s.selectionRange ?? s.location.range),
          children: s.children?.map(convert),
        });
        return list<Json>(await this.quiet('textDocument/documentSymbol', { textDocument: { uri: rawUri(m.uri.toString()) } }, t)).map(convert);
      },
    }));

    add(c.renameProvider, () => L.registerRenameProvider(sel, {
      provideRenameEdits: async (m, p, newName, t) => {
        try {
          return await toEditOrApply(await this.request('textDocument/rename', { ...this.at(m, p), newName }, t) ?? {});
        } catch (e) {
          return { edits: [], rejectReason: (e as Error).message };
        }
      },
      resolveRenameLocation: async (m, p, t) => {
        const w = m.getWordAtPosition(p);
        const range = w ? new monaco.Range(p.lineNumber, w.startColumn, p.lineNumber, w.endColumn) : monaco.Range.fromPositions(p);
        const fallback = { range, text: w?.word ?? '' };
        if (!c.renameProvider.prepareProvider) return fallback;
        try {
          const r = await this.request('textDocument/prepareRename', this.at(m, p), t);
          if (!r) return { ...fallback, rejectReason: 'No se puede renombrar este elemento' };
          const at = r.range ?? (r.start ? r : null);
          return at ? { range: toRange(at), text: r.placeholder ?? m.getValueInRange(toRange(at)) } : fallback;
        } catch (e) {
          return { ...fallback, rejectReason: (e as Error).message };
        }
      },
    }));

    const options = (o: monaco.languages.FormattingOptions) => ({ tabSize: o.tabSize, insertSpaces: o.insertSpaces });
    const edits = (r: Json) => list<Json>(r).map((e) => ({ range: toRange(e.range), text: e.newText }));
    add(c.documentFormattingProvider, () => L.registerDocumentFormattingEditProvider(sel, {
      provideDocumentFormattingEdits: async (m, o, t) =>
        edits(await this.quiet('textDocument/formatting', { textDocument: { uri: rawUri(m.uri.toString()) }, options: options(o) }, t)),
    }));
    add(c.documentRangeFormattingProvider, () => L.registerDocumentRangeFormattingEditProvider(sel, {
      provideDocumentRangeFormattingEdits: async (m, r, o, t) =>
        edits(await this.quiet('textDocument/rangeFormatting', { textDocument: { uri: rawUri(m.uri.toString()) }, range: fromRange(r), options: options(o) }, t)),
    }));

    add(c.inlayHintProvider, () => L.registerInlayHintsProvider(sel, {
      provideInlayHints: async (m, r, t) => ({
        dispose() {},
        hints: list<Json>(await this.quiet('textDocument/inlayHint', { textDocument: { uri: rawUri(m.uri.toString()) }, range: fromRange(r) }, t)).map((x) => ({
          label: typeof x.label === 'string' ? x.label : x.label.map((p: Json) => p.value).join(''),
          position: { lineNumber: x.position.line + 1, column: x.position.character + 1 },
          kind: x.kind, paddingLeft: x.paddingLeft, paddingRight: x.paddingRight,
        })),
      }),
    }));

    add(c.codeActionProvider, () => L.registerCodeActionProvider(sel, {
      provideCodeActions: async (m, r, context, t) => ({ dispose() {}, actions: await this.actions(m, r, context.markers, context.only, t) }),
      resolveCodeAction: async (action, t) => {
        let a = (action as Json).lsp;
        if (!a.edit && c.codeActionProvider.resolveProvider && typeof a.command !== 'string') a = await this.request('codeAction/resolve', a, t);
        if (a.edit) action.edit = await toEditOrApply(a.edit);
        return action;
      },
    }));
  }

  /** The fixes and refactorings for a place, with what is wrong there. */
  async actions(m: monaco.editor.ITextModel, r: monaco.IRange, markers: monaco.editor.IMarkerData[], only?: string, t?: monaco.CancellationToken): Promise<monaco.languages.CodeAction[]> {
    if (!this.caps.codeActionProvider) return [];
    const uri = m.uri.toString();
    const own = given.get(uri) ?? [];
    const found = list<Json>(await this.quiet('textDocument/codeAction', {
      textDocument: { uri: rawUri(uri) },
      range: fromRange(r),
      context: {
        diagnostics: markers.map((k) => own.find((d) => d.message === k.message && monaco.Range.equalsRange(toRange(d.range), k))).filter(Boolean),
        only: only ? [only] : undefined,
      },
    }, t));
    return found.filter((a) => !a.disabled).map((a) => ({
      title: inSpanish(a.title), kind: a.kind, isPreferred: a.isPreferred,
      command: typeof a.command === 'string' ? this.command(a) : a.command && this.command(a.command),
      ...{ lsp: a },
    }));
  }

  /** Does what an action says. */
  async act(action: monaco.languages.CodeAction) {
    let a = (action as Json).lsp;
    const run = async (c: Json) => {
      if (c.command === 'java.apply.workspaceEdit') await applyEdit(c.arguments[0]);
      else await this.request('workspace/executeCommand', { command: c.command, arguments: c.arguments });
    };
    if (typeof a.command === 'string') return run(a);
    if (!a.edit && this.caps.codeActionProvider.resolveProvider) a = await this.request('codeAction/resolve', a);
    if (a.edit) await applyEdit(a.edit);
    if (a.command) await run(a.command);
  }

  /** Whether the server offers something, such as `callHierarchyProvider`. */
  can(capability: string) { return !!this.caps[capability]; }

  /** Runs a command on the server. */
  run<T>(command: string, ...args: unknown[]) { return this.request<T>('workspace/executeCommand', { command, arguments: args }); }

  usages(uri: string, position: monaco.IPosition, includeDeclaration = false, token?: monaco.CancellationToken) {
    // In Python, whoever creates an object calls its `__init__` by the name of the class.
    const m = getDoc(uri)?.model;
    if (m?.getLanguageId() === 'python' && m.getWordAtPosition(position)?.word === '__init__') {
      const margin = m.getLineFirstNonWhitespaceColumn(position.lineNumber);
      for (let n = position.lineNumber - 1; n > 0; n--) {
        const c = /^(\s*class\s+)\w/.exec(m.getLineContent(n));
        if (c && m.getLineFirstNonWhitespaceColumn(n) < margin) { position = { lineNumber: n, column: c[1].length + 1 }; break; }
      }
    }
    return this.request<{ uri: string; range: Range }[] | null>('textDocument/references', {
      textDocument: { uri: rawUri(uri) }, position: { line: position.lineNumber - 1, character: position.column - 1 }, context: { includeDeclaration },
    }, token);
  }

  /** "3 usos" above each function and class, which leads to them. */
  private registerUsages(sel: string[]) {
    // Class, method, constructor, interface, function, struct.
    const kinds = [5, 6, 9, 11, 12, 23];
    return L.registerCodeLensProvider(sel, {
      provideCodeLenses: async (m, t) => {
        const doc = getDoc(m.uri.toString());
        if (!prefs.usages || !doc || doc.external) return { lenses: [], dispose() {} };
        const lenses: monaco.languages.CodeLens[] = [];
        const visit = (s: Json, inFunction: boolean) => {
          const at = s.selectionRange ?? s.location?.range;
          const isFunction = [6, 9, 12].includes(s.kind);
          // Helpers inside functions would only add noise.
          if (at && kinds.includes(s.kind) && !inFunction) lenses.push({ range: toRange(at) });
          s.children?.forEach((c: Json) => visit(c, inFunction || isFunction));
        };
        list<Json>(await this.quiet('textDocument/documentSymbol', { textDocument: { uri: rawUri(m.uri.toString()) } }, t)).forEach((s) => visit(s, false));
        return { lenses, dispose() {} };
      },
      resolveCodeLens: async (m, lens, t) => {
        const at = { lineNumber: lens.range.startLineNumber, column: lens.range.startColumn };
        const n = (await this.usages(m.uri.toString(), at, false, t).catch(() => null))?.length ?? 0;
        lens.command = { id: n ? USAGES : '', title: n === 1 ? '1 uso' : n ? `${n} usos` : 'sin usos', arguments: [m.uri.toString(), at] };
        return lens;
      },
    });
  }

  /** Only commands the server says it can run; the rest expect a specific editor. */
  private command(c: Json): monaco.languages.Command | undefined {
    if (c.command === 'java.apply.workspaceEdit') return { id: APPLY, title: c.title, arguments: [c.arguments[0]] };
    if (!this.caps.executeCommandProvider?.commands.includes(c.command)) return undefined;
    return { id: EXEC, title: c.title, arguments: [this, c] };
  }
}

const K = L.CompletionItemKind;
const KINDS = [K.Text, K.Text, K.Method, K.Function, K.Constructor, K.Field, K.Variable, K.Class, K.Interface, K.Module, K.Property, K.Unit,
  K.Value, K.Enum, K.Keyword, K.Snippet, K.Color, K.File, K.Reference, K.Folder, K.EnumMember, K.Constant, K.Struct, K.Event, K.Operator, K.TypeParameter];
