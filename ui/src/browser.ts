import { api, joinPath, project } from './api';
import { attachBrowser, browserAttached, detachBrowser, onState, state } from './debug';
import { absolute } from './docs';
import { commandButton, keyIs } from './commands';
import { ask, attempt, copy, debounce, dialog, h, iconButton, menu, MenuItem, menuUnder, resizer, toast } from './dom';
import { hooks } from './lsp';
import { theme } from './prefs';
import { closePage, openPageBeside, Page, renamePage, showPage } from './tabs';
import { $s } from './i18n';

/* eslint-disable @typescript-eslint/no-explicit-any -- the shape depends on each message of Chrome's protocol */
type Json = any;

// ---------- Connection ----------

interface Started { port: number; socket: string; exposed: boolean; version: string }

/** Chrome's protocol for every page of this window, over one connection. */
class Chrome {
  private last = 0;
  private waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  /** By session: each page has its own. */
  readonly pages = new Map<string, (method: string, params: Json) => void>();
  closed = false;

  private constructor(private socket: WebSocket, readonly info: Started, readonly mac: boolean) {
    socket.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id) {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.error) w?.reject(new Error($s(m.error.message))); else w?.resolve(m.result);
      } else if (m.sessionId) this.pages.get(m.sessionId)?.(m.method, m.params);
      else targets(m.method, m.params);
    };
    socket.onclose = () => {
      this.closed = true;
      for (const w of this.waiting.values()) w.reject(new Error('El navegador se ha cerrado'));
      this.waiting.clear();
      views.forEach((v) => v.lost());
    };
  }

  static async open(): Promise<Chrome> {
    const [info, { os }] = await Promise.all([api.startBrowser(window.devicePixelRatio > 1), api.info()]);
    const socket = api.socket(`/ws/browser/${info.socket}`);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('No se puede conectar con el navegador')); });
    const chrome = new Chrome(socket, info, os === 'macos');
    await chrome.send('Target.setDiscoverTargets', { discover: true });
    return chrome;
  }

  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    if (this.closed) return Promise.reject(new Error('El navegador se ha cerrado'));
    const id = ++this.last;
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }
}

let chrome: Promise<Chrome> | null = null;
async function connect(): Promise<Chrome> {
  const c = await (chrome ??= Chrome.open()).catch((e) => { chrome = null; throw e; });
  if (!c.closed) return c;
  chrome = null;
  return connect();
}

const views = new Set<View>();

function targets(method: string, p: Json) {
  if (method === 'Target.targetCreated') {
    const t = p.targetInfo;
    // A link that opens another window.
    const from = t.type === 'page' && t.openerId && [...views].find((v) => v.target === t.openerId);
    if (from && ![...views].some((v) => v.target === t.targetId)) attempt(() => addView().open(t.url, t.targetId));
    return;
  }
  const v = [...views].find((x) => x.target === (p.targetInfo?.targetId ?? p.targetId));
  if (method === 'Target.targetInfoChanged') v?.renamed(p.targetInfo.title, p.targetInfo.url);
  else if (method === 'Target.targetDestroyed' && v) closePage(v);
  else if (method === 'Target.targetCrashed') v?.notice('La página se ha bloqueado.', ['Recargar', () => v.reload()]);
}

// ---------- What runs inside the page ----------

/** The element under a point, also inside shadow trees and frames of the same site. */
const AT = `function at(x, y) {
  let doc = document, e = doc.elementFromPoint(x, y), dx = 0, dy = 0;
  for (let i = 0; e && i < 20; i++) {
    if (e.shadowRoot) { const inner = e.shadowRoot.elementFromPoint(x - dx, y - dy); if (!inner || inner === e) break; e = inner; }
    else if (e.tagName === 'IFRAME') {
      let d = null; try { d = e.contentDocument; } catch {}
      if (!d) break;
      const r = e.getBoundingClientRect(); dx += r.left + e.clientLeft; dy += r.top + e.clientTop;
      const inner = d.elementFromPoint(x - dx, y - dy); if (!inner) break; e = inner;
    } else break;
  }
  return { e, dx, dy };
}`;
const CURSOR = `(x, y) => { ${AT}; const { e } = at(x, y); if (!e) return 'default';
  const c = getComputedStyle(e).cursor; return c !== 'auto' ? c : e.matches('textarea, [contenteditable], input:not([type=button],[type=submit],[type=checkbox],[type=radio],[type=range],[type=color],[type=file],[type=reset],[type=image])') ? 'text' : 'default'; }`;
