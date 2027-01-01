import { basename, dirname, joinPath, project } from './api';
import { dialog, fileIcon, h } from './dom';
import { language } from './i18n';

interface Kind { name: string; /** With a dot, an extension; without it, the whole name of the file. */ file: string; text?: (n: Names) => string }
interface Names { /** Without folders or extension. */ stem: string; /** As a type: `mi-lista` is `MiLista`. */ type: string; /** Of the folder, for Java and Kotlin. */ pack: string; dir: string }

const k = (name: string, file: string, text?: (n: Names) => string): Kind => ({ name, file, text });
const html = (n: Names) => `<!doctype html>\n<html lang="${language}">\n<head>\n  <meta charset="utf-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1">\n  <title>${n.stem}</title>\n</head>\n<body>\n\n</body>\n</html>\n`;
const jvm = (what: string) => (n: Names) => `${n.pack ? `package ${n.pack};\n\n` : ''}public ${what} ${n.type} {\n\n}\n`;
const kotlin = (n: Names) => (n.pack ? `package ${n.pack}\n\n` : '');
const component = (n: Names) => `export default function ${n.type}() {\n  return (\n    <div>\n\n    </div>\n  );\n}\n`;
const openapi = (n: Names) => `openapi: 3.1.1
info:
  title: ${n.stem}
  version: 1.0.0
servers:
  - url: http://localhost:8080
paths:
  /ping:
    get:
      summary: Ping
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Pong'
components:
  schemas:
    Pong:
      type: object
      required: [ok]
      properties:
        ok:
          type: boolean
`;
const space = (n: Names) => n.type || 'App';

