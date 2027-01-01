// The page a Markdown file makes. Loaded with the first one that is shown.
import DOMPurify from 'dompurify';
import { Marked, type Tokens } from 'marked';
import * as monaco from 'monaco-editor';
import { basename, dirname } from './api';
import { openBrowser } from './browser';
import { absolute, Doc, loadDoc } from './docs';
import { attempt, h } from './dom';
import { openUri } from './tabs';
import { desktop } from './windows';

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const marked = new Marked({
  gfm: true,
  renderer: { code: ({ text, lang }) => `<pre data-lang="${escape(lang?.match(/^[^\s{,]+/)?.[0] ?? '')}"><code>${escape(text)}</code></pre>\n` },
});

/** Where each part of the text begins, and the parts. */
function parts(text: string) {
  let line = 1;
  const head = /^---\n[\s\S]*?\n(---|\.\.\.)(\n|$)/.exec(text)?.[0] ?? '';
  const tokens = marked.lexer(text.slice(head.length));
  const list = tokens.map((token) => ({ token, line: 0 }));
  if (head) list.unshift({ token: { type: 'code', raw: head, lang: 'yaml', text: head.split('\n').slice(1).join('\n').replace(/\n?(---|\.\.\.)\n?$/, '') } as Tokens.Code, line: 0 });
  for (const p of list) {
    p.line = line;
    line += p.token.raw.split('\n').length - 1;
  }
  return list;
}

/** Names headings as GitHub does, so that links to them work. */
function slugger() {
  const seen = new Map<string, number>();
  return (title: string) => {
    const base = title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replaceAll(' ', '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
}
const plain = (html: string) => new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';

const PREFIX = 'user-content-'; // identifiers in the text must not be taken for those of the IDE
export function page(text: string): DocumentFragment {
  const html = parts(text).map(({ token, line }) => (token.type === 'space' ? '' : `<span data-line="${line}"></span>${marked.parser([token], marked.defaults)}`)).join('');
  // A file may come from anyone: nothing in it can run, nor pass for part of the IDE.
  const made = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true, SANITIZE_NAMED_PROPS: true, FORBID_ATTR: ['class', 'style'], FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'dialog'],
  }) as DocumentFragment;
  const slug = slugger();
  for (const x of made.querySelectorAll('h1, h2, h3, h4, h5, h6')) if (!x.id) x.id = PREFIX + slug(x.textContent ?? '');
  for (const x of made.querySelectorAll('input')) x.disabled = true;
  return made;
}

/** The line of a heading, by the name links give it. */
function headingLine(text: string, name: string) {
  const slug = slugger();
  return parts(text).find(({ token }) => token.type === 'heading' && slug(plain(marked.parser([token], marked.defaults))) === name)?.line;
}

