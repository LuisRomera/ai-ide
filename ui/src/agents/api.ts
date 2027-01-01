import { api, call, project } from '../api';

export interface Agent { id: string; name: string; kind: 'claude' | 'acp' | 'api'; installed: boolean; install: string; login: string; resume: string; renames: boolean }
export interface Provider { id: string; name: string; kind: string; url: string; key: string; models: string[]; context: number }
export interface Custom { id: string; name: string; command: string }
export interface Instructions { path: string; exists: boolean; lines: number }
export interface Listing { agents: Agent[]; providers: Provider[]; custom: Custom[]; instructions: Instructions[] }
export interface Kept { session: string; title: string; updated: number; busy: boolean }
export interface Live { id: string; agent: string; root: string; session: string; title: string; state: string; empty: boolean }

export interface Diff { path: string; created: boolean; added: number; removed: number; hunks: { old: number; new: number; lines: string[] }[] }
export interface Tool { name: string; kind: string; target: string; status: 'pending' | 'running' | 'done' | 'failed'; input?: Record<string, unknown>; output?: string; diffs?: Diff[] }
export interface Item { id: string; kind: string; text?: string; tool?: Tool; parent?: string; time: number; images?: number }
export interface Choice { id: string; kind: string; name: string; value: string; values: { value: string; name: string; about: string }[] }
export interface Question { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] }
export interface Ask { id: string; item: string; title: string; reason: string; options: { id: string; name: string; kind: string }[]; questions?: Question[]; plan?: string }
export interface Meta {
  agent: string; session: string; title: string; state: 'starting' | 'idle' | 'working' | 'waiting' | 'ended'; choices: Choice[]; orders: { name: string; about: string; hint: string }[]; asks: Ask[];
  usage: { used: number; size: number; input: number; cached: number; output: number; cost: number; parts: [string, number][] };
  limits: { name: string; percent: number; resets: string }[]; account: string; plan: { text: string; status: string }[];
  changes: { path: string; added: number; removed: number; created: boolean; deleted: boolean }[]; queued: string[]; note: string; sign_in: boolean;
}

export const agents = <T = null>(op: string, args: object = {}, signal?: AbortSignal) => call<T>('POST', '/api/agents', { op, ...args }, signal);
/** About a conversation that may not be open. */
export const about = <T = null>(op: string, agent: string, args: object = {}) => agents<T>(op, { agent, root: project.root, ...args });

/** A conversation as it goes on. It comes back by itself when the connection is lost. */
export class Talk {
  items = new Map<string, Item>();
  meta = {} as Meta;
  onAll = () => {};
  onItem = (_: Item) => {};
  onAdd = (_id: string, _text: string) => {};
  onMeta = (_: Partial<Meta>) => {};
  onGone = () => {};
  private socket?: WebSocket;
  private closed = false;

  constructor(readonly id: string) {}

  listen() {
    const s = (this.socket = api.socket('/ws/agent', { id: this.id }));
    s.onmessage = (e) => {
      const m = JSON.parse(e.data) as { all?: { items: Item[]; meta: Meta }; news?: { item?: Item; add?: { id: string; text: string }; meta?: Partial<Meta>; clear?: boolean }[]; gone?: boolean };
      if (m.gone) { this.close(); return this.onGone(); }
      if (m.all) {
        this.items = new Map(m.all.items.map((i) => [i.id, i]));
        this.meta = m.all.meta;
        this.onAll();
      }
      for (const n of m.news ?? []) {
        if (n.item) { this.items.set(n.item.id, n.item); this.onItem(n.item); }
        if (n.add) { const i = this.items.get(n.add.id); if (i) { i.text = (i.text ?? '') + n.add.text; this.onAdd(n.add.id, n.add.text); } }
        if (n.meta) { Object.assign(this.meta, n.meta); this.onMeta(n.meta); }
        if (n.clear) { this.items.clear(); this.onAll(); }
      }
    };
    s.onclose = () => { if (!this.closed) setTimeout(() => { if (!this.closed) this.listen(); }, 1500); };
  }
  close() { this.closed = true; this.socket?.close(); }
  do(order: object) { return agents('do', { id: this.id, order }); }
}
