import { $s } from './i18n';

export interface Entry { name: string; path: string; dir: boolean }
export interface FileContent { content: string; version: string }
export interface RunConfig {
  name: string; type: string; values: Record<string, string>; cwd: string; env: Record<string, string>; before: string; kind: 'custom' | 'project' | 'file';
  /** Worked out by the server from the rest. */
  command: string; vars?: Record<string, string>; url?: string; open?: boolean; missing?: string; problem?: string;
}
/** What an AI says about how the project is started. */
export interface Proposal { configs: RunConfig[]; steps: { title: string; command: string; cwd: string }[]; pythons: Record<string, string>; notes: string[] }
export interface ProjectSettings { python: string; pythons?: Record<string, string>; plain_terminal?: boolean }
/** `value` is what the settings keep. */
/** What to write to import a name, and where. */
export interface Offer { label: string; source: 'project' | 'standard' | 'library'; line: number; column: number; text: string }
/** Something that changed in what the project depends on, and what is asked for but not installed. */
export interface Dependencies { changed: string[]; missing: { file: string; names: string[]; cwd: string; command: string }[] }
/** `from module import name`; without a name, `import module as alias`. */
export interface PythonImport { module: string; name: string; alias: string; source: 'project' | 'standard' | 'library' }
export interface PythonEnv { kind: 'venv' | 'conda' | 'system'; dir: string; exe: string; version: string; value: string }
export interface RunField { id: string; label: string; kind: 'text' | 'raw' | 'number' | 'file' | 'dir' | 'check' | 'select' | 'list'; value?: string; hint?: string; ext?: string; suggest?: string; options?: string[]; required: boolean }
export interface RunType { id: string; name: string; group: string; icon: string; fields: RunField[]; url: string | null; open: boolean; debug: 'browser' | 'both' | 'java' | 'main' | 'each' | 'none' | null }
export interface Change { path: string; from: string | null; status: 'A' | 'M' | 'D' | 'R' | '?' | 'U' }
export interface GitStatus { repo: boolean; branch: string; head: string; upstream: string | null; ahead: number; behind: number; changes: Change[] }
export interface TermInfo { id: number; title: string; command: string | null; cwd: string; exit: number | null }
export interface Hit { path: string; line: number; col: number; end: number; text: string; from: number; to: number }
export interface Settings { lan: boolean; port: number }
export interface Info {
  version: string; os: string; arch: string; home: string; recent: string[];
  settings: Settings; listening_lan: boolean; url: string;
  languages: Language[]; custom_languages: Language[];
}
export interface LspServer {
  command: string[] | null; install: string | null; tool: string | null; languages: string[];
  init: object; settings: Record<string, unknown>; folders: { path: string; settings: Record<string, unknown> }[];
}
export interface Library { group: string; name: string; path: string; archive: boolean }
export interface Tool { id: string; name: string; gives: string; download_mb: number; installed: boolean; on_system: boolean }
export interface Language { name: string; ext: string[]; run: string; run_windows?: string }
export interface DebugPlan {
  adapter: string; launch: Record<string, unknown>; build: string | null; cargo: string[] | null; cwd: string; install: string | null;
}
export interface Connection { id: string; name: string; driver: string; url: string; user: string; password?: string; has_password?: boolean; artifacts?: string; options?: Record<string, string> }
export interface Driver { id: string; kind: string; name: string; url: string; port: number; user: string; download_mb: number; installed: boolean }
export interface SearchQuery { q: string; case: boolean; word: boolean; regex: boolean }

export class ApiError extends Error {
  /** `said` is what the server said, before translating it. */
  constructor(readonly said: string, readonly status: number) { super($s(said)); }
}

export async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method, signal,
      headers: body === undefined || body instanceof Blob ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Sin conexión con el servidor', 0);
  }
  if (res.status === 401) {
    (top ?? window).location.reload(); // shows the sign-in page
    throw new ApiError('La sesión ha caducado', 401);
  }
  if (!res.ok) {
    const text = await res.text();
    let message = text || `Error ${res.status}`;
    try { message = JSON.parse(text).error ?? message; } catch { /* plain text */ }
    throw new ApiError(message, res.status);
  }
  return res.json();
}