/** Without a window, Chrome has nowhere to show the list of a \`select\`, so the IDE does. */
const SELECT = `(x, y) => { ${AT}; const { e, dx, dy } = at(x, y); const s = e && e.closest && e.closest('select');
  if (!s || s.disabled || s.multiple || s.size > 1) return null;
  window.__aiIdeSelect = s; const r = s.getBoundingClientRect();
  return { x: r.left + dx, y: r.bottom + dy, index: s.selectedIndex, options: [...s.options].map((o) => ({ text: o.label || o.text, off: o.disabled || (o.parentElement.tagName === 'OPTGROUP' && o.parentElement.disabled), hidden: o.hidden, group: o.parentElement.tagName === 'OPTGROUP' ? o.parentElement.label : '' })) }; }`;
const CHOOSE = `(i) => { const s = window.__aiIdeSelect; delete window.__aiIdeSelect; if (!s) return; s.focus(); if (i === s.selectedIndex) return; s.selectedIndex = i;
  s.dispatchEvent(new Event('input', { bubbles: true, composed: true })); s.dispatchEvent(new Event('change', { bubbles: true })); }`;
const SELECTED = `() => { let d = document, a = d.activeElement; while (a && (a.shadowRoot || a.tagName === 'IFRAME')) { let n = null; try { n = a.shadowRoot || a.contentDocument; } catch {} if (!n || !n.activeElement) break; d = n; a = n.activeElement; }
  if (a && typeof a.selectionStart === 'number') return a.type === 'password' ? '' : a.value.slice(a.selectionStart, a.selectionEnd);
  return String((a ? a.ownerDocument.defaultView : window).getSelection()); }`;
/** Addresses on the same site that the page has loaded, which tell the folder of the project it comes from. */
const LOADED = `() => [...new Set([...[...document.scripts].map((s) => s.src), ...performance.getEntriesByType('resource').map((r) => r.name)]
  .flatMap((u) => { try { const x = new URL(u, location.href); return x.origin === location.origin ? [decodeURIComponent(x.pathname)] : []; } catch { return []; } }))].filter((p) => p !== '/').slice(0, 400)`;

const DEVICES: [string, number, number, boolean][] = [
  ['iPhone SE', 375, 667, true], ['iPhone 16', 393, 852, true], ['Pixel 9', 412, 923, true], ['iPad', 820, 1180, true],
  ['Portátil', 1280, 800, false], ['Escritorio', 1920, 1080, false],
];

