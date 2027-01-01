import { api, project } from './api';
import { $s } from './i18n';

/* eslint-disable @typescript-eslint/no-explicit-any -- DAP bodies depend on the adapter */
export type Json = any;

/** One connection to a debug adapter. */
export class Dap {
  caps: Json = {};
  /** Port of the adapter, for adapters that debug each process over its own connection. */
  port = 0;
  onEvent: (event: string, body: Json) => void = () => {};
  onRequest: (command: string, args: Json) => Promise<Json> = async () => ({});
  onClose: () => void = () => {};
  closed = false;
  /** It debugs a web page, which can go on at the same time as a program. */
  browser = false;
  /** What it debugs was already running, so stopping only lets go of it. */
  attached = false;
  private seq = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();

  private constructor(private socket: WebSocket, readonly adapter: string) {}

  static open(where: { adapter: string } | { port: number; host?: string }): Promise<Dap> {
    const params: Record<string, string> = { root: project.root };
    for (const [k, v] of Object.entries(where)) if (v !== undefined) params[k] = String(v);
    const socket = api.socket('/ws/dap', params);
    return new Promise((resolve, reject) => {
      socket.onerror = () => reject(new Error('No se pudo conectar con el depurador'));
      socket.onmessage = (e) => {
        const first = JSON.parse(e.data);
        if (first.failed) { socket.close(); return reject(new Error($s(first.failed))); }
        const dap = new Dap(socket, 'adapter' in where ? where.adapter : '');
        dap.port = first.port;
        socket.onmessage = (m) => dap.receive(JSON.parse(m.data));
        socket.onclose = () => dap.lost();
        resolve(dap);
      };
    });
  }

  request<T = Json>(command: string, args: Json = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('La depuración ha terminado'));
    const seq = this.seq++;
    this.socket.send(JSON.stringify({ seq, type: 'request', command, arguments: args }));
    return new Promise((resolve, reject) => this.pending.set(seq, { resolve, reject }));
  }

  private receive(m: Json) {
    if (m.type === 'event') this.onEvent(m.event, m.body ?? {});
    else if (m.type === 'response') {
      const p = this.pending.get(m.request_seq);
      this.pending.delete(m.request_seq);
      if (m.success) p?.resolve(m.body ?? {});
      else {
        const e = m.body?.error;
        const text = e?.format?.replace(/\{(\w+)\}/g, (_: string, k: string) => e.variables?.[k] ?? '') ?? m.message ?? 'Error del depurador';
        p?.reject(new Error(text));
      }
    } else if (m.type === 'request') {
      const reply = (extra: object) => this.socket.send(JSON.stringify({ seq: this.seq++, type: 'response', request_seq: m.seq, command: m.command, ...extra }));
      this.onRequest(m.command, m.arguments).then((body) => reply({ success: true, body }), (e: Error) => reply({ success: false, message: e.message }));
    }
  }

  close() { this.socket.close(); }
  private lost() {
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error('La depuración ha terminado'));
    this.pending.clear();
    this.onClose();
  }
}
