// What the agents do in the window: the server asks here, and the page answers.

import { api, project, type TermInfo } from './api';
import { lastPage, openBrowser } from './browser';
import { pathOf } from './docs';
import { allProblems } from './panels';
import { runNamed } from './run';
import * as tabs from './tabs';
import { forget, follow } from './terminal';
import * as monaco from 'monaco-editor';

interface What { do: string; path?: string; line?: number; name?: string; url?: string; id?: number; info?: TermInfo }

const inside = (path: string) => {
  const p = path.replaceAll('\\', '/'), root = project.root.replaceAll('\\', '/').replace(/\/$/, '');
  return p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p.replace(/^\.\//, '');
};

const does: Record<string, (w: What) => unknown> = {
  editor() {
    const d = tabs.activeDoc(), e = d && tabs.activeEditor(), at = e?.getPosition(), s = e?.getSelection();
    return {
      file: d ? pathOf(d.uri) ?? d.path : null, line: at?.lineNumber, column: at?.column,
      selected: (s && e?.getModel()?.getValueInRange(s).slice(0, 20_000)) || undefined, open_files: tabs.openPaths(),
    };
  },
  async open_file({ path = '', line = 1 }) {
    const at = new monaco.Range(line, 1, line, 1);
    if (!path) throw new Error('Missing `path`');
    const p = inside(path);
    await (/^(\/|[a-z]:)/i.test(p) ? tabs.openUri(monaco.Uri.file(p).toString(), at) : tabs.openFile(p, at));
    return 'Open';
  },
  problems({ path }) {
    const only = path && inside(path);
    return allProblems().filter((f) => !only || f.path === only).slice(0, 50).map((f) => ({
      file: f.path, problems: f.list.slice(0, 50).map((m) => `${m.severity === 8 ? 'error' : 'warning'} ${m.startLineNumber}:${m.startColumn} ${m.message}${m.source ? ` (${m.source})` : ''}`),
    }));
  },
  configurations: async () => (await api.runnable('')).project.map((c) => ({ name: c.name, type: c.type, command: c.command || undefined, folder: c.cwd || undefined, missing: c.missing || undefined })),
  run: ({ name = '' }) => runNamed(name),
  async browser({ url }) {
    const v = url ? await openBrowser(url) : lastPage();
    if (url && !v) throw new Error('The browser of the IDE is not installed. The user has been offered to install it');
    return { page: v?.target ?? '' };
  },
  // These two are only told.
  terminal: ({ info }) => { if (info) follow(info); },
  closed: ({ id }) => { if (id) forget(id); },
};

/** Listens to what the agents ask for, and comes back by itself when the connection is lost. */
export function assist() {
  let socket: WebSocket, used = 0;
  const say = (m: object) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m)); };
  const connect = () => {
    socket = api.socket('/ws/window', { root: project.root });
    socket.onmessage = async (e) => {
      const { id, what } = JSON.parse(e.data) as { id?: number; what: What };
      let answer: object;
      try {
        answer = { gave: (await does[what.do]?.(what)) ?? null };
      } catch (e) {
        answer = { error: e instanceof Error ? e.message : String(e) };
      }
      if (id) say({ id, ...answer });
    };
    socket.onclose = () => setTimeout(connect, 2000);
  };
  connect();
  // With several windows, they work in the one that is being used.
  const use = () => { if (Date.now() - used > 2000) { used = Date.now(); say({ used: true }); } };
  for (const e of ['pointerdown', 'keydown', 'focus']) window.addEventListener(e, use, true);
}
