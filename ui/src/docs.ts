import * as monaco from 'monaco-editor';
import { api, ApiError, basename, dirname, project } from './api';
import { debounce } from './dom';
import { prefs } from './prefs';

/** A loaded file. It may have no tab: a rename can edit files that are not open. */
export interface Doc {
  uri: string;
  model: monaco.editor.ITextModel;
  /** Relative to the project, or absolute for files outside it (which are read-only). */
  path: string;
  name: string;
  external: boolean;
  version: string;
  dirty: boolean;
  /** The disk copy no longer matches what we loaded. */
  conflict: '' | 'changed' | 'deleted';
  /** For text that is not a file but can be edited, such as SQL consoles. */
  store?: (text: string) => Promise<unknown>;
  /** What to show above the text. */
  banner?: () => (Node | string)[];
}

const docs = new Map<string, Doc>();
const loading = new Map<string, Promise<Doc>>();
export const onDocChange: ((d: Doc) => void)[] = [];
export const onDocSaved: ((d: Doc) => void)[] = [];
export const onDocLoaded: ((d: Doc) => void)[] = [];
/** Runs before a save the user asked for, not before an automatic one. */
export const beforeSave: ((d: Doc) => Promise<unknown> | void)[] = [];

const changed = (d: Doc) => onDocChange.forEach((f) => f(d));

export const absolute = (path: string) => (project.root === '/' ? `/${path}` : `${project.root}/${path}`);
export const uriOf = (path: string) => monaco.Uri.file(absolute(path)).toString();

/** The project-relative path of a URI, or null when it is outside the project. */
export function pathOf(uri: string): string | null {
  const root = monaco.Uri.file(project.root).toString().replace(/\/$/, '') + '/';
  const full = monaco.Uri.parse(uri).toString();
  return full.startsWith(root) ? monaco.Uri.parse(`file:///${full.slice(root.length)}`).path.slice(1) : null;
}

/** Text that is not a file on disk, such as library classes, by URI scheme. */
export const schemes: Record<string, (raw: string) => Promise<{ content: string; name: string; language?: string; store?: Doc['store']; banner?: Doc['banner'] }>> = {};

const raws = new Map<string, string>();
/** Normalises a URI. Servers compare some of theirs as text, so the original is kept. */
export function normal(raw: string): string {
  const uri = monaco.Uri.parse(raw).toString();
  if (!raw.startsWith('file:')) raws.set(uri, raw);
  return uri;
}
export const rawUri = (uri: string) => raws.get(uri) ?? uri;

/** Installed libraries inside the project look like any other file, but an edit there gets lost. */
export const isReadOnly = (d: Doc) => (d.external && !d.store) || /(^|\/)(node_modules|site-packages)\//.test(d.path);

export const allDocs = () => [...docs.values()];
export const getDoc = (uri: string) => docs.get(uri);

export function loadDoc(anyUri: string): Promise<Doc> {
  const uri = normal(anyUri);
  const existing = docs.get(uri);
  if (existing) return Promise.resolve(existing);
  let p = loading.get(uri);
  if (!p) {
    p = read(uri).finally(() => loading.delete(uri));
    loading.set(uri, p);
  }
  return p;
}

/** Runs before the first file is shown in the editor. */
export const beforeModel = { run: async (_path: string): Promise<void> => {} };

async function read(uri: string): Promise<Doc> {
  const parsed = monaco.Uri.parse(uri);
  await beforeModel.run(parsed.path);
  if (parsed.scheme !== 'file') {
    const get = schemes[parsed.scheme];
    if (!get) throw new Error(`No se puede abrir ${uri}`);
    const { content, name, language, store, banner } = await get(rawUri(uri));
    const model = monaco.editor.createModel(content, language, parsed);
    return add({ uri, model, path: name, name: basename(name), external: true, version: '', dirty: false, conflict: '', store, banner });
  }
  const rel = pathOf(uri);
  const abs = monaco.Uri.parse(uri).fsPath.replaceAll('\\', '/');
  const file = rel === null ? await api.read(basename(abs), dirname(abs) || '/') : await api.read(rel);
  const model = monaco.editor.createModel(file.content, undefined, monaco.Uri.parse(uri));
  return add({ uri, model, path: rel ?? abs, name: basename(rel ?? abs), external: rel === null, version: file.version, dirty: false, conflict: '' });
}

function add(doc: Doc): Doc {
  const { uri, model } = doc;
  docs.set(uri, doc);
  model.onDidChangeContent(() => {
    if (applying) return;
    doc.dirty = true;
    changed(doc);
    autosave();
  });
  onDocLoaded.forEach((f) => f(doc));
  return doc;
}

export function closeDoc(d: Doc) {
  docs.delete(d.uri);
  d.model.dispose();
}

const saving = new Map<Doc, Promise<void>>();

/** Saves if needed. Saves of one file never overlap, so versions stay in order. */
export async function save(d: Doc, force = false): Promise<void> {
  while (saving.has(d)) await saving.get(d)!.catch(() => {});
  if ((d.external && !d.store) || (!d.dirty && !force) || (d.conflict && !force)) return;
  const p = (async () => {
    const at = d.model.getAlternativeVersionId();
    try {
      if (d.store) await d.store(d.model.getValue());
      else d.version = await api.write(d.path, d.model.getValue(), force ? null : d.version);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        d.conflict = 'changed';
        changed(d);
        return;
      }
      throw e;
    }
    d.conflict = '';
    d.dirty = !d.model.isDisposed() && d.model.getAlternativeVersionId() !== at;
    changed(d);
    onDocSaved.forEach((f) => f(d));
  })();
  saving.set(d, p);
  try { await p; } finally { saving.delete(d); }
}

export const saveAll = async () => { await Promise.all(allDocs().map((d) => save(d))); };
/** Saves because the user asked, applying the clean-up they chose in the settings. */
export async function saveByUser() {
  for (const d of allDocs()) if (d.dirty && !d.external) for (const f of beforeSave) await f(d);
  await saveAll();
}

let failed = false;
const autosave = debounce(800, () => {
  if (!prefs.autosave) return;
  saveAll().then(() => { failed = false; }, async (e: Error) => {
    if (!failed) (await import('./dom')).toast(`No se pudo guardar: ${e.message}`, 'error');
    failed = true; // one notice per outage; the dirty mark stays on the tab
    setTimeout(autosave, 5000);
  });
});

let applying = false;

/** Replaces the text with the disk copy, keeping cursor and undo history. */
export async function reload(d: Doc) {
  const f = await api.read(d.path);
  if (d.model.isDisposed()) return;
  d.version = f.version;
  d.dirty = false;
  d.conflict = '';
  if (d.model.getValue() !== f.content) {
    applying = true;
    d.model.pushEditOperations([], [{ range: d.model.getFullModelRange(), text: f.content }], () => null);
    applying = false;
  }
  changed(d);
}

/** Looks for changes made by other programs in these folders. */
export async function checkDisk(dirs: Set<string>) {
  await Promise.all(allDocs().filter((d) => !d.external && dirs.has(dirname(d.path))).map(async (d) => {
    if (saving.has(d)) return;
    try {
      const f = await api.read(d.path);
      if (saving.has(d) || f.version === d.version || !docs.has(d.uri)) return;
      if (f.content === d.model.getValue()) {
        d.version = f.version;
        d.dirty = false;
        d.conflict = '';
        changed(d);
      } else if (d.dirty) {
        d.conflict = 'changed';
        changed(d);
      } else await reload(d);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        d.conflict = 'deleted';
        changed(d);
      }
    }
  }));
}
