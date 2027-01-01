import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { Plugin } from 'vite';

// The source is written in Spanish, with no keys or calls of any kind. While building, every text that
// is in the catalogue becomes `$t('text {0}', value)`, which finds its translation when it runs.

export const LANGUAGES = ['en', 'fr', 'de', 'pt'];
const catalogue = (language: string): Record<string, string> => JSON.parse(readFileSync(new URL(`./${language}.json`, import.meta.url), 'utf8'));

/** A text as the catalogue has it: what goes inside `${}` becomes a number. */
function keyOf(n: ts.Node): string | null {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  return ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map((x, i) => `{${i}}${x.literal.text}`).join('') : null;
}

/** Whether a literal is a text, and not a part of the language or the name of something. */
function isText(n: ts.Node, key: string, english: string): boolean {
  const up = n.parent;
  if (ts.isTaggedTemplateExpression(up) || (ts.isPropertyAssignment(up) && up.name === n) || ts.isElementAccessExpression(up) || ts.isExpressionStatement(up)) return false;
  // A lone lowercase word that is also English is usually a name for the program, unless it is being counted.
  if (/^[a-z]+$/.test(key) && (english.toLowerCase() === key || key === 'red')) return ts.isCallExpression(up) && up.expression.getText() === 'plural';
  return true;
}

export function translate(code: string, file: string, known: Record<string, string>, found?: (key: string, n: ts.Node) => void): string {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  let used = false;
  // A word that means something else among messages and topics has its own translation.
  const named = (key: string) => (/\/services\//.test(file) && `${key}@services` in known ? `${key}@services` : key);
  const text = (n: ts.Node): string => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isTypeNode(n)) return n.getFullText();
    const key = keyOf(n);
    if (key !== null && named(key) in known && isText(n, key, known[key] ?? '')) {
      used = true;
      found?.(key, n);
      const values = ts.isTemplateExpression(n) ? n.templateSpans.map((x) => `, ${text(x.expression)}`) : [];
      return `${code.slice(n.getFullStart(), n.getStart())} $t(${JSON.stringify(named(key))}${values.join('')})`;
    }
    let out = '', at = n.getFullStart();
    ts.forEachChild(n, (child) => {
      out += code.slice(at, child.getFullStart()) + text(child);
      at = child.getEnd();
    });
    return out + code.slice(at, n.getEnd());
  };
  const out = text(source);
  return used ? `import { $t } from '/src/i18n';${out}` : code;
}

export function translations(): Plugin {
  let known = catalogue(LANGUAGES[0]);
  return {
    name: 'translations',
    enforce: 'pre',
    buildStart() {
      known = catalogue(LANGUAGES[0]);
      // A forgotten text or value would only be noticed by whoever uses that language.
      const holes = (x: string) => (x.match(/\{(\d|key|file|dir|name|out)\}/g) ?? []).sort().join();
      for (const language of LANGUAGES) {
        const texts = catalogue(language);
        for (const key of Object.keys(known)) if (!texts[key] || holes(key) !== holes(texts[key])) this.error(`${language}.json: «${key}»`);
      }
    },
    transform(code, id) {
      if (!/\/src\/.*\.ts$/.test(id) || id.endsWith('/src/i18n.ts')) return null;
      return { code: translate(code, id, known), map: null };
    },
  };
}
