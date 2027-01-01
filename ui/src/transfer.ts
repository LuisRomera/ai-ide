// Moving, copying and uploading files: with the mouse, the clipboard or the menu of the tree.
import { api, ApiError, basename, dirname, joinPath, project } from './api';
import { absolute } from './docs';
import { confirm, copy as copyText, toast } from './dom';

/** Files of a project on their way somewhere. */
interface Clip { root: string; paths: string[]; cut: boolean; text: string }
const KEY = 'ai-ide.files';
/** What a dragged file is known by, so that editors do not take it for text. */
export const TYPE = 'application/x-ai-ide-files';

export interface Hooks { move: (path: string, to: string) => Promise<void>; refresh: (dirs: Iterable<string>) => Promise<void>; show: (paths: string[]) => Promise<void> }
let hooks: Hooks;
export const setupTransfer = (h: Hooks) => { hooks = h; };

/** Without those that are inside another of them. */
export const outermost = (paths: string[]) => paths.filter((p) => p && !paths.some((o) => o !== p && p.startsWith(`${o}/`)));
const count = (n: number) => (n === 1 ? '1 elemento' : `${n} elementos`);
const where = (dir: string) => dir || project.name;

export async function moveInto(paths: string[], dir: string) {
  const all = outermost(paths).filter((p) => dirname(p) !== dir);
  const inside = all.find((p) => dir === p || dir.startsWith(`${p}/`));
  if (inside) throw new Error(`No se puede mover ${basename(inside)} dentro de sí misma`);
  const done: [string, string][] = [];
  try {
    for (const p of all) {
      const to = joinPath(dir, basename(p));
      await hooks.move(p, to);
      done.push([p, to]);
    }
  } finally {
    if (done.length) {
      await hooks.show(done.map((d) => d[1]));
      toast(`${done.length === 1 ? basename(done[0][1]) : count(done.length)} → ${where(dir)}`, 'info', {
        label: 'Deshacer', run: async () => { for (const [p, to] of done.reverse()) await hooks.move(to, p); await hooks.show(done.map((d) => d[0])); },
      });
    }
  }
}

export async function copyInto(paths: string[], dir: string, from = project.root) {
  const made: string[] = [];
  try {
    for (const p of outermost(paths)) made.push(await api.copy(from, p, joinPath(dir, basename(p))));
  } finally {
    await hooks.refresh([dir]);
    if (made.length) await hooks.show(made);
  }
}

// ---------- Clipboard ----------

const kept = (): Clip | null => { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; } };
export const canPaste = () => !!kept();
/** Whether a file is waiting to be moved. */
export const isCut = (path: string) => cut.has(path);
let cut = new Set<string>();
const readCut = () => { const c = kept(); cut = new Set(c?.cut && c.root === project.root ? c.paths : []); };
window.addEventListener('storage', (e) => { if (e.key === KEY) readCut(); });

/** Returns the text to leave in the clipboard for other programs: the paths. */
export function keep(paths: string[], cutting: boolean): string {
  const all = outermost(paths);
  const text = all.map(absolute).join('\n');
  localStorage.setItem(KEY, JSON.stringify({ root: project.root, paths: all, cut: cutting, text } satisfies Clip));
  readCut();
  return text;
}
export const keepFromMenu = (paths: string[], cutting: boolean) => copyText(keep(paths, cutting));

/** `text` is what the clipboard has, if it can be known: something newer is not ours. */
export async function paste(dir: string, text?: string) {
  const c = kept();
  if (!c || (text !== undefined && text.replace(/\r/g, '') !== c.text)) return;
  if (!c.cut) return copyInto(c.paths, dir, c.root);
  if (c.root !== project.root) {
    await copyInto(c.paths, dir, c.root);
    return toast('Se ha copiado: entre proyectos distintos no se mueve.');
  }
  localStorage.removeItem(KEY);
  readCut();
  await moveInto(c.paths, dir);
}

// ---------- From this computer ----------

interface Arriving { path: string; file: File }

/** The files dropped, with those inside folders. It has to be called at once, before waiting for anything. */
export function dropped(data: DataTransfer): Promise<Arriving[]> {
  const entries = [...data.items].filter((i) => i.kind === 'file').map((i) => i.webkitGetAsEntry?.() ?? i.getAsFile());
  const walk = async (e: FileSystemEntry | File | null): Promise<Arriving[]> => {
    if (!e) return [];
    if (e instanceof File) return [{ path: e.name, file: e }];
    if (e.isFile) return [{ path: e.fullPath.slice(1), file: await new Promise<File>((ok, no) => (e as FileSystemFileEntry).file(ok, no)) }];
    const reader = (e as FileSystemDirectoryEntry).createReader();
    const all: FileSystemEntry[] = [];
    // It gives a hundred at a time.
    for (;;) {
      const some = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no));
      if (!some.length) break;
      all.push(...some);
    }
    return (await Promise.all(all.map(walk))).flat();
  };
  return Promise.all(entries.map(walk)).then((x) => x.flat());
}

export async function uploadInto(files: Arriving[], dir: string) {
  if (!files.length) return;
  if (files.length > 3) toast(`Subiendo ${files.length} archivos…`);
  const taken: Arriving[] = [];
  const done: string[] = [];
  const send = async (list: Arriving[], replace: boolean) => {
    const queue = [...list];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        const to = joinPath(dir, f.path);
        try { await api.upload(to, f.file, replace); done.push(to); } catch (e) {
          if (replace || !(e instanceof ApiError) || e.status !== 409) throw e;
          taken.push(f);
        }
      }
    }));
  };
  try {
    await send(files, false);
    if (taken.length) {
      const names = taken.slice(0, 5).map((f) => f.path).join(', ') + (taken.length > 5 ? ` y ${taken.length - 5} más` : '');
      if (await confirm('Ya existe', `En ${where(dir)} ya hay: ${names}. Lo que se reemplace irá a la papelera de la máquina donde se ejecuta el IDE.`, 'Reemplazar')) await send(taken, true);
    }
  } finally {
    const tops = [...new Set(files.map((f) => joinPath(dir, f.path.split('/')[0])))].filter((t) => done.some((d) => d === t || d.startsWith(`${t}/`)));
    await hooks.refresh(new Set([dir, ...done.map(dirname)]));
    if (tops.length) await hooks.show(tops);
    if (done.length) toast(`${done.length === 1 ? basename(done[0]) : `${done.length} archivos`} → ${where(dir)}`);
  }
}

/** Chooses files with the dialog of the system. */
export function pickInto(dir: string) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  return new Promise<void>((ok, no) => {
    input.onchange = () => uploadInto([...input.files!].map((file) => ({ path: file.name, file })), dir).then(ok, no);
    input.oncancel = () => ok();
    input.click();
  });
}

// A file left out of place would replace the IDE.
for (const type of ['dragover', 'drop'] as const) window.addEventListener(type, (e) => {
  if (e.dataTransfer?.types.includes('Files') && !e.defaultPrevented) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; }
});