const isWeb = (href: string) => /^([a-z][a-z\d+.-]+:|\/\/)/i.test(href);
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
/** The file a link in a document leads to, with its whole path. */
function target(doc: Doc, href: string) {
  const path = decode(href.replace(/[?#].*$/, ''));
  const from = doc.external ? doc.path : absolute(doc.path);
  const whole = path.startsWith('/') && !doc.external ? absolute(path.slice(1)) : path.startsWith('/') ? path : `${dirname(from)}/${path}`;
  const out: string[] = [];
  for (const s of whole.split('/')) { if (s === '..') { if (out.length > 1) out.pop(); } else if (s !== '.' && (s || !out.length)) out.push(s); }
  return out.join('/');
}
function imageUrl(doc: Doc, src: string) {
  if (isWeb(src)) return src;
  const path = target(doc, src);
  return `/api/image?${new URLSearchParams({ root: dirname(path) || '/', path: basename(path) })}`;
}

const languageId = (name: string) => {
  const n = name.toLowerCase();
  return n && monaco.languages.getLanguages().find((l) => l.id === n || l.extensions?.includes(`.${n}`) || l.aliases?.some((a) => a.toLowerCase() === n))?.id;
};
const coloured = new Map<string, string>();
export async function colour(pre: HTMLElement) {
  const id = languageId(pre.dataset.lang ?? '');
  const code = pre.firstElementChild;
  if (!id || !code) return;
  const text = code.textContent!;
  const key = `${id}\n${text}`;
  let html = coloured.get(key);
  if (html === undefined) {
    // What is copied from it has to have spaces as they are written.
    html = (await monaco.editor.colorize(text, id, {})).replace(/&#160;|&nbsp;|\u00a0/g, ' ');
    if (coloured.size > 300) coloured.clear();
    coloured.set(key, html);
  }
  code.innerHTML = html;
}

export class Preview {
  private article = h('article', { class: 'md' });
  readonly el = h('div', { class: 'md-view', tabindex: '0', 'aria-label': 'Vista previa' }, this.article);
  private doc: Doc | null = null;
  private listening?: monaco.IDisposable;
  private timer = 0;
  private cost = 0;
  private places: { line: number; y: number }[] | null = null;
  /** The side being moved by the user; the other follows. */
  private leads: 'text' | 'page' | '' = '';
  private rest = 0;
  private together = false;

  constructor(private editor: monaco.editor.IStandaloneCodeEditor) {
    new ResizeObserver(() => { this.places = null; if (this.together && this.leads !== 'page') this.follow(); }).observe(this.article);
    this.el.addEventListener('scroll', () => { if (this.together && this.lead('page')) this.moveText(this.line()); });
    editor.onDidScrollChange((e) => { if (e.scrollTopChanged && this.together && this.lead('text')) this.follow(); });
    this.el.addEventListener('click', (e) => this.click(e));
    this.el.addEventListener('auxclick', (e) => { if (e.button === 1) this.click(e); });
  }

  /** `together`: the text is on view too. */
  show(doc: Doc | null, together = false, line?: number) {
    this.together = together;
    if (doc !== this.doc) {
      this.listening?.dispose();
      clearTimeout(this.timer);
      this.doc = doc;
      this.article.replaceChildren();
      if (doc) {
        this.listening = doc.model.onDidChangeContent(() => {
          clearTimeout(this.timer);
          this.timer = window.setTimeout(() => this.draw(), Math.max(80, this.cost * 3));
        });
        this.draw();
      }
    }
    if (doc && line !== undefined) this.go(line); else if (together) this.follow();
  }

  private draw() {
    const doc = this.doc!;
    const start = performance.now();
    const made = page(doc.model.getValue(monaco.editor.EndOfLinePreference.LF));
    // Those already loaded stay, so that they do not blink with every key.
    const old = new Map([...this.article.querySelectorAll('img')].map((i) => [i.getAttribute('src'), i]));
    for (const i of made.querySelectorAll('img')) {
      const src = imageUrl(doc, i.getAttribute('src') ?? '');
      i.setAttribute('src', src);
      const same = old.get(src);
      if (same && !i.closest('picture') && i.attributes.length === same.attributes.length && [...i.attributes].every((a) => same.getAttribute(a.name) === a.value)) { old.delete(src); i.replaceWith(same); }
    }
    for (const s of made.querySelectorAll('source[srcset]')) s.setAttribute('srcset', s.getAttribute('srcset')!.split(/,\s+/).map((c) => c.trim().replace(/^\S+/, (u) => imageUrl(doc, u))).join(', '));
    const code = [...made.querySelectorAll<HTMLElement>('pre[data-lang]')];
    const open = [...this.article.querySelectorAll('details')].map((d) => d.open);
    made.querySelectorAll('details').forEach((d, i) => { if (i in open) d.open = open[i]; });
    this.article.replaceChildren(made);
    for (const p of code) void colour(p).catch(() => {});
    this.places = null;
    this.cost = performance.now() - start;
  }

  // ---------- Keeping both sides at the same place ----------

  private lead(side: 'text' | 'page') {
    if (this.leads && this.leads !== side) return false;
    this.leads = side;
    clearTimeout(this.rest);
    this.rest = window.setTimeout(() => { this.leads = ''; }, 150);
    return true;
  }

  private map() {
    if (this.places) return this.places;
    const top = this.el.getBoundingClientRect().top - this.el.scrollTop;
    const list = [{ line: 1, y: 0 }];
    for (const m of this.article.querySelectorAll<HTMLElement>('span[data-line]')) {
      const at = { line: Number(m.dataset.line), y: m.getBoundingClientRect().top - top };
      if (m.offsetParent && at.line > list.at(-1)!.line && at.y >= list.at(-1)!.y) list.push(at);
    }
    list.push({ line: Math.max(this.doc?.model.getLineCount() ?? 1, list.at(-1)!.line) + 1, y: Math.max(this.el.scrollHeight, list.at(-1)!.y) });
    return (this.places = list);
  }
  private convert(value: number, from: 'line' | 'y', to: 'line' | 'y') {
    const list = this.map();
    let i = list.findIndex((p) => p[from] > value) - 1;
    if (i < 0) i = value <= list[0][from] ? 0 : list.length - 2;
    const [a, b] = [list[i], list[i + 1]];
    return a[to] + (b[to] - a[to]) * Math.min(1, Math.max(0, (value - a[from]) / (b[from] - a[from] || 1)));
  }
  /** The line at the top of the page, with decimals. */
  line() { return this.convert(this.el.scrollTop, 'y', 'line'); }
  go(line: number) { this.el.scrollTop = line <= 1 ? 0 : this.convert(line, 'line', 'y'); }

  private follow() {
    const e = this.editor;
    const top = e.getScrollTop();
    this.lead('text');
    if (top > 0 && top >= e.getScrollHeight() - e.getLayoutInfo().height - 1) this.el.scrollTop = this.el.scrollHeight;
    else this.go(topLine(e));
  }
  private moveText(line: number) {
    const end = this.el.scrollTop >= this.el.scrollHeight - this.el.clientHeight - 1;
    if (end && this.el.scrollTop > 0) this.editor.setScrollTop(this.editor.getScrollHeight()); else toLine(this.editor, line);
  }

  // ---------- Links ----------

  private click(e: MouseEvent) {
    const a = (e.target as Element).closest?.('a[href]');
    const doc = this.doc;
    if (!a || !doc) return;
    e.preventDefault(); // it would take the IDE elsewhere
    const href = a.getAttribute('href')!;
    if (isWeb(href)) {
      if (desktop() && !href.startsWith('mailto:')) attempt(() => openBrowser(href.replace(/^\/\//, 'https://')));
      else window.open(href, '_blank', 'noopener');
      return;
    }
    const name = decode(/#(.*)$/.exec(href)?.[1] ?? '');
    if (href.startsWith('#')) {
      const to = [...this.article.querySelectorAll('[id], [name]')].find((x) => [x.id, x.getAttribute('name')].some((n) => n === PREFIX + name || n === PREFIX + name.toLowerCase()));
      if (to) to.scrollIntoView(); else if (!name || name === 'top') this.el.scrollTop = 0;
      return;
    }
    attempt(async () => {
      const uri = monaco.Uri.file(target(doc, href)).toString();
      const to = await loadDoc(uri);
      const line = Number(/^L(\d+)/.exec(name)?.[1]) || (name && to.model.getLanguageId() === 'markdown' ? headingLine(to.model.getValue(monaco.editor.EndOfLinePreference.LF), name.toLowerCase()) : 0);
      await openUri(uri, line ? new monaco.Range(line, 1, line, 1) : undefined);
    });
  }
}

/** The first line on view, with decimals. */
export function topLine(e: monaco.editor.IStandaloneCodeEditor) {
  const top = e.getScrollTop();
  const line = e.getVisibleRanges()[0]?.startLineNumber ?? 1;
  const [a, b] = [e.getTopForLineNumber(line), e.getTopForLineNumber(line + 1)];
  return line + Math.min(1, Math.max(0, (top - a) / (b - a || 1)));
}
export function toLine(e: monaco.editor.IStandaloneCodeEditor, line: number) {
  const whole = Math.floor(line);
  const [a, b] = [e.getTopForLineNumber(whole), e.getTopForLineNumber(whole + 1)];
  e.setScrollTop(line <= 1 ? 0 : a + (b - a) * (line - whole), monaco.editor.ScrollType.Immediate);
}
