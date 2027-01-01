import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { attempt, copy, h, iconButton } from '../dom';
import { onPrefs, prefs } from '../prefs';
import { button, check, download, field, input, select } from '../services/common';
import { colors } from '../terminal';
import { trouble } from './common';
import { locale } from '../i18n';

export interface Wanted { container: string; previous: boolean; times: boolean; tail: string }
export interface Source { open: (w: Wanted) => WebSocket; containers?: string[]; init?: string[]; /** Whether what it wrote before its last restart is kept. */ previous?: boolean; /** It cannot be asked for less, nor with times. */ whole?: boolean }
const KEPT = 50_000;

/** What pods write, as they write it. */
export class LogView {
  private readonly term = new Terminal({ fontFamily: "'JetBrains Mono Variable', monospace", convertEol: true, scrollback: KEPT, disableStdin: true, cursorInactiveStyle: 'none' });
  private readonly fit = new FitAddon();
  private readonly body = h('div', { class: 'term-body k8s-log' });
  private readonly status = h('span', { role: 'status' });
  private readonly container: HTMLSelectElement;
  private readonly tail = select([['200', '200 líneas'], ['1000', '1.000 líneas'], ['10000', '10.000 líneas'], ['50000', '50.000 líneas']], '1000', { onchange: () => this.start() });
  private readonly previous = check('Ejecución anterior');
  private readonly times = check('Hora');
  private readonly filter = input({ placeholder: 'Mostrar solo las líneas con…', 'aria-label': 'Filtrar las líneas', oninput: () => { clearTimeout(this.wait); this.wait = window.setTimeout(() => this.rewrite(), 150); } });
  private readonly hold = h('button', { 'aria-pressed': 'false', title: 'Deja de añadir líneas; lo que llegue mientras no se pierde', onclick: () => this.pause(!this.paused) }, 'Pausar');
  readonly el: HTMLElement;
  private wait = 0;
  private lines: string[] = [];
  private rest = '';
  private paused = false;
  private socket: WebSocket | null = null;
  private closed = false;
  private started = false;
  private retry = 0;
  private readonly restyle = () => { this.term.options.theme = colors(); this.term.options.fontSize = prefs.fontSize; this.resize(); };

  constructor(private readonly from: Source, private readonly name: string) {
    const own = from.containers ?? [];
    const all = [...own, ...(from.init ?? [])];
    this.container = select([...(all.length > 1 ? [['', 'Todos'] as [string, string]] : []), ...own.map((x) => [x, x] as [string, string]), ...(from.init ?? []).map((x) => [x, `${x} (init)`] as [string, string])], own[0] ?? '', { onchange: () => this.start() });
    this.previous.el.hidden = !from.previous;
    this.previous.box.addEventListener('change', () => this.start());
    this.times.box.addEventListener('change', () => this.start());
    this.term.loadAddon(this.fit);
    this.term.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && e.key.toLowerCase() === 'c' && (e.ctrlKey || e.metaKey) && this.term.hasSelection()) { attempt(() => copy(this.term.getSelection())); e.preventDefault(); return false; }
      return true;
    });
    this.el = h('div', { class: 'page' }, h('div', { class: 'page-tools' }, all.length ? field('Contenedor', this.container) : null, from.whole ? null : field('Desde', this.tail), this.previous.el, from.whole ? null : this.times.el, this.filter, this.hold,
      iconButton('refresh', 'Volver a leer', () => this.start()),       iconButton('down', 'Ir al final', () => this.term.scrollToBottom()), iconButton('save', 'Descargar lo que se ve', () => download(`${this.name}.log`, this.visible().join('\n').replace(/\x1b\[[\d;]*[A-Za-z]/g, ''))),
      button('Vaciar', () => { this.lines = []; this.term.clear(); this.count(); })), this.body, h('div', { class: 'result-foot' }, this.status));
    new ResizeObserver(() => this.resize()).observe(this.body);
    onPrefs.push(this.restyle);
  }

  private resize() { if (this.started && this.body.offsetHeight > 20) this.fit.fit(); }
  /** The first time it is on view. */
  async show() {
    if (this.started) return;
    await document.fonts.load("13px 'JetBrains Mono Variable'");
    if (this.closed || this.started) return;
    this.started = true;
    this.term.open(this.body);
    this.restyle();
    this.start();
  }

  private start(again = false) {
    clearTimeout(this.retry);
    this.socket?.close();
    this.lines = [];
    this.rest = '';
    this.term.reset();
    if (this.paused && !again) this.pause(false);
    this.status.textContent = 'Conectando…';
    const socket = (this.socket = this.from.open({ container: this.container.value, previous: this.previous.box.checked, times: this.times.box.checked, tail: this.tail.value }));
    socket.binaryType = 'arraybuffer';
    const decoder = new TextDecoder();
    let [drawn, ended] = [0, false];
    socket.onopen = () => { this.status.textContent = 'Sin líneas todavía'; };
    socket.onmessage = (e) => {
      if (socket !== this.socket) return;
      if (typeof e.data === 'string') {
        ended = true;
        const why = JSON.parse(e.data).ended as string;
        if (this.rest) { this.add([this.rest], () => {}); this.rest = ''; }
        this.status.textContent = why ? trouble(why).message : `${this.count()} · ${this.previous.box.checked ? 'Fin de la ejecución anterior' : 'Ha terminado'}`;
        return;
      }
      const data = new Uint8Array(e.data);
      const got = (this.rest + decoder.decode(data, { stream: true })).split('\n');
      this.rest = got.pop()!;
      this.add(got, () => { drawn += data.length; if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ n: drawn })); });
    };
    socket.onclose = () => {
      if (ended || this.closed || socket !== this.socket) return;
      this.status.textContent = 'Sin conexión con el IDE. Reintentando…';
      this.retry = window.setTimeout(() => this.start(true), 2000);
    };
  }

  private words = () => this.filter.value.trim().toLowerCase();
  private visible = () => { const w = this.words(); return w ? this.lines.filter((l) => l.toLowerCase().includes(w)) : this.lines; };
  private add(got: string[], done: () => void) {
    for (const l of got) this.lines.push(l);
    if (this.lines.length > KEPT * 1.2) this.lines.splice(0, this.lines.length - KEPT);
    this.count();
    if (this.paused) return done();
    const w = this.words();
    const some = w ? got.filter((l) => l.toLowerCase().includes(w)) : got;
    if (some.length) this.term.write(some.join('\n') + '\n', done); else done();
  }
  private count() {
    const n = (x: number) => `${x.toLocaleString(locale)} ${x === 1 ? 'línea' : 'líneas'}`;
    return (this.status.textContent = `${this.words() ? `${n(this.visible().length)} de ` : ''}${n(this.lines.length)}${this.paused ? ' · En pausa' : ''}`);
  }
  private rewrite() {
    this.term.reset();
    const some = this.visible();
    if (some.length) this.term.write(some.join('\n') + '\n', () => this.term.scrollToBottom());
    this.count();
  }
  private pause(on: boolean) {
    this.paused = on;
    this.hold.setAttribute('aria-pressed', String(on));
    if (!on) this.rewrite(); else this.count();
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    onPrefs.splice(onPrefs.indexOf(this.restyle), 1);
    this.socket?.close();
    this.term.dispose();
  }
}
