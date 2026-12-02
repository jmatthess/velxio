/**
 * Build dist/examples-index.json: id, title, category, board and description
 * of every gallery example in frontend/src/data/examples.ts, for the Velxio
 * activity-bar view. The examples themselves stay in the webview bundle
 * (loadExample needs the stores); this only lists them.
 *
 * Honours VELXIO_FRONTEND_DIR like webview/vite.config.ts. A frontend that
 * cannot be bundled leaves an empty index (the view then shows no examples)
 * rather than failing the extension build.
 */

import { build } from 'esbuild';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const frontend = process.env.VELXIO_FRONTEND_DIR
  ? path.resolve(process.env.VELXIO_FRONTEND_DIR)
  : path.resolve(root, '..', 'frontend');
const src = path.join(frontend, 'src');
const out = path.join(root, 'dist', 'examples-index.json');
fs.mkdirSync(path.dirname(out), { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'velxio-examples-'));
const bundle = path.join(tmp, 'examples.cjs');

try {
  await build({
    entryPoints: [path.join(src, 'data', 'examples.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    logLevel: 'error',
    alias: { '@pro': path.join(src, '__pro_stub__') },
    plugins: [{
      name: 'raw',
      setup(b) {
        b.onResolve({ filter: /\?raw$/ }, (a) => ({
          path: path.resolve(a.resolveDir, a.path.replace(/\?raw$/, '')),
          namespace: 'raw',
        }));
        b.onLoad({ filter: /.*/, namespace: 'raw' }, (a) => ({
          contents: fs.readFileSync(a.path, 'utf-8'),
          loader: 'text',
        }));
      },
    }],
  });
  const mod = createRequire(import.meta.url)(bundle);
  const index = (mod.exampleProjects ?? []).map((e) => ({
    id: e.id,
    title: e.title,
    category: e.category,
    board: e.boards?.[0]?.boardKind ?? e.boardType ?? 'arduino-uno',
    language: e.languageMode ?? 'arduino',
    description: e.description ?? '',
  }));
  fs.writeFileSync(out, JSON.stringify(index));
  console.log(`[examples-index] ${index.length} examples -> ${path.relative(root, out)}`);
} catch (err) {
  console.warn(`[examples-index] skipped (${err instanceof Error ? err.message.split('\n')[0] : err})`);
  fs.writeFileSync(out, '[]');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
