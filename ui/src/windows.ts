import { project } from './api';
import { toast } from './dom';

/** What the window offers to the projects in it. */
export interface Shell {
  open(root: string, from: Window): void;
  close(from: Window): void;
  /** A project has finished opening; `root` is empty when it could not. */
  ready(from: Window, root: string): void;
  step(by: number): void;
}
/** What a project offers to its window. */
export interface Inner {
  /** Saves everything. False if the user prefers to stay. */
  leave(): Promise<boolean>;
  /** What ends with the page. */
  doing(): { debugging: boolean; queries: boolean };
}
type Shared = Window & { ideShell?: Shell; ideInner?: Inner; aideDesktop?: boolean };

const outer = top as Shared;
export const desktop = () => !!outer.aideDesktop;
export const inFrame = parent !== window;
export const shell = () => (inFrame ? (parent as Shared).ideShell ?? null : null);
export const offerShell = (s: Shell) => { (window as Shared).ideShell = s; };
export const offerInner = (i: Inner) => { (window as Shared).ideInner = i; };
export const innerOf = (w: Window | null) => (w as Shared | null)?.ideInner;

/** The file this window is only for, if it is one of those. */
const query = new URLSearchParams(location.search);
export const solo = inFrame ? null : query.get('file');
export const soloLine = Number(query.get('line')) || 1;

function popUp(url: string, size: string) {
  // The desktop app opens it itself, and gives nothing back.
  if (!window.open(url, '_blank', `popup,${size}`) && !desktop()) toast('El navegador ha bloqueado la ventana. Permite las ventanas emergentes de esta página y vuelve a probar.', 'error');
}
export const fileWindow = (uri: string, line: number) => popUp(`/?${new URLSearchParams({ file: uri, line: String(line) })}#${encodeURI(project.root)}`, 'width=1000,height=760');
export const projectWindow = (root: string) => popUp(`/?new#${encodeURI(root)}`, 'width=1360,height=860');

type Full = Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?(): void };
const MAC = /Mac/.test(navigator.platform);
const shown = () => { const d = outer.document as Full; return d.fullscreenElement ?? d.webkitFullscreenElement ?? null; };
/** Whether the window of the browser itself fills the screen, which a page cannot undo. */
const filled = () => outer.matchMedia('(display-mode: fullscreen)').matches;
export const isFull = () => !!shown() || filled();
/** Left to the browser where it does the same. On a Mac it does nothing with that key. */
export const nativeFull = () => !desktop() && !MAC;
/** The whole window, with the tabs of the projects, and not only this one. */
export async function toggleFull() {
  if (desktop()) return void window.open('/?fullscreen'); // the app takes it as an order
  const d = outer.document as Full;
  if (shown()) return d.exitFullscreen ? d.exitFullscreen() : d.webkitExitFullscreen?.();
  // On a Mac, Chrome keeps its bars when its window is full screen, and says so here: the page can still hide them.
  if (filled() && !MAC) return toast('Pulsa F11 para salir de la pantalla completa.');
  const page = d.documentElement as HTMLElement & { webkitRequestFullscreen?(): void };
  try {
    // Nothing may be waited for before this: the browser only allows it right after a click.
    await (page.requestFullscreen ? page.requestFullscreen({ navigationUI: 'hide' }) : page.webkitRequestFullscreen!());
  } catch (e) {
    console.warn('fullscreen', e);
    return toast(MAC ? 'El navegador no ha dejado poner la pantalla completa. Prueba con Ctrl+⌘+F.' : 'El navegador no ha dejado poner la pantalla completa. Prueba con F11.', 'error');
  }
  // Esc is for the editor; holding it leaves. Only some browsers, and not over plain HTTP, allow it.
  await (outer.navigator as Navigator & { keyboard?: { lock?(keys: string[]): Promise<void> } }).keyboard?.lock?.(['Escape']).catch(() => {});
}
