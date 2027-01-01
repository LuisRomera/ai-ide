import { readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import { translations } from './i18n/plugin';

/** Compresses once here, as hard as possible, instead of on every request. */
const gzip: Plugin = {
  name: 'gzip',
  apply: 'build',
  closeBundle() {
    const dir = 'dist/assets';
    for (const f of readdirSync(dir)) {
      if (!/\.(js|css|ttf|svg)$/.test(f)) continue;
      writeFileSync(`${dir}/${f}.gz`, gzipSync(readFileSync(`${dir}/${f}`), { level: 9 }));
      unlinkSync(`${dir}/${f}`);
    }
  },
};

// `npm run dev` proxies to a running `ai-ide serve`; sign in there first.
const target = process.env.AI_IDE_URL ?? 'http://127.0.0.1:7117';

export default defineConfig({
  plugins: [translations(), gzip],
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
  worker: { format: 'es' },
  server: { proxy: { '/api': target, '/login': target, '/ws': { target, ws: true } } },
});
