import * as monaco from 'monaco-editor';
import { api, basename, Entry, Library } from './api';
import { normal, schemes } from './docs';
import { clientFor } from './lsp';
import { $s } from './i18n';

/*
 * Libraries appear in the project tree under paths that no real file can have:
 *   @libs                     the list of groups
 *   @libs/<group>             its libraries
 *   @dir:<folder>             a folder outside the project
 *   @zip:<archive>!/<path>    a folder inside a .jar or .zip
 */
export const ROOT: Entry = { name: 'Bibliotecas externas', path: '@libs', dir: true };
export const isLibrary = (path: string) => path.startsWith('@');

let all: Library[] | null = null;
export const forgetLibraries = () => { all = null; };

const zipUri = (archive: string, path: string) => monaco.Uri.from({ scheme: 'zip', path: `/${path}`, query: archive }).toString();
schemes.zip = async (raw) => {
  const u = monaco.Uri.parse(raw);
  const path = u.path.slice(1);
  return { content: await api.archiveFile(u.query, path), name: path, language: path.endsWith('.class') ? 'java' : undefined };
};

async function load(): Promise<Library[]> {
  const found = (await api.libraries()).map((l) => ({ ...l, group: $s(l.group), name: $s(l.name) }));
  const java = await Promise.race([clientFor('java').catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
  if (java) {
    try {
      // Maven and Gradle dependencies, as the language server resolved them.
      const jars = new Set<string>();
      for (const p of await java.run<string[]>('java.project.getAll')) {
        const c = await java.run<{ classpaths: string[] }>('java.project.getClasspaths', p, JSON.stringify({ scope: 'test' }));
        c.classpaths.filter((j) => j.endsWith('.jar')).forEach((j) => jars.add(j));
      }
      const list = [...jars];
      const sources = await api.sources(list);
      list.forEach((j, i) => found.push({ group: 'Java', name: basename(j.replaceAll('\\', '/')), path: sources[i], archive: true }));
    } catch { /* still importing; the refresh button tries again */ }
  }
  return found;
}

export async function listLibrary(path: string): Promise<Entry[]> {
  if (path === '@libs') {
    all = await load();
    return [...new Set(all.map((l) => l.group))].map((g) => ({ name: g, path: `@libs/${g}`, dir: true }));
  }
  if (path.startsWith('@libs/')) {
    all ??= await load();
    return all.filter((l) => l.group === path.slice(6)).map((l) => ({ name: l.name, path: l.archive ? `@zip:${l.path}!/` : `@dir:${l.path}`, dir: true }));
  }
  if (path.startsWith('@dir:')) {
    const base = path.slice(5);
    return (await api.tree('', base)).filter((e) => e.name !== '__pycache__').map((e) => ({ ...e, path: `@dir:${base}/${e.name}` }));
  }
  const [archive, inner] = path.slice(5).split('!/');
  return (await api.archive(archive, inner)).map((e) => ({ ...e, path: `@zip:${archive}!/${e.path}` }));
}

export function libraryUri(path: string): string {
  if (path.startsWith('@dir:')) return monaco.Uri.file(path.slice(5)).toString();
  const [archive, inner] = path.slice(5).split('!/');
  return normal(zipUri(archive, inner));
}
