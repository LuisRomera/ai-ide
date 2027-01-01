import type { TermInfo } from '../api';
import { attempt, h } from '../dom';
import { button, field, select } from '../services/common';
import { adopt, alone } from '../terminal';

/** A terminal inside something that runs elsewhere, as a part of its page. */
export class ShellView {
  private readonly host = h('div', { class: 'term-body live-shell' });
  private readonly over = h('div', { class: 'live-over', hidden: true });
  private readonly container: HTMLSelectElement;
  readonly el: HTMLElement;
  private now: ReturnType<typeof alone> | null = null;
  private turn = 0;
  private closed = false;

  constructor(private readonly open: (container: string) => Promise<TermInfo>, containers: string[], private readonly trouble: (e: Error, retry: () => unknown) => HTMLElement) {
    this.container = select(containers.map((c) => [c, c]), containers[0] ?? '', { onchange: () => attempt(() => this.start()) });
    this.el = h('div', { class: 'page' }, h('div', { class: 'page-tools' }, containers.length > 1 ? field('Contenedor', this.container) : null,
      button('Volver a entrar', () => this.start()), button('Pasarlo al panel de abajo', () => this.down(), { title: 'Sigue abierto aunque cierres esta pestaña' })), this.over, this.host);
    new ResizeObserver(() => this.now?.session.resize()).observe(this.host);
  }

  async show() {
    if (!this.now && !this.turn) await this.start(); else this.now?.session.term.focus();
  }
  private say(...content: Node[]) { this.over.replaceChildren(...content); this.over.hidden = !content.length; }

  private async start() {
    const turn = ++this.turn;
    this.now?.close();
    this.now = null;
    this.say(h('p', { class: 'hint' }, 'Entrando…'));
    try {
      await document.fonts.load("13px 'JetBrains Mono Variable'");
      const info = await this.open(this.container.value);
      const now = alone(info);
      if (this.closed || turn !== this.turn) return now.close();
      this.now = now;
      this.host.replaceChildren(now.session.body);
      this.say();
      now.session.resize();
      now.session.term.focus();
      const began = Date.now();
      const code = await now.session.finished;
      if (this.now === now && (code === 126 || code === 127) && Date.now() - began < 15_000) this.say(h('p', { class: 'hint' }, 'Este contenedor no tiene ningún shell (sh ni bash), así que no se puede entrar en él.'));
    } catch (e) { if (turn === this.turn) this.say(this.trouble(e as Error, () => this.start())); }
  }
  private down() {
    if (!this.now) return;
    const { info } = this.now.session;
    this.now.close(true);
    this.now = null;
    this.say(h('p', { class: 'hint' }, 'Este terminal está ahora en el panel de abajo.'));
    void adopt(info);
  }
  close() { this.closed = true; this.now?.close(); }
}
