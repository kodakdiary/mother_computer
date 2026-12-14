import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = resolve(root, 'dist');
const manifest = JSON.parse(await readFile(resolve(root, '.openai/hosting.json'), 'utf8'));
if ('static' in manifest || !manifest.project_id || manifest.d1 !== 'DB') {
  throw new Error('The Sites manifest must identify the existing Worker Site and its DB binding.');
}

const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
]);
const assets = new Map();
for (const file of await readdir(dist, { withFileTypes: true })) {
  const extension = extname(file.name);
  if (!file.isFile() || !contentTypes.has(extension)) continue;
  const content = await readFile(resolve(dist, file.name), 'utf8');
  if (extension === '.mjs') await build({ stdin: { contents: content, sourcefile: file.name }, write: false, logLevel: 'silent' });
  assets.set(file.name, { type: contentTypes.get(extension), content });
}

for (const entry of ['index.html', 'admin.html']) {
  const html = assets.get(entry)?.content;
  if (!html) throw new Error(`Missing ${entry}.`);
  for (const [, asset] of html.matchAll(/(?:\bsrc|\bhref)="\/([^/?#"]+\.(?:mjs|css))"/g)) {
    if (!assets.has(asset)) throw new Error(`Missing ${asset} referenced by ${entry}.`);
  }
}

await build({
  absWorkingDir: root,
  entryPoints: ['worker/index.mjs'],
  outfile: 'dist/server/index.js',
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  plugins: [{
    name: 'browser-assets',
    setup({ onResolve, onLoad }) {
      onResolve({ filter: /^hotel-pulse-assets$/ }, args => ({ path: args.path, namespace: 'browser-assets' }));
      onLoad({ filter: /.*/, namespace: 'browser-assets' }, () => ({
        contents: `export const assets = new Map(${JSON.stringify([...assets])});`,
        loader: 'js',
      }));
    },
  }],
});

console.log(`Built dist/server/index.js with ${assets.size} browser assets.`);