const GROUPS: [string, Kind[]][] = [
  ['Frecuentes', [
    k('Python', '.py'), k('JavaScript', '.js'), k('TypeScript', '.ts'), k('Clase de Java', '.java', jvm('class')),
    k('HTML', '.html', html), k('CSS', '.css'), k('JSON', '.json', () => '{\n\n}\n'), k('CSV', '.csv'), k('Markdown', '.md', (n) => `# ${n.stem}\n`),
    k('YAML', '.yaml'), k('XML', '.xml', () => '<?xml version="1.0" encoding="UTF-8"?>\n'), k('SQL', '.sql'), k('Texto', '.txt'), k('Script de shell', '.sh', () => '#!/usr/bin/env bash\nset -euo pipefail\n\n'),
  ]],
  ['Web', [
    k('React (TSX)', '.tsx', component), k('React (JSX)', '.jsx', component),
    k('Vue', '.vue', () => '<script setup lang="ts">\n\n</script>\n\n<template>\n\n</template>\n\n<style scoped>\n\n</style>\n'),
    k('Svelte', '.svelte', () => '<script lang="ts">\n\n</script>\n\n<style>\n\n</style>\n'), k('Astro', '.astro', () => '---\n\n---\n\n'),
    k('SCSS', '.scss'), k('Less', '.less'), k('Módulo de JavaScript', '.mjs'), k('Tipos de TypeScript', '.d.ts'), k('GraphQL', '.graphql'), k('OpenAPI', '.yaml', openapi),
    k('Imagen SVG', '.svg', () => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">\n\n</svg>\n'),
  ]],
  ['Java, Kotlin y .NET', [
    k('Interfaz de Java', '.java', jvm('interface')), k('Enumeración de Java', '.java', jvm('enum')),
    k('Registro de Java', '.java', (n) => `${n.pack ? `package ${n.pack};\n\n` : ''}public record ${n.type}() {\n\n}\n`), k('Anotación de Java', '.java', jvm('@interface')),
    k('Kotlin', '.kt', kotlin), k('Clase de Kotlin', '.kt', (n) => `${kotlin(n)}class ${n.type} {\n\n}\n`), k('Script de Kotlin', '.kts'),
    k('Reglas de Drools', '.drl', (n) => `package ${(/(?:^|\/)resources\/(.+)$/.exec(n.dir)?.[1] ?? n.pack.replaceAll('.', '/')).replace(/[^\w/]/g, '').split('/').filter(Boolean).join('.') || 'rules'};\n\nrule "${n.stem}"\n  when\n\n  then\n\nend\n`),
    k('Groovy', '.groovy'), k('Scala', '.scala'), k('Clase de C#', '.cs', (n) => `namespace ${space({ ...n, type: typeName(basename(n.dir) || project.name) })};\n\npublic class ${n.type}\n{\n\n}\n`), k('F#', '.fs'),
    k('Propiedades', '.properties'),
  ]],
  ['Otros lenguajes', [
    k('C', '.c'), k('Cabecera de C', '.h', (n) => { const g = `${n.stem.toUpperCase().replace(/\W/g, '_')}_H`; return `#ifndef ${g}\n#define ${g}\n\n#endif\n`; }), k('C++', '.cpp'), k('Cabecera de C++', '.hpp', () => '#pragma once\n\n'),
    k('Rust', '.rs'), k('Go', '.go', (n) => `package ${(basename(n.dir) || 'main').replace(/\W/g, '').toLowerCase() || 'main'}\n`), k('PHP', '.php', () => '<?php\n\n'), k('Ruby', '.rb'), k('Swift', '.swift'), k('Dart', '.dart'),
    k('Lua', '.lua'), k('Perl', '.pl'), k('R', '.r'), k('Julia', '.jl'), k('Elixir', '.ex'), k('Haskell', '.hs'), k('Zig', '.zig'),
    k('PowerShell', '.ps1'), k('Archivo por lotes', '.bat', () => '@echo off\n'),
    k('Cuaderno de Jupyter', '.ipynb', () => '{\n "cells": [],\n "metadata": {},\n "nbformat": 4,\n "nbformat_minor": 5\n}\n'),
  ]],
  ['Datos y configuración', [
    k('TOML', '.toml'), k('INI', '.ini'), k('TSV', '.tsv'), k('JSON Lines', '.jsonl'), k('Protocol Buffers', '.proto', () => 'syntax = "proto3";\n\n'), k('Terraform', '.tf'), k('Registro', '.log'),
    k('.env', '.env'), k('.gitignore', '.gitignore'), k('.editorconfig', '.editorconfig', () => 'root = true\n\n[*]\ncharset = utf-8\nend_of_line = lf\ninsert_final_newline = true\n'),
    k('Dockerfile', 'Dockerfile'), k('Docker Compose', 'compose.yaml', () => 'services:\n'), k('Makefile', 'Makefile'), k('README', 'README.md', () => `# ${project.name}\n`),
    k('package.json', 'package.json', () => `${JSON.stringify({ name: project.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'), version: '0.1.0', private: true, type: 'module', scripts: {} }, null, 2)}\n`),
    k('tsconfig.json', 'tsconfig.json', () => `${JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, skipLibCheck: true }, include: ['src'] }, null, 2)}\n`),
    k('requirements.txt', 'requirements.txt'), k('pyproject.toml', 'pyproject.toml', () => `[project]\nname = "${project.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}"\nversion = "0.1.0"\nrequires-python = ">=3.10"\ndependencies = []\n`),
  ]],
];
const ANY: Kind = { name: 'Cualquier archivo', file: '' };
const KINDS = [...GROUPS.flatMap(([, kinds]) => kinds), ANY];
/** Those that are the whole name, like `.env` or `Makefile`. */
const whole = (kind: Kind) => !!kind.file && (!kind.file.startsWith('.') || kind.name === kind.file);

const typeName = (s: string) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('').replace(/^(?=\d)/, '_');
/** `src/main/java/com/x` is `com.x`. */
function packageOf(dir: string) {
  const at = /(?:^|\/)(?:src\/\w+\/(?:java|kotlin)|src)(?:\/|$)/.exec(dir);
  return at ? dir.slice(at.index + at[0].length).replaceAll('/', '.') : '';
}

/** The name a file will have: what was written, with the extension of its kind if it has none. */
function fullName(written: string, kind: Kind) {
  if (whole(kind)) return written || kind.file;
  if (!written || !kind.file || written.toLowerCase().endsWith(kind.file)) return written;
  return written + kind.file;
}

/** Asks for the kind and the name of a new file, and gives its text to start from. */
export function askNewFile(dir: string, create: (name: string, content: string) => Promise<unknown>) {
  let kind = KINDS.find((x) => x.name === localStorage.getItem('ai-ide.new-file')) ?? KINDS[0];
  if (whole(kind)) kind = KINDS[0];
  const name = h('input', { 'aria-label': 'Nombre', spellcheck: 'false', autocomplete: 'off', placeholder: 'Nombre; con / crea también las carpetas' });
  const result = h('p', { class: 'muted' });
  const buttons = new Map<Kind, HTMLButtonElement>();
  const written = () => name.value.trim().replaceAll('\\', '/').replace(/^\/+/, '');
  const show = (scroll = false) => {
    for (const [x, b] of buttons) b.setAttribute('aria-pressed', String(x === kind));
    if (scroll) buttons.get(kind)!.scrollIntoView({ block: 'nearest' });
    const full = fullName(written(), kind);
    result.textContent = full ? `Se crea ${joinPath(dir, full)}` : kind === ANY ? 'Escribe el nombre con la extensión que quieras' : `Se crea en ${dir || 'la carpeta del proyecto'}`;
  };
  const choose = (x: Kind, scroll = false) => {
    const had = whole(kind) && name.value === kind.file;
    kind = x;
    if (whole(x) && (!name.value || had)) name.value = x.file;
    else if (had) name.value = '';
    show(scroll);
  };
  const button = (x: Kind) => {
    const b = h('button', { type: 'button', ondblclick: () => b.closest('form')!.requestSubmit(), onclick: () => { choose(x); name.focus(); } }, fileIcon(x.file.startsWith('.') && !whole(x) ? `x${x.file}` : x.file || 'x'),
      h('span', { class: 'name' }, x.name), x.file && !whole(x) ? h('span', { class: 'dir' }, x.file) : null);
    buttons.set(x, b);
    return b;
  };
  name.addEventListener('input', () => {
    // Writing an extension chooses its kind; one that is not in the list is any file.
    const base = basename(written());
    const at = base.lastIndexOf('.');
    const exact = KINDS.find((x) => whole(x) && x.file === base);
    const same = kind.file && !whole(kind) && base.endsWith(kind.file);
    if (exact) kind = exact;
    else if (at >= 0 && !same && at < base.length - 1) kind = KINDS.find((x) => !whole(x) && x.file && base.length > x.file.length && base.endsWith(x.file)) ?? (KINDS.some((x) => x.file.startsWith(base.slice(at))) ? kind : ANY);
    else if (whole(kind)) kind = KINDS[0];
    show(true);
  });
  name.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    choose(KINDS[(KINDS.indexOf(kind) + step + KINDS.length) % KINDS.length], true);
  });
  const done = dialog({
    title: 'Nuevo archivo', ok: 'Crear', size: 'kinds',
    body: [name, h('div', { class: 'kinds-list' },
      ...GROUPS.flatMap(([title, kinds]) => [h('h3', {}, title), h('div', { class: 'kinds-grid' }, ...kinds.map(button))])),
      h('div', { class: 'kinds-grid' }, button(ANY)), result],
    submit: async () => {
      const full = fullName(written(), kind);
      if (!full || full.endsWith('/')) throw new Error('Escribe el nombre del archivo');
      const folder = joinPath(dir, dirname(full));
      const stem = basename(full).replace(/(?!^)\.(d\.ts|[^.]+)$/, '');
      // Java wants the class to be called like its file.
      const type = /\.java$/.test(full) ? stem : typeName(stem);
      await create(full, kind.text?.({ stem, type, pack: packageOf(folder), dir: folder }) ?? '');
      localStorage.setItem('ai-ide.new-file', kind.name);
    },
  });
  show(true);
  return done;
}