/** What people type: `5173`, `localhost:3000/x`, `example.com`. */
export function address(text: string): string {
  const t = text.trim();
  if (!t) throw new Error('Escribe una dirección');
  if (/^\d{2,5}(\/.*)?$/.test(t)) return `http://localhost:${t}`;
  if (/^(https?|file|about|data|blob|chrome):/i.test(t)) return t;
  if (/^(localhost|[\w-]+|\[[0-9a-f:]+\]|\d+(\.\d+){3})(:\d+)?([/?#].*)?$/i.test(t)) return `http://${t}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(t)) return `https://${t}`;
  throw new Error('Esa dirección no es válida');
}

const ERRORS: [RegExp, string][] = [
  [/CONNECTION_REFUSED/, 'No hay nada en marcha en esa dirección. ¿Has arrancado el servidor del front?'],
  [/NAME_NOT_RESOLVED/, 'No se encuentra ese equipo.'], [/INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE/, 'No hay conexión con ese equipo.'],
  [/TIMED_OUT/, 'El servidor no responde.'], [/EMPTY_RESPONSE|CONNECTION_RESET|CONNECTION_CLOSED/, 'El servidor ha cortado la conexión.'],
  [/SSL_PROTOCOL/, 'El servidor no habla https. Prueba con http.'], [/FILE_NOT_FOUND/, 'Ese archivo no existe.'], [/UNSAFE_PORT/, 'Chrome no permite usar ese puerto.'],
];

const lastUrl = () => `ai-ide.browser-url:${project.root}`;
const folderKey = () => `ai-ide.browser-folder:${project.root}`;
let serial = 0;

// ---------- A page ----------

class View implements Page {
  readonly id = `browser:${++serial}`;
  readonly aside = true;
  target = '';
  url = '';
  private title = '';
  private session = '';
  private chrome!: Chrome;
  private frame = '';
  private device: [string, number, number, boolean] | null = null;
  private turned = false;
  private wanted = '';
  private scheme = '';
  /** Pixels on the screen for each one of the page. */
  private scale = 1;
  private shown = '';
  private visible = false;
  private loading = false;
  private dragging: Json = null;
  private entered = false;
  private timer = 0;
  private tools: HTMLIFrameElement | null = null;
  private history: { index: number; entries: { id: number }[] } = { index: 0, entries: [] };

  private canvas = h('canvas', { class: 'web-canvas' });
  // It has the focus while the page is used. A real field is what makes accents and pasting work.
  private keys = h('textarea', { class: 'web-keys', 'aria-label': 'Página web', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  private start = h('div', { class: 'web-start' });
  private stage = h('div', { class: 'web-stage' }, this.canvas, this.keys, this.start);
  private bar = h('div', { class: 'banner', hidden: true });
  private split = h('div', { class: 'web-split' }, this.stage);
  private address = h('input', { class: 'web-address', placeholder: 'Dirección, p. ej. localhost:5173', 'aria-label': 'Dirección', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
  private backButton = iconButton('back', 'Atrás', () => attempt(() => this.travel(-1)));
  private forwardButton = iconButton('forward', 'Adelante', () => attempt(() => this.travel(1)));
  private reloadButton = commandButton('refresh', 'Recargar', 'web-reload', () => attempt(() => (this.loading ? this.send('Page.stopLoading') : this.reload())));
  private sizeButton = h('button', { title: 'Tamaño de la página', onclick: () => this.pickSize() }, 'Ajustar');
  private toolsButton = h('button', { title: 'Herramientas de Chrome: elementos, consola, red… (F12)', 'aria-pressed': 'false', onclick: () => attempt(() => this.toggleTools()) }, 'DevTools');
  private debugButton = iconButton('debug', '', () => attempt(() => this.debug()));
  private more = iconButton('more', 'Más opciones', () => this.showMore());
  readonly el = h('div', { class: 'page web' },
    h('div', { class: 'page-tools' }, this.backButton, this.forwardButton, this.reloadButton,
      h('form', { class: 'web-form', onsubmit: (e: Event) => { e.preventDefault(); attempt(() => this.go(address(this.address.value))); } }, this.address),
      this.debugButton, this.toolsButton, this.sizeButton, this.more),
    this.bar, this.split);

  constructor() {
    this.address.addEventListener('focus', () => this.address.select());
    this.address.addEventListener('keydown', (e) => { if (e.key === 'Escape') { this.address.value = this.shownUrl(); this.keys.focus(); } });
    this.mouse();
    this.keyboard();
    new ResizeObserver(() => this.resized()).observe(this.stage);
    new IntersectionObserver((all) => { this.visible = all.at(-1)!.isIntersecting; this.shown = ''; this.resized(); }).observe(this.stage);
    // Narrow, the tools go below; wide, to the right.
    new ResizeObserver(() => this.split.classList.toggle('wide', this.split.clientWidth > 1000)).observe(this.split);
    this.timer = window.setInterval(() => { if (this.visible && this.session) this.look(); }, 1500);
    this.drawState();
  }

  private send(method: string, params: Json = {}): Promise<Json> { return this.chrome ? this.chrome.send(method, params, this.session) : Promise.reject(new Error('El navegador aún no está listo')); }
  /** For what does not matter if it fails, such as moving the mouse in a page that is closing. */
  private tell(method: string, params: Json = {}) { if (this.session) void this.send(method, params).catch(() => {}); }
  private async run<T>(code: string, ...args: unknown[]): Promise<T | undefined> {
    const r = await this.send('Runtime.evaluate', { expression: `(${code})(${args.map((a) => JSON.stringify(a)).join(',')})`, returnByValue: true, userGesture: true });
    return r.result?.value;
  }

  // ---------- Opening ----------

  async open(url: string, existing = '') {
    this.notice('');
    this.wanted = url;
    if (!url) await this.offer();
    this.chrome = await connect();
    this.target = existing || (await this.chrome.send('Target.createTarget', { url: 'about:blank' })).targetId;
    const { sessionId } = await this.chrome.send('Target.attachToTarget', { targetId: this.target, flatten: true });
    this.session = sessionId;
    this.chrome.pages.set(sessionId, (m, p) => this.event(m, p));
    await Promise.all([this.send('Page.enable'), this.send('Page.setInterceptFileChooserDialog', { enabled: true }), this.send('Emulation.setFocusEmulationEnabled', { enabled: true }), this.send('Input.setInterceptDrags', { enabled: true })]);
    const { userAgent } = await this.chrome.send('Browser.getVersion');
    await this.send('Emulation.setUserAgentOverride', { userAgent: userAgent.replace('Headless', ''), acceptLanguage: navigator.languages.join(',') });
    this.frame = (await this.send('Page.getFrameTree')).frameTree.frame.id;
    this.shown = '';
    this.resized();
    if (this.scheme) this.setScheme(this.scheme);
    if (this.chrome.info.exposed && !sessionStorage.getItem('ai-ide.browser-exposed')) {
      sessionStorage.setItem('ai-ide.browser-exposed', '1');
      toast('Este Linux no deja que Chrome aísle las páginas del resto del sistema. Úsalo solo con tus páginas y con sitios de confianza.');
    }
    if (existing) this.look(); else if (this.wanted) await this.go(this.wanted);
  }

  /** Before the first address: the servers that are running. */
  private async offer() {
    this.start.hidden = false;
    this.start.replaceChildren(h('p', {}, 'Escribe la dirección de tu página, por ejemplo localhost:5173.'));
    this.address.focus();
    const { servers } = await api.browserState();
    if (servers.length) this.start.append(h('p', { class: 'muted' }, 'En marcha en la máquina donde se ejecuta el IDE:'), h('div', { class: 'web-servers' }, ...servers.map((p) => h('button', { onclick: () => attempt(() => this.go(`http://localhost:${p}`)) }, `localhost:${p}`))));
  }

  async go(url: string) {
    this.start.hidden = true;
    this.notice('');
    this.address.value = url;
    this.wanted = url;
    if (!this.session) return; // it goes there when Chrome is ready
    const { errorText } = await this.send('Page.navigate', { url });
    if (!errorText || errorText === 'net::ERR_ABORTED') { this.keys.focus(); return; }
    if (/ERR_CERT_/.test(errorText)) {
      this.notice('El certificado de este sitio no es de confianza, como suele pasar con los de desarrollo.', ['Continuar de todos modos', async () => {
        await this.send('Security.setIgnoreCertificateErrors', { ignore: true });
        await this.go(url);
      }]);
    } else this.notice(ERRORS.find(([r]) => r.test(errorText))?.[1] ?? `No se puede abrir la página (${errorText}).`, ['Reintentar', () => this.go(url)]);
  }

  notice(text: string, action?: [string, () => unknown]) {
    this.bar.hidden = !text;
    this.bar.replaceChildren(text, action ? h('button', { onclick: () => attempt(action[1]) }, action[0]) : '');
  }

  reload(ignoreCache = false) { this.notice(''); return this.send('Page.reload', { ignoreCache }); }
  private async travel(step: number) {
    const e = this.history.entries[this.history.index + step];
    if (e) await this.send('Page.navigateToHistoryEntry', { entryId: e.id });
  }

  private shownUrl() { return this.url === 'about:blank' ? '' : this.url; }
  renamed(title: string, url: string) {
    this.title = title;
    this.url = url;
    if (document.activeElement !== this.address && this.bar.hidden) this.address.value = this.shownUrl();
    if (/^(https?|file):/.test(url)) localStorage.setItem(lastUrl(), url);
    renamePage(this, title || url.replace(/^\w+:\/\//, '') || 'Navegador');
    this.send('Page.getNavigationHistory').then((r) => {
      this.history = { index: r.currentIndex, entries: r.entries };
      this.backButton.disabled = !r.currentIndex;
      this.forwardButton.disabled = r.currentIndex >= r.entries.length - 1;
    }, () => {});
  }

  /** Chrome does not always tell that the title has changed. */
  private look() { this.chrome.send('Target.getTargetInfo', { targetId: this.target }).then(({ targetInfo: t }) => { if (this.session && (t.title !== this.title || t.url !== this.url)) this.renamed(t.title, t.url); }, () => {}); }

  private setLoading(on: boolean) {
    this.loading = on;
    this.el.classList.toggle('loading', on);
    this.reloadButton.title = on ? 'Dejar de cargar' : 'Recargar (F5)';
  }

  private event(method: string, p: Json) {
    switch (method) {
      case 'Page.screencastFrame': void this.draw(p); break;
      case 'Page.frameStartedLoading': if (p.frameId === this.frame) this.setLoading(true); break;
      case 'Page.frameStoppedLoading': if (p.frameId === this.frame) { this.setLoading(false); this.look(); } break;
      // Applications of a single page change the title a moment after the address.
      case 'Page.navigatedWithinDocument': if (p.frameId === this.frame) { this.look(); setTimeout(() => this.look(), 500); } break;
      case 'Page.javascriptDialogOpening': attempt(() => this.pageDialog(p)); break;
      case 'Page.fileChooserOpened': attempt(() => this.pickFile(p)); break;
      case 'Input.dragIntercepted': this.dragging = p.data; this.entered = false; break;
    }
  }

  private async pageDialog(p: Json) {
    const input = p.type === 'prompt' ? h('input', { value: p.defaultPrompt ?? '', 'aria-label': p.message }) : null;
    const leaving = p.type === 'beforeunload';
    const accept = await dialog({
      title: leaving ? '¿Salir de la página?' : 'La página dice', cancel: p.type === 'alert' ? '' : undefined, ok: leaving ? 'Salir' : 'Aceptar',
      body: [h('p', { class: 'web-message' }, leaving ? 'Puede que se pierdan los cambios.' : p.message), input],
    });
    await this.send('Page.handleJavaScriptDialog', { accept: accept || p.type === 'alert', promptText: input?.value }).catch(() => {}); // the developer tools may have answered
    this.keys.focus();
  }

  private pickFile(p: Json) {
    return ask(p.mode === 'selectMultiple' ? 'Elegir archivos para la página' : 'Elegir un archivo para la página', p.mode === 'selectMultiple' ? 'Rutas en el proyecto o absolutas, separadas por ;' : 'Ruta en el proyecto o absoluta', '', async (text) => {
      const files = text.split(p.mode === 'selectMultiple' ? ';' : '\0').map((f) => f.trim()).filter(Boolean).map((f) => (/^(\/|[A-Za-z]:)/.test(f) ? f : joinPath(project.root, f)));
      await this.send('DOM.setFileInputFiles', { files, backendNodeId: p.backendNodeId });
    }, 'Elegir');
  }

  // ---------- Drawing ----------

  /** Size of the page, in its own pixels. */
  private size(): [number, number] {
    if (!this.device) return [Math.max(50, this.stage.clientWidth), Math.max(50, this.stage.clientHeight)];
    const [, w, h] = this.device;
    return this.turned ? [h, w] : [w, h];
  }

  private resized = () => {
    if (!this.session) return;
    if (!this.visible) {
      if (this.shown) this.tell('Page.stopScreencast');
      this.shown = '';
      return;
    }
    const [width, height] = this.size();
    const ratio = window.devicePixelRatio || 1;
    this.scale = this.device ? Math.min(1, this.stage.clientWidth / width, this.stage.clientHeight / height) : 1;
    this.canvas.style.width = `${width * this.scale}px`;
    this.canvas.style.height = `${height * this.scale}px`;
    const now = [width, height, ratio, this.device?.[3], this.scale].join();
    if (now === this.shown) return;
    if (this.shown) this.tell('Page.stopScreencast'); // it does not take another size while running
    this.shown = now;
    const mobile = !!this.device?.[3];
    this.tell('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: ratio, mobile });
    this.tell('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    this.tell('Emulation.setEmitTouchEventsForMouse', { enabled: mobile, configuration: mobile ? 'mobile' : 'desktop' });
    this.expected = [Math.round(width * ratio * this.scale), Math.round(height * ratio * this.scale)];
    this.retries = 3;
    this.record();
  };

  private expected = [0, 0];
  private retries = 0;
  private record() { this.tell('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: this.expected[0], maxHeight: this.expected[1] }); }
  /** The first picture after a change may still have the old size, and a still page sends no more. */
  private checkSize = debounce(150, () => {
    if (!this.shown || !this.retries || (Math.abs(this.canvas.width - this.expected[0]) < 3 && Math.abs(this.canvas.height - this.expected[1]) < 3)) return;
    this.retries--;
    this.tell('Page.stopScreencast');
    this.record();
  });

  private picture = '';
  private drawing = false;
  private async draw(p: Json) {
    // Chrome waits for this to send another, so a slow network skips pictures instead of piling them up.
    this.tell('Page.screencastFrameAck', { sessionId: p.sessionId });
    this.picture = p.data;
    if (this.drawing) return;
    this.drawing = true;
    try {
      while (this.picture) {
        const bytes = Uint8Array.from(atob(this.picture), (c) => c.charCodeAt(0));
        this.picture = '';
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        if (this.canvas.width !== image.width || this.canvas.height !== image.height) Object.assign(this.canvas, { width: image.width, height: image.height });
        this.canvas.getContext('2d', { alpha: false })!.drawImage(image, 0, 0);
        image.close();
      }
      this.checkSize();
    } finally { this.drawing = false; }
  }

  // ---------- Mouse ----------

  private point(e: MouseEvent) {
    const r = this.canvas.getBoundingClientRect();
    return { x: Math.round((e.clientX - r.left) / this.scale), y: Math.round((e.clientY - r.top) / this.scale) };
  }
  private modifiers(e: MouseEvent | KeyboardEvent) {
    // The command key of this computer is that of the one with the browser, whatever each of them is.
    const swap = MAC !== !!this.chrome?.mac;
    const [ctrl, meta] = swap ? [e.metaKey, e.ctrlKey] : [e.ctrlKey, e.metaKey];
    const graph = e.getModifierState('AltGraph');
    return (e.altKey && !graph ? 1 : 0) | (ctrl && !graph ? 2 : 0) | (meta ? 4 : 0) | (e.shiftKey ? 8 : 0);
  }
  /** Stopped at a breakpoint, a page keeps what is done to it and would do it all on resuming. */
  private stopped() { return browserAttached() && state.threads.some((t) => t.dap.browser && t.stopped); }

  /** The page says what is being dragged; from then on the IDE moves it. */
  private drag(type: string, e: MouseEvent) {
    for (const t of this.entered ? [type] : ['dragEnter', type]) this.tell('Input.dispatchDragEvent', { type: t, ...this.point(e), data: this.dragging, modifiers: this.modifiers(e) });
    this.entered = true;
  }

  private mouse() {
    const BUTTONS = ['left', 'middle', 'right', 'back', 'forward'];
    // In order: finding out about a list takes a moment.
    let queue: Promise<unknown> = Promise.resolve();
    const then = (f: () => unknown) => { queue = queue.then(f).catch(() => {}); };
    const send = (type: string, e: MouseEvent, extra: object = {}) => this.tell('Input.dispatchMouseEvent', { type, ...this.point(e), modifiers: this.modifiers(e), buttons: e.buttons, ...extra });

    let swallowed = false;
    this.canvas.addEventListener('mousedown', (e) => {
      e.preventDefault();
      this.keys.focus();
      if (this.stopped() || !this.session) return;
      if (e.button > 2) return void attempt(() => this.travel(e.button === 3 ? -1 : 1));
      const at = this.point(e);
      then(async () => {
        const list = e.button === 0 ? await Promise.race([this.run<Json>(SELECT, at.x, at.y), new Promise((r) => setTimeout(r, 400))]) : null;
        swallowed = !!list;
        if (list) this.showList(list); else send('mousePressed', e, { ...at, button: BUTTONS[e.button], clickCount: e.detail });
      });
      const move = (m: MouseEvent) => { if (m.target !== this.canvas) hover(m); };
      const up = (u: MouseEvent) => {
        if (u.button !== e.button) return;
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        const at = this.point(u);
        then(() => {
          if (this.dragging) this.drag('drop', u);
          this.dragging = null;
          if (!swallowed) send('mouseReleased', u, { ...at, button: BUTTONS[u.button], clickCount: u.detail || e.detail });
        });
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

    let last: MouseEvent | null = null;
    let asked = 0;
    const hover = (e: MouseEvent) => {
      if (this.stopped()) return;
      if (!last) requestAnimationFrame(() => {
        const m = last!;
        last = null;
        const button = m.buttons & 1 ? 'left' : m.buttons & 2 ? 'right' : m.buttons & 4 ? 'middle' : 'none';
        then(() => (this.dragging ? this.drag('dragOver', m) : send('mouseMoved', m, { button })));
        if (m.timeStamp - asked < 100 || m.buttons || !this.session) return;
        asked = m.timeStamp;
        const { x, y } = this.point(m);
        this.run<string>(CURSOR, x, y).then((c) => { if (c) this.canvas.style.cursor = c.replace(/^url\([^)]*\)[^,]*,\s*/, ''); }, () => {});
      });
      last = e;
    };
    this.canvas.addEventListener('mousemove', hover);
    this.canvas.addEventListener('mouseleave', (e) => { if (!e.buttons && !this.stopped()) send('mouseMoved', e, { button: 'none' }); });
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    let wheel: { e: WheelEvent; x: number; y: number } | null = null;
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.stopped()) return;
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? this.size()[1] : 1;
      if (wheel) { wheel.x += e.deltaX * unit; wheel.y += e.deltaY * unit; return; }
      wheel = { e, x: e.deltaX * unit, y: e.deltaY * unit };
      requestAnimationFrame(() => { const w = wheel!; wheel = null; send('mouseWheel', w.e, { deltaX: w.x, deltaY: w.y }); });
    }, { passive: false });
  }

  private showList(list: Json) {
    const r = this.canvas.getBoundingClientRect();
    let group = '';
    const items: (MenuItem | null)[] = [];
    list.options.forEach((o: Json, i: number) => {
      if (o.hidden) return;
      if (o.group !== group) { group = o.group; if (group) items.push({ label: group, disabled: true }); }
      items.push({ label: o.text || ' ', disabled: o.off, checked: i === list.index, run: async () => { await this.run(CHOOSE, i); this.keys.focus(); } });
    });
    menu(r.left + list.x * this.scale, r.top + list.y * this.scale, items);
  }

  // ---------- Keyboard ----------

  private keyboard() {
    const insert = (text: string) => { if (text && !this.stopped()) this.tell('Input.insertText', { text }); };
    this.keys.addEventListener('focus', () => this.stage.classList.add('focused'));
    this.keys.addEventListener('blur', () => this.stage.classList.remove('focused'));
    this.keys.addEventListener('paste', (e) => { e.preventDefault(); insert(e.clipboardData?.getData('text/plain') ?? ''); });
    this.keys.addEventListener('compositionend', (e) => { insert(e.data); this.keys.value = ''; });
    // Keyboards on a screen do not say which key it was.
    this.keys.addEventListener('input', (e) => { if (!(e as InputEvent).isComposing && this.keys.value) insert(this.keys.value); if (!(e as InputEvent).isComposing) this.keys.value = ''; });
    this.keys.addEventListener('keydown', (e) => {
      if (e.isComposing || ['Dead', 'Process', 'Unidentified'].includes(e.key)) return;
      const command = (MAC ? e.metaKey : e.ctrlKey) && !e.altKey;
      const key = e.key.toLowerCase();
      if (command && key === 'v') return; // the paste event brings the text
      e.preventDefault();
      if (keyIs(e, 'web-reload') || keyIs(e, 'web-reload-all')) return attempt(() => this.reload(keyIs(e, 'web-reload-all')));
      if (keyIs(e, 'web-tools')) return attempt(() => this.toggleTools());
      if (keyIs(e, 'web-address')) return this.address.focus();
      if (this.stopped()) return;
      if (command && (key === 'c' || key === 'x')) {
        const text = this.run<string>(SELECTED);
        attempt(async () => { const t = await text; if (t) { await copy(t); this.keys.focus(); } });
      }
      const edit = command ? ({ a: 'selectAll', c: 'copy', x: 'cut', z: e.shiftKey ? 'redo' : 'undo', y: 'redo' } as Record<string, string>)[key] : undefined;
      const typed = e.key.length === 1 && (!(e.ctrlKey || e.metaKey) || e.getModifierState('AltGraph')) ? e.key : e.key === 'Enter' ? '\r' : undefined;
      this.tell('Input.dispatchKeyEvent', { type: typed ? 'keyDown' : 'rawKeyDown', ...this.keyOf(e), text: typed, unmodifiedText: typed, autoRepeat: e.repeat, commands: edit ? [edit] : [] });
    });
    this.keys.addEventListener('keyup', (e) => { if (!e.isComposing && !this.stopped()) this.tell('Input.dispatchKeyEvent', { type: 'keyUp', ...this.keyOf(e) }); });
  }
  private keyOf(e: KeyboardEvent) {
    const swap = MAC !== !!this.chrome?.mac;
    const other: Record<string, [string, string, number]> = { Meta: ['Control', 'Control', 17], Control: ['Meta', 'Meta', 91] };
    const o = swap ? other[e.key] : undefined;
    return { key: o?.[0] ?? e.key, code: o ? `${o[1]}${e.code.endsWith('Right') ? 'Right' : 'Left'}` : e.code, windowsVirtualKeyCode: o?.[2] ?? e.keyCode, location: e.location & 3, isKeypad: e.location === 3, modifiers: this.modifiers(e) };
  }

  // ---------- Buttons ----------

  private pickSize() {
    const use = (d: typeof this.device, turned = false) => () => { this.device = d; this.turned = turned; this.sizeButton.textContent = d ? `${d[0]}${turned ? ' ⟳' : ''}` : 'Ajustar'; this.stage.classList.toggle('device', !!d); this.resized(); };
    menuUnder(this.sizeButton, [
      { label: 'Ajustar al espacio', checked: !this.device, run: use(null) }, null,
      ...DEVICES.map((d) => ({ label: `${d[0]} (${d[1]} × ${d[2]})`, checked: this.device?.[0] === d[0], run: use(d) })),
      { label: 'Otro tamaño…', run: () => ask('Tamaño de la página', 'Ancho × alto, en píxeles', this.size().join(' × '), (t) => {
        const m = /^\s*(\d{2,4})\s*[x×*, ]\s*(\d{2,4})\s*$/i.exec(t);
        if (!m) throw new Error('Escribe por ejemplo 800 × 600');
        use([`${m[1]} × ${m[2]}`, Number(m[1]), Number(m[2]), false])();
      }) }, null,
      { label: 'Girar', disabled: !this.device, run: use(this.device, !this.turned) },
    ]);
  }

  private setScheme(value: string) { this.scheme = value; this.tell('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] }); }

  private showMore() {
    menuUnder(this.more, [
      { label: 'Nueva pestaña', run: () => openBrowser('', true) },
      { label: 'Recargar sin usar la caché', run: () => this.reload(true) }, null,
      { label: 'Tema de la página', sub: () => [['', 'El del sistema'], ['light', 'Claro'], ['dark', 'Oscuro']].map(([v, label]) => ({ label, checked: this.scheme === v, run: () => this.setScheme(v) })) },
      { label: 'Guardar una captura', run: () => this.capture() },
      { label: 'Copiar la dirección', run: () => copy(this.url) },
      { label: 'Borrar los datos de este sitio', run: async () => { await this.send('Storage.clearDataForOrigin', { origin: new URL(this.url).origin, storageTypes: 'all' }); await this.reload(true); } }, null,
      { label: 'Carpeta del código para depurar…', run: () => this.askFolder() },
    ]);
  }

  private async capture() {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    h('a', { href: `data:image/png;base64,${data}`, download: 'captura.png' }).click();
  }

  private toggleTools() {
    if (this.tools) {
      this.tools = null;
      this.split.replaceChildren(this.stage);
      this.toolsButton.setAttribute('aria-pressed', 'false');
      return;
    }
    if (!this.session) return;
    // Preferences of the tools: the page is already on view here, and the colours are the IDE's.
    localStorage.setItem('screencast-enabled', 'false');
    localStorage.setItem('ui-theme', JSON.stringify(theme() === 'dark' ? 'dark' : 'default'));
    const ws = `${location.host}/ws/browser/page/${this.target}`;
    this.tools = h('iframe', { class: 'web-tools', title: 'Herramientas de Chrome', onload: () => this.drawState(), src: `/devtools/${this.chrome.info.version}/inspector.html?${location.protocol === 'https:' ? 'wss' : 'ws'}=${ws}` });
    const share = () => parseFloat(this.split.style.getPropertyValue('--tools') || '50');
    const bar = (axis: 'x' | 'y') => resizer(axis, () => (share() / 100) * (axis === 'x' ? this.split.clientWidth : this.split.clientHeight) * (axis === 'x' ? -1 : 1), (px) => {
      const whole = axis === 'x' ? this.split.clientWidth : this.split.clientHeight;
      this.split.style.setProperty('--tools', `${Math.min(85, Math.max(15, (Math.abs(px) / whole) * 100))}%`);
    }, () => {});
    this.split.append(bar('x'), bar('y'), this.tools);
    this.toolsButton.setAttribute('aria-pressed', 'true');
  }

  // ---------- Debugging ----------

  /** The folder where the page's files are in the project. */
  private async folder(): Promise<string> {
    const chosen = localStorage.getItem(folderKey());
    if (chosen !== null) return absolute(chosen).replace(/\/$/, '');
    return (await api.webRoot((await this.run<string[]>(LOADED)) ?? [])).dir;
  }
  private async askFolder() {
    const now = localStorage.getItem(folderKey()) ?? (await this.folder()).slice(project.root.length + 1);
    await ask('Carpeta del código de la página', 'En el proyecto; vacío para que la busque el IDE', now, (v) => { if (v) localStorage.setItem(folderKey(), v.replace(/^\.?\/|\/$/g, '') || '.'); else localStorage.removeItem(folderKey()); }, 'Usar', undefined, true);
  }

  async debug() {
    if (browserAttached()) return detachBrowser();
    if (!this.shownUrl()) throw new Error('Abre antes la página que quieres depurar');
    if (!(await api.tools()).find((t) => t.id === 'js-debug')?.installed) return toast('Para depurar páginas web falta una herramienta.', 'info', { label: 'Instalar', run: () => hooks.install('js-debug') });
    await attachBrowser(this.chrome.info.port, await this.folder(), this.url);
  }

  /** Debugs a page from its first line. */
  async debugAt(url: string) {
    const { origin } = new URL(url);
    for (let i = 0; i < 100 && !this.url.startsWith(origin); i++) await new Promise((r) => setTimeout(r, 100));
    if (!this.url.startsWith(origin)) return; // it does not load, and says so
    if (browserAttached()) await detachBrowser();
    await this.debug();
    if (browserAttached()) await this.send('Page.reload');
  }

  drawState() {
    const on = browserAttached();
    this.debugButton.setAttribute('aria-pressed', String(on));
    this.debugButton.title = on ? 'Dejar de depurar la página' : 'Depurar la página con los puntos de interrupción del editor';
    this.debugButton.setAttribute('aria-label', this.debugButton.title);
    this.stage.classList.toggle('stopped', this.stopped());
    (this.tools?.contentWindow as Json)?.ideIsDebugging?.(on);
  }

  // ---------- End ----------

  lost() {
    this.session = '';
    const url = this.url;
    if (views.has(this)) this.notice('El navegador se ha cerrado.', ['Volver a abrirlo', () => this.open(this.shownUrl() ? url : '')]);
    if (this.tools) this.toggleTools();
  }

  close() {
    clearInterval(this.timer);
    views.delete(this);
    if (!this.session) return;
    this.chrome.pages.delete(this.session);
    this.session = '';
    void this.chrome.send('Target.closeTarget', { targetId: this.target }).catch(() => {});
  }
}
const MAC = /Mac/.test(navigator.platform);
onState.push(() => views.forEach((v) => v.drawState()));

function addView(): View {
  const v = openPageBeside(`browser:${serial + 1}`, 'Navegador', 'browser', () => new View());
  views.add(v);
  return v;
}

/** Opens an address in the browser of the IDE, in the page there is unless a new one is asked for. */
export async function openBrowser(url = '', fresh = false): Promise<View | null> {
  if (!(await api.browserState()).installed) {
    toast('Falta el navegador. El IDE puede descargar uno solo para él, de unos 130 MB.', 'info', { label: 'Instalar', run: () => hooks.install('chrome') });
    return null;
  }
  const last = [...views].at(-1);
  if (last && !fresh) {
    showPage(last);
    if (url) await last.go(url);
    return last;
  }
  const v = addView();
  await v.open(url || (fresh ? '' : localStorage.getItem(lastUrl()) ?? ''));
  return v;
}

/** The page that was opened last, if there is one. */
export const lastPage = () => [...views].findLast((v) => v.target && v.url && v.url !== 'about:blank') ?? null;

export async function debugInBrowser() {
  const v = await openBrowser();
  if (v?.url && v.url !== 'about:blank' && !browserAttached()) await v.debug();
}
