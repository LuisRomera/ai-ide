import patterns from '../i18n/server.json';

/** The language of the interface. The source is in Spanish, and `i18n/plugin.ts` puts the calls to `$t` while building. */
export const LANGUAGES = { es: 'Español', en: 'English', fr: 'Français', de: 'Deutsch', pt: 'Português' };
export type Language = keyof typeof LANGUAGES;

const saved: { language?: string } | null = (() => { try { return JSON.parse(localStorage.getItem('ai-ide.prefs') ?? 'null'); } catch { return null; } })();
/** What the user has chosen. Whoever had settings from before there were languages keeps Spanish. */
export const chosen = saved ? saved.language ?? 'es' : 'auto';

function detect(): Language {
  for (const l of navigator.languages) {
    const short = l.slice(0, 2).toLowerCase();
    if (short in LANGUAGES) return short as Language;
    if (['ca', 'gl', 'eu'].includes(short)) return 'es';
  }
  return 'en';
}
export const language: Language = chosen in LANGUAGES ? chosen as Language : detect();
/** For dates and numbers, with the country of the browser when it is known. */
export const locale = navigator.languages.find((l) => l.slice(0, 2) === language) ?? language;

const files: Record<string, () => Promise<{ default: Record<string, string> }>> = {
  en: () => import('../i18n/en.json'), fr: () => import('../i18n/fr.json'), de: () => import('../i18n/de.json'), pt: () => import('../i18n/pt.json'),
};
let texts: Record<string, string> | null = null;
export async function loadLanguage() {
  document.documentElement.lang = language;
  if (language !== 'es') texts = (await files[language]()).default;
}

const fill = (text: string, values: unknown[]) => text.replace(/\{(\d)\}/g, (hole, n) => (n in values ? String(values[n]) : hole));

/** A text of the interface. */
export function $t(key: string, ...values: unknown[]): string {
  const text = texts ? texts[key] ?? key : key;
  return fill(text.replace(/@services$/, ''), values);
}

let known: [RegExp, string][] | null = null;
/** A text that has come from the server, which only speaks Spanish. What is not known stays as it is. */
export function $s(text: string): string {
  if (!texts || !text) return text;
  // `code|text` is an error that says its kind.
  const code = /^[a-z][a-z-]*\|/.exec(text)?.[0] ?? '';
  const said = text.slice(code.length);
  if (Object.hasOwn(texts, said)) return code + texts[said];
  known ??= (patterns as string[]).map((p) => [new RegExp(`^${p.split(/\{\d\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([^]*?)')}$`), p]);
  for (const [like, key] of known) {
    const m = like.exec(said);
    if (m) return code + fill(texts[key] ?? key, m.slice(1));
  }
  return text;
}