const query = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params)}`;

/** The open project. Every path sent to the server is relative to its root. */
export const project = { root: '', name: '' };
const root = () => project.root;

export const api = {
  info: () => call<Info>('GET', '/api/info'),
  saveSettings: (s: Settings) => call('POST', '/api/settings', s),
  browse: (path: string) => call<{ path: string; parent: string | null; dirs: string[] }>('GET', query('/api/browse', { path })),
  open: (path: string, create = false) => call<{ root: string; name: string }>('POST', '/api/open', { path, create }),
  tree: (path: string, base = root()) => call<Entry[]>('GET', query('/api/tree', { root: base, path })),
  files: () => call<string[]>('GET', query('/api/files', { root: root() })),
  read: (path: string, base = root()) => call<FileContent>('GET', query('/api/file', { root: base, path })),
  write: (path: string, content: string, version: string | null) =>
    call<string>('PUT', '/api/file', { root: root(), path, content, version }),
  createFile: (path: string) => call('POST', '/api/fs', { op: 'create_file', root: root(), path }),
  createDir: (path: string) => call('POST', '/api/fs', { op: 'create_dir', root: root(), path }),
  rename: (path: string, to: string) => call('POST', '/api/fs', { op: 'rename', root: root(), path, to }),
  /** From this project or another; gives the path of the copy. */
  copy: (from: string, path: string, to: string) => call<string>('POST', '/api/fs', { op: 'copy', from, path, root: root(), to }),
  upload: (path: string, file: Blob, replace: boolean) => call('PUT', query('/api/upload', { root: root(), path, replace: String(replace) }), file),
  remove: (path: string) => call('POST', '/api/fs', { op: 'delete', root: root(), path }),
  search: (q: SearchQuery) =>
    call<{ hits: Hit[]; truncated: boolean }>('POST', '/api/search', { root: root(), ...q }),
  runnable: (path: string) => call<{ file: RunConfig | null; project: RunConfig[] }>('GET', query('/api/run', { root: root(), path })),
  saveRun: (configs: RunConfig[]) => call('POST', '/api/run', { root: root(), configs }),
  runTypes: () => call<{ types: RunType[]; detected: { type: string; cwd: string }[] }>('GET', query('/api/run/types', { root: root(), path: '' })),
  runSuggest: (cwd: string, kind: string) => call<string[]>('GET', query('/api/run/suggest', { root: root(), cwd, kind })),
  /** The command of a configuration and, if asked for, how to start it under a debugger. */
  runResolve: (config: RunConfig, debug = false, plan = false) => call<{ config: RunConfig; plan: DebugPlan | null }>('POST', '/api/run/resolve', { root: root(), config, debug, plan }),
  listening: (port: number) => call<boolean>('GET', query('/api/run/listening', { port: String(port) })),
  git: () => call<GitStatus>('GET', query('/api/git', { root: root() })),
  gitOriginal: (path: string) => call<string>('GET', query('/api/git/original', { root: root(), path })),
  /** Runs git and returns what it prints. */
  /** A request to any server, made by that of the IDE. */
  http: <T>(request: { method: string; url: string; headers: [string, string][]; body?: string }, signal?: AbortSignal) => call<T>('POST', '/api/http', request, signal),
  gitRun: (...args: string[]) => call<string>('POST', '/api/git', { op: 'run', root: root(), args }),
  gitDo: <T = null>(op: string, args: object = {}) => call<T>('POST', '/api/git', { op, root: root(), ...args }),
  replace: (q: SearchQuery, replacement: string, paths: string[]) =>
    call<number>('POST', '/api/replace', { root: root(), ...q, with: replacement, paths }),
  history: (path: string) => call<{ time: number }[]>('GET', query('/api/history', { root: root(), path })),
  historyFile: (path: string, time: number) => call<string>('GET', query('/api/history/file', { root: root(), path, time: String(time) })),
  python: () => call<{ settings: ProjectSettings; envs: PythonEnv[]; folders: { path: string; requirements: string | null }[] }>('GET', query('/api/python', { root: root(), path: '' })),
  imports: (path: string, name: string, text: string) => call<Offer[]>('POST', '/api/imports', { root: root(), path, name, text }),
  pythonImports: (path: string, name: string) => call<PythonImport[]>('GET', query('/api/python/imports', { root: root(), path, name })),
  pythonCurrent: (path: string) => call<{ folder: string; env: PythonEnv | null }>('GET', query('/api/python/current', { root: root(), path })),
  /** Gives the command that creates it. */
  createPython: (folder: string, name: string, base: string, install: boolean) => call<string>('POST', '/api/python', { root: root(), folder, name, base, install }),
  saveProjectSettings: (settings: ProjectSettings) => call('POST', '/api/project', { root: root(), settings }),
  saveLanguages: (l: Language[]) => call('POST', '/api/languages', l),
  libraries: () => call<Library[]>('GET', query('/api/libraries', { root: root() })),
  sources: (jars: string[]) => call<string[]>('POST', '/api/sources', jars),
  archive: (file: string, path: string) => call<Entry[]>('GET', query('/api/archive', { root: file, path })),
  archiveFile: (file: string, path: string) => call<string>('GET', query('/api/archive/file', { root: file, path })),
  tools: () => call<Tool[]>('GET', '/api/tools'),
  installTool: (id: string) => call<TermInfo>('POST', `/api/tools/${id}`, { root: root() }),
  removeTool: (id: string) => call('DELETE', `/api/tools/${id}`),
  debugFile: (path: string) => call<DebugPlan>('GET', query('/api/debug/plan', { root: root(), path })),
  debugCargo: (cwd: string, args: string[]) => call<string>('POST', '/api/debug/cargo', { root: root(), cwd, args }),
  lsp: (language: string) => call<LspServer>('GET', query('/api/lsp', { language, root: root() })),
  databases: () => call<{ connections: Connection[]; drivers: Driver[] }>('GET', '/api/db'),
  db: <T = null>(op: string, args: object) => call<T>('POST', '/api/db', { op, ...args }),
  browserState: () => call<{ installed: boolean; servers: number[] }>('GET', '/api/browser'),
  startBrowser: (fine: boolean) => call<{ port: number; socket: string; exposed: boolean; version: string }>('POST', '/api/browser', { fine }),
  webRoot: (paths: string[]) => call<{ dir: string; sure: boolean }>('POST', '/api/browser/root', { root: root(), paths }),
  terms: () => call<TermInfo[]>('GET', query('/api/terms', { root: root() })),
  newTerm: (t: { command?: string; argv?: string[]; env?: Record<string, string | null>; cwd?: string; title: string; cols?: number; rows?: number }) =>
    call<TermInfo>('POST', '/api/terms', { root: root(), ...t }),
  closeTerm: (id: number) => call('DELETE', `/api/terms/${id}`),
  stopTerm: (id: number) => call('POST', `/api/terms/${id}/stop`),
  socket: (path: string, params: Record<string, string> = {}) =>
    new WebSocket(query(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`, params)),
};

export const dirname = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
export const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const joinPath = (a: string, b: string) => (a ? `${a}/${b}` : b);
