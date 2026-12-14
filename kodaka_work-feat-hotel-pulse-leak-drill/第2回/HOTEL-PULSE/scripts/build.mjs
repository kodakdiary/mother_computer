import assert from 'node:assert/strict';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const browser = await build({
  entryPoints: ['public/app.mjs'],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  write: false,
});

await build({
  entryPoints: ['worker/index.js'],
  outfile: 'dist/server/index.js',
  bundle: true,
  platform: 'neutral',
  format: 'esm',
  target: 'es2022',
  loader: { '.html': 'text', '.css': 'text', '.webp': 'binary' },
  plugins: [{
    name: 'inline-browser-app',
    setup(builder) {
      builder.onResolve({ filter: /^hotel-pulse:browser-app$/ }, args => (
        { path: args.path, namespace: 'inline-app' }
      ));
      builder.onLoad({ filter: /.*/, namespace: 'inline-app' }, () => (
        { contents: browser.outputFiles[0].text, loader: 'text' }
      ));
    },
  }],
});
await mkdir('dist/.openai', { recursive: true });
await cp('.openai/hosting.json', 'dist/.openai/hosting.json');
const manifest = JSON.parse(await readFile('dist/.openai/hosting.json', 'utf8'));
assert.equal(manifest.d1, 'DB');
const worker = (await import('../dist/server/index.js')).default;
assert.equal(typeof worker.fetch, 'function');
const health = await worker.fetch(new Request('https://example.invalid/api/v1/health'), {});
assert.equal(health.status, 200);
console.log('Built and validated the Sites Worker ESM artifact.');
