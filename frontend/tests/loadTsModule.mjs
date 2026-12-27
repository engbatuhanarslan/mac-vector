import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FRONTEND_DIR = resolve(__dirname, '..');

const compiledCache = new Map();

export async function loadTsModule(entryRelPath) {
  if (compiledCache.has(entryRelPath)) return compiledCache.get(entryRelPath);

  const res = await esbuild.build({
    absWorkingDir: FRONTEND_DIR,
    entryPoints: [entryRelPath],
    bundle: true,
    write: false,
    loader: { '.css': 'empty' },
    format: 'esm',
    platform: 'node',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
  });

  const pkgUrl = (rel) => pathToFileURL(resolve(FRONTEND_DIR, 'node_modules', rel)).href;
  const code = res.outputFiles[0].text
    .replace(/from\s*["']react\/jsx-runtime["']/g, `from "${pkgUrl('react/jsx-runtime.js')}"`)
    .replace(/from\s*["']react-dom["']/g, `from "${pkgUrl('react-dom/index.js')}"`)
    .replace(/from\s*["']react["']/g, `from "${pkgUrl('react/index.js')}"`);

  const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
  compiledCache.set(entryRelPath, mod);
  return mod;
}
