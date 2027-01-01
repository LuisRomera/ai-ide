import { FitAddon } from '@xterm/addon-fit';
import { ILink, Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { api, joinPath, TermInfo } from './api';
import { attempt, h, icon, iconButton } from './dom';
import { look, onPrefs, prefs } from './prefs';
import { openFile } from './tabs';
import { $s } from './i18n';

export const colors = () => {
  const c = look().colors;
  const named = (from: string, to: string) => Object.fromEntries(['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'].map((n) => [to ? `${to}${n}` : n.toLowerCase(), c[`${from}-${n.toLowerCase()}`]]));
  return { background: c.bg, foreground: c['code-text'], cursor: c['edit-cursor'], selectionBackground: c['edit-selection'], ...named('term', ''), ...named('term-bright', 'bright') };
};

let openLink: (url: string) => unknown = () => {};
export const setOpenLink = (f: typeof openLink) => { openLink = f; };

export class Session {
  readonly term = new Terminal({ fontFamily: "'JetBrains Mono Variable', monospace", allowProposedApi: false, cursorBlink: true, scrollback: 10_000 });
  readonly fit = new FitAddon();
  readonly body = h('div', { class: 'term-body', hidden: true });
  readonly tab: HTMLElement;
  running: boolean;
  private socket?: WebSocket;
  private gone = false;
  private finish!: (code: number | null) => void;
  readonly finished = new Promise<number | null>((r) => { this.finish = r; });

  constructor(readonly info: TermInfo) {
    this.running = info.exit === null;
    this.tab = h('div', {
      class: 'tab', role: 'tab', tabindex: '0', title: info.command ?? 'Terminal',
      onclick: () => activate(this),
      onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') activate(this); },
      onauxclick: (e: MouseEvent) => { if (e.button === 1) remove(this); },
    }, icon(info.command ? 'run' : 'terminal'), h('span', { class: 'name' }, $s(info.title)),
      iconButton('close', `Cerrar ${info.title}`, (e) => { e.stopPropagation(); remove(this); }));
    this.tab.classList.toggle('running', this.running && !!info.command);
    this.term.loadAddon(this.fit);
    this.term.open(this.body);
    this.restyle();
    this.term.onData((d) => this.send({ t: 'data', d }));
    this.term.onResize(({ cols, rows }) => this.send({ t: 'resize', cols, rows }));
    this.links();
    this.connect();
  }

  private send(m: object) { if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(m)); }

  private connect() {
    const socket = (this.socket = api.socket(`/ws/term/${this.info.id}`));
    socket.binaryType = 'arraybuffer';
    let drawn = 0;
    let opened = false;
    socket.onopen = () => {
      opened = true;
      this.term.reset(); // the server replays the scrollback
      this.send({ t: 'resize', cols: this.term.cols, rows: this.term.rows });
    };
    socket.onmessage = (e) => {
      if (typeof e.data === 'string') return this.exited(JSON.parse(e.data).exit);
      const data = new Uint8Array(e.data);
      this.term.write(data, () => {
        drawn += data.length;
        this.send({ t: 'ack', n: drawn });
      });
    };
    socket.onclose = () => {
      if (this.gone || !this.running) return;
      if (!opened) {
        // Either the network is down or the server restarted and the session is lost.
        api.terms().then((list) => {
          if (list.some((t) => t.id === this.info.id)) setTimeout(() => this.connect(), 1500);
          else this.exited(null);
        }, () => setTimeout(() => this.connect(), 3000));
      } else setTimeout(() => this.connect(), 1000);
    };
  }

  private exited(code: number | null) {
    this.running = false;
    this.finish(code);
    this.tab.classList.remove('running');
    this.tab.classList.toggle('failed', code !== 0);
    const text = code === null ? 'La sesión se perdió al reiniciarse el servidor' : `Proceso terminado con código ${code}`;
    this.term.write(`\r\n\x1b[${code === 0 ? '90' : '31'}m${text}\x1b[0m\r\n\x1b[?25l`);
    update();
  }

  /** Makes `src/main.rs:10:5` in the output open that place. */
  private links() {
    this.term.registerLinkProvider({
      provideLinks: (y, done) => {
        const line = this.term.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
        const web = [...line.matchAll(/https?:\/\/[^\s'"<>`)\]]+/g)].map((m) => ({ at: m.index, text: m[0].replace(/[.,;:]+$/, '') }));
        const links: ILink[] = [...line.matchAll(/((?:[A-Za-z]:)?[\w@./\\+-]+\.\w+)(?::(\d+)(?::(\d+))?|", line (\d+))/g)].map((m) => ({
          text: m[0],
          range: { start: { x: m.index + 1, y }, end: { x: m.index + m[0].length, y } },
          activate: () => attempt(() => this.follow(m[1], Number(m[2] ?? m[4]), Number(m[3] ?? 1))),
        })).filter((l) => !web.some((w) => l.range.start.x > w.at && l.range.start.x <= w.at + w.text.length));
        // The address a development server prints is one of the machine with the IDE, so it opens in its browser.
        for (const w of web) links.push({ text: w.text, range: { start: { x: w.at + 1, y }, end: { x: w.at + w.text.length, y } }, activate: () => attempt(() => openLink(w.text.replace('//0.0.0.0', '//localhost'))) });
        done(links.length ? links : undefined);
      },
    });
  }

  private async follow(file: string, lineNumber: number, column: number) {
    const monaco = await import('monaco-editor');
    const at = new monaco.Range(lineNumber, column, lineNumber, column);
    const clean = file.replaceAll('\\', '/').replace(/^\.\//, '');
    if (/^(\/|[A-Za-z]:)/.test(clean)) return (await import('./tabs')).openUri(monaco.Uri.file(clean).toString(), at);
    try { await openFile(joinPath(this.info.cwd, clean), at); } catch { await openFile(clean, at); }
  }

  restyle() {
    this.term.options.theme = colors();
    this.term.options.fontSize = prefs.fontSize;
  }
  resize() { if (!this.body.hidden && this.body.offsetHeight > 20) this.fit.fit(); }

  dispose() {
    this.gone = true;
    this.finish(null);
    this.socket?.close();
    this.term.dispose();
    this.body.remove();
    this.tab.remove();
  }
}

const sessions: Session[] = [];
let current: Session | null = null;
const strip = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Terminales' });
const bodies = h('div', { class: 'term-bodies' });
export const terminalPanel = h('div', { class: 'terminals' },
  h('div', { class: 'tab-bar' }, strip, iconButton('plus', 'Nuevo terminal', () => attempt(() => openTerminal('')))), bodies);

export const onRunning: (() => void)[] = [];
let show = () => {};
export const setShowTerminals = (f: () => void) => { show = f; };
const update = () => onRunning.forEach((f) => f());

new ResizeObserver(() => current?.resize()).observe(bodies);
const apart = new Set<Session>();
onPrefs.push(() => [...sessions, ...apart].forEach((s) => { s.restyle(); s.resize(); }));

/** A terminal that is not in the panel of terminals. */
export function alone(info: TermInfo) {
  const s = new Session(info);
  s.body.hidden = false;
  apart.add(s);
  /** `keep`: it goes on in the server, to be shown in another place. */
  return { session: s, close: (keep = false) => { apart.delete(s); s.dispose(); if (!keep) attempt(() => api.closeTerm(info.id)); } };
}

function add(info: TermInfo) {
  const s = new Session(info);
  sessions.push(s);
  strip.append(s.tab);
  bodies.append(s.body);
  return s;
}

function activate(s: Session) {
  current = s;
  for (const x of sessions) {
    x.body.hidden = x !== s;
    x.tab.classList.toggle('active', x === s);
    x.tab.setAttribute('aria-selected', String(x === s));
  }
  s.resize();
  s.term.focus();
  update();
}

function remove(s: Session) {
  attempt(() => api.closeTerm(s.info.id));
  drop(s);
}
function drop(s: Session) {
  const at = sessions.indexOf(s);
  sessions.splice(at, 1);
  s.dispose();
  if (current === s) {
    current = null;
    const next = sessions[at] ?? sessions[at - 1];
    if (next) activate(next);
  }
  update();
}

export async function restoreTerminals() {
  for (const info of await api.terms()) add(info);
  if (sessions.length) activate(sessions.at(-1)!);
  return sessions.length;
}

async function start(t: { command?: string; argv?: string[]; env?: Record<string, string | null>; cwd: string; title: string }) {
  show();
  await document.fonts.load("13px 'JetBrains Mono Variable'");
  const s = add(await api.newTerm({ ...t, cols: current?.term.cols, rows: current?.term.rows }));
  activate(s);
  return s;
}

export const openTerminal = async (cwd: string) => { await start({ cwd, title: cwd ? cwd.split('/').pop()! : 'Terminal' }); };

/** Runs a command, replacing its previous run. */
export async function runCommand(title: string, command: string, cwd: string, env: Record<string, string> = {}) {
  closeRun(title);
  return start({ command, cwd, title, env });
}
const runOf = (title: string) => sessions.find((s) => s.info.command && s.info.title === title);
/** Ends the previous run of something, if there is one. */
export function closeRun(title: string) {
  const old = runOf(title);
  if (old) remove(old);
  return !!old;
}
/** What a run has printed so far, or null if its terminal is not there. */
export function printed(title: string): { id: number; text: string; running: boolean } | null {
  const s = runOf(title);
  if (!s) return null;
  const b = s.term.buffer.active;
  let text = '';
  for (let i = Math.max(0, b.length - 500); i < b.length; i++) {
    const line = b.getLine(i);
    if (line) text += (line.isWrapped ? '' : '\n') + line.translateToString(true);
  }
  return { id: s.info.id, text, running: s.running };
}

/** Runs a command and gives its exit code, or null if its terminal was closed. */
export const runAndWait = async (title: string, command: string, cwd: string) => (await runCommand(title, command, cwd)).finished;

/** Runs a program without a shell in between. */
export async function startProgram(title: string, argv: string[], cwd: string, env: Record<string, string | null> = {}) {
  closeRun(title);
  return start({ argv, env, cwd, title });
}

/** Shows a session started by the server. */
export function adopt(info: TermInfo) {
  show();
  const s = add(info);
  activate(s);
  return s.finished;
}

/** One that an agent has opened: it is shown without taking the keyboard from the user. */
export function follow(info: TermInfo) {
  if ([...sessions, ...apart].some((s) => s.info.id === info.id)) return;
  const typing = document.activeElement as HTMLElement | null;
  void adopt(info);
  typing?.focus();
}
/** One that is not in the server any more. */
export function forget(id: number) {
  const s = sessions.find((s) => s.info.id === id);
  if (s) drop(s);
}

export function focusTerminal() {
  if (current) current.term.focus();
  else attempt(() => openTerminal(''));
}

/** The command Stop acts on: the visible one, else the last started. */
const stoppable = () => [current, ...sessions.toReversed()].find((s) => s?.running && s.info.command);
export const isRunning = () => !!stoppable();
export async function stopCommand() {
  const s = stoppable();
  if (s) await api.stopTerm(s.info.id);
}
