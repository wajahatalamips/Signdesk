import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// pdf.js loads decoders (JBIG2/JPEG 2000 wasm), CMaps, standard fonts and ICC profiles at
// runtime from URLs. Serve them from the installed pdfjs-dist at /pdfjs/<dir>/ so they always
// match the library version. Without them, scanned PDFs (JBIG2 images) render as blank pages.
const require = createRequire(import.meta.url);
const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
const PDFJS_DIRS = ['wasm', 'cmaps', 'standard_fonts', 'iccs'];
const MIME = { '.wasm': 'application/wasm', '.js': 'text/javascript', '.mjs': 'text/javascript' };

function pdfjsAssets() {
  return {
    name: 'pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
        const [dir] = rel.split('/');
        const file = path.join(pdfjsRoot, rel);
        if (!PDFJS_DIRS.includes(dir) || !file.startsWith(path.join(pdfjsRoot, dir) + path.sep)) return next();
        fs.stat(file, (err, st) => {
          if (err || !st.isFile()) return next();
          res.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
          fs.createReadStream(file).pipe(res);
        });
      });
    },
    generateBundle() {
      for (const dir of PDFJS_DIRS) {
        const base = path.join(pdfjsRoot, dir);
        if (!fs.existsSync(base)) continue;
        for (const name of fs.readdirSync(base)) {
          const file = path.join(base, name);
          if (!fs.statSync(file).isFile() || name.startsWith('LICENSE')) continue;
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: fs.readFileSync(file) });
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  server: {
    port: 5173,
    host: true,   // reachable from phones/tablets on the same network (signer app testing)
    // Domain names the dev server answers to (IP addresses always work). Add more with
    // ALLOWED_HOSTS=a.example.com,b.example.com
    allowedHosts: ['ehr.ipsbpo.com', ...(process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean)],
    proxy: { '/api': 'http://localhost:4000' },
  },
  build: { chunkSizeWarningLimit: 1500 },
});
