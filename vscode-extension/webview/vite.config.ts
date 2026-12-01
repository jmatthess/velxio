/**
 * Webview bundle for the VS Code extension.
 *
 * The webview is NOT a copy of the Velxio UI: it imports the real canvas,
 * stores and simulators straight from ../../frontend/src through the
 * `@velxio` alias (the same alias the web app's own vite config defines),
 * and adds only a thin entry (src/webviewApp.tsx) that wires them to the
 * VS Code postMessage bridge.
 *
 * Two webview-specific problems are solved here, at build time, so the web
 * app's sources stay untouched:
 *
 *  1. Runtime libraries. Frontend modules resolve react / avr8js / rp2040js /
 *     @wokwi/elements / zustand ... from frontend/node_modules. Our own entry
 *     must use the SAME React instance, so its bare imports are aliased there
 *     too (two Reacts = "Invalid hook call").
 *
 *  2. Root-absolute asset URLs. The web app fetches '/boards/x.svg',
 *     '/component-svgs/...', '/components-metadata.json' etc. from its origin
 *     root. Inside a webview the document origin is vscode-webview://<id>,
 *     where those paths do not exist. `rewriteAssetUrls` prefixes those
 *     literals with `globalThis.__VELXIO_ASSET_BASE__`, which SimulatorPanel
 *     injects as the asWebviewUri() of dist/webview. `copyPublicAssets` then
 *     copies exactly those folders from frontend/public into dist/webview.
 */

import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';

// VELXIO_FRONTEND_DIR builds the webview from another checkout's frontend
// (e.g. one with board work not on this branch). It is only read.
const FRONTEND = process.env.VELXIO_FRONTEND_DIR
  ? path.resolve(process.env.VELXIO_FRONTEND_DIR)
  : path.resolve(__dirname, '..', '..', 'frontend');
const FRONTEND_SRC = path.join(FRONTEND, 'src');
const FRONTEND_NM = path.join(FRONTEND, 'node_modules');
const FRONTEND_PUBLIC = path.join(FRONTEND, 'public');
const OUT_DIR = path.resolve(__dirname, '..', 'dist', 'webview');

if (!fs.existsSync(path.join(FRONTEND_NM, 'react'))) {
  throw new Error(
    `[velxio-webview] ${FRONTEND_NM} is missing. Run "npm install" in frontend/ before building the webview.`,
  );
}

/** Public folders/files the in-panel simulator actually requests. */
const PUBLIC_ASSETS = [
  'boards',
  'component-svgs',
  'components-metadata.json',
  'fonts',
  'firmware/micropython-rp2040.uf2',
];
const ASSET_PREFIXES = '(?:boards|component-svgs|components-metadata\\.json|firmware|wasm)';

function rewriteAssetUrls(): Plugin {
  const base = 'globalThis.__VELXIO_ASSET_BASE__';
  // 'x' + '/boards/…'       — plain single-quoted literal in expression position
  const singleQuoted = new RegExp(`'(/${ASSET_PREFIXES})`, 'g');
  // `/component-svgs/${…}` — template literal starting with the path
  const templateStart = new RegExp('`(/' + ASSET_PREFIXES + ')', 'g');
  // href="/component-svgs/…" inside an innerHTML template literal (.ts only)
  const attrInTemplate = new RegExp(`((?:href|src)=)"(/${ASSET_PREFIXES})`, 'g');
  return {
    name: 'velxio-webview-asset-urls',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0].replace(/\\/g, '/');
      if (!file.startsWith(FRONTEND_SRC.replace(/\\/g, '/'))) return null;
      if (!/\.(ts|tsx)$/.test(file)) return null;
      let out = code
        .replace(singleQuoted, `${base} + '$1`)
        .replace(templateStart, '`${' + base + '}$1');
      if (file.endsWith('.ts')) {
        out = out.replace(attrInTemplate, '$1"${' + base + '}$2');
      }
      return out === code ? null : { code: out, map: null };
    },
  };
}

function copyPublicAssets(): Plugin {
  return {
    name: 'velxio-webview-public-assets',
    apply: 'build',
    closeBundle() {
      for (const rel of PUBLIC_ASSETS) {
        const from = path.join(FRONTEND_PUBLIC, rel);
        if (!fs.existsSync(from)) {
          console.warn(`[velxio-webview] public asset missing, skipped: ${rel}`);
          continue;
        }
        const to = path.join(OUT_DIR, rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true });
      }
      // The design tokens load fonts from url('/fonts/…'); the stylesheet sits
      // next to the copied fonts/ folder, so make those URLs relative.
      const css = path.join(OUT_DIR, 'index.css');
      if (fs.existsSync(css)) {
        const text = fs.readFileSync(css, 'utf-8');
        fs.writeFileSync(css, text.replace(/url\((['"]?)\/fonts\//g, 'url($1./fonts/'));
      }
    },
  };
}

/**
 * Bare imports made by this package's own sources (react, jszip, the JSX
 * runtime the React plugin injects, ...) are resolved exactly as if a
 * frontend/src module had made them, so both sides share one copy of every
 * library: two Reacts would mean "Invalid hook call", two zustands two stores.
 */
function resolveFromFrontend(): Plugin {
  const ownSrc = path.join(__dirname, 'src').replace(/\\/g, '/');
  const anchor = path.join(FRONTEND_SRC, 'main.tsx');
  return {
    name: 'velxio-webview-resolve-from-frontend',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith('.') || source.startsWith('/') || source.startsWith('\0')) return null;
      if (source.startsWith('@velxio') || source.startsWith('@pro') || /^[a-zA-Z]:/.test(source)) return null;
      if (!importer.replace(/\\/g, '/').startsWith(ownSrc)) return null;
      return this.resolve(source, anchor, { ...options, skipSelf: true });
    },
  };
}

export default defineConfig({
  root: __dirname,
  // Relative base: lazy chunks are resolved against import.meta.url, which is
  // the asWebviewUri() of dist/webview/index.js.
  base: './',
  publicDir: false,
  plugins: [resolveFromFrontend(), rewriteAssetUrls(), react(), copyPublicAssets()],
  define: {
    // Referenced by utils/exampleThumbUrl.ts (web app vite config defines it).
    __EXAMPLE_THUMBS_VERSION__: JSON.stringify(''),
  },
  resolve: {
    alias: [
      { find: '@velxio', replacement: FRONTEND_SRC },
      { find: '@pro', replacement: path.join(FRONTEND_SRC, '__pro_stub__') },
    ],
  },
  assetsInclude: ['**/*.wasm'],
  build: {
    outDir: OUT_DIR,
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: path.resolve(__dirname, 'src', 'webviewApp.tsx'),
      output: {
        format: 'es',
        entryFileNames: 'index.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: (info) =>
          info.names?.some((n) => n.endsWith('.css')) ? 'index.css' : 'assets/[name]-[hash][extname]',
      },
    },
    cssCodeSplit: false,
    assetsInlineLimit: 4096,
    chunkSizeWarningLimit: 20000,
    sourcemap: false,
  },
});
