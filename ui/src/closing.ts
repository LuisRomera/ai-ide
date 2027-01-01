import { dialog, h } from './dom';
import { desktop, type Inner } from './windows';

/** What the server has running, as the app gives it. */
interface Running { programs: string[]; agents: string[]; debugging: boolean; queries: boolean }
interface Project { inner?: Inner; /** Shows it, when it has something to say. */ front(): void }
type Closable = Window & { ideClosing?(name: string, running: Running): Promise<void>; ideLeaving?(name: string): Promise<void> };

/** The app listens through the server, that it has inside. */
const tell = (name: string, says: string) => fetch('/api/desktop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ window: name, says }) }).catch(() => {});

function list({ programs, agents, debugging, queries }: Running) {
  const rows = [
    ...programs.map((p) => `Programa: ${p || 'Terminal'}`),
    ...agents.map((a) => `Agente: ${a || 'Conversación nueva'}`),
    ...(debugging ? ['Una depuración'] : []),
    ...(queries ? ['Una consulta a una base de datos'] : []),
  ];
  const most = 8;
  return h('ul', { class: 'still-running' }, ...rows.slice(0, most).map((r) => h('li', {}, r)),
    rows.length > most ? h('li', { class: 'muted' }, `Y ${rows.length - most} más`) : null);
}

/**
 * In the desktop app, what is running ends with it. When its last window is about to close, it calls
 * here to find out what to do.
 */
export function answerClosing(projects: () => Project[], back = () => {}) {
  if (!desktop()) return;
  const w = window as Closable;
  let asking = false;
  const save = async () => {
    for (const p of projects()) if (p.inner && !(await p.inner.leave())) { p.front(); return false; }
    return true;
  };
  w.ideClosing = async (name, running) => {
    void tell(name, 'here');
    if (asking) return;
    asking = true;
    try {
      const doing = projects().map((p) => p.inner?.doing());
      const all = { ...running, debugging: running.debugging || doing.some((d) => d?.debugging), queries: running.queries || doing.some((d) => d?.queries) };
      let end = !all.programs.length && !all.agents.length && !all.debugging && !all.queries;
      if (!end) {
        const hide = await dialog({
          title: 'Todavía hay algo en marcha', ok: 'Dejar en segundo plano',
          body: [list(all), h('p', { class: 'muted' }, 'En segundo plano sigue todo. Para volver, abre AI IDE otra vez.')],
          other: { label: 'Detener y salir', run: () => { end = true; } },
        });
        if (hide) return void tell(name, 'hide');
      }
      await tell(name, end && await save() ? 'quit' : 'stay');
    } finally {
      asking = false;
      back();
    }
  };
  w.ideLeaving = async (name) => { await tell(name, await save() ? 'left' : 'stay'); };
}
