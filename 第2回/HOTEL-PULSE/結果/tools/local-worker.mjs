import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Miniflare } from 'miniflare';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '8788' },
  persist: { type: 'string', default: '.local-worker' },
  'test-auth': { type: 'string' },
} });
const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid local port.');
const testAdminEmail = 'operator@example.invalid';
const miniflare = new Miniflare({
  host: '127.0.0.1',
  port: 0,
  modules: true,
  scriptPath: resolve(root, 'dist/server/index.js'),
  compatibilityDate: '2025-11-28',
  d1Databases: { DB: 'hotel-pulse-presentation-local' },
  d1Persist: resolve(values.persist),
  bindings: { PRESENTATION_ADMIN_EMAILS: testAdminEmail },
});

try {
  const db = await miniflare.getD1Database('DB');
  const migrationDirectory = resolve(root, 'drizzle');
  const migrations = (await readdir(migrationDirectory)).filter(name => name.endsWith('.sql')).sort();
  for (const name of migrations) {
    const sql = await readFile(resolve(migrationDirectory, name), 'utf8');
    const statements = sql.split('--> statement-breakpoint').map(statement => statement.trim()).filter(Boolean);
    await db.batch(statements.map(statement => db.prepare(statement)));
  }

  const server = createServer(async (incoming, outgoing) => {
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (name === 'host' || name === 'x-local-test-auth' || name.startsWith('oai-authenticated-user-')) continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : value ?? '');
      }
      if (values['test-auth'] && incoming.headers['x-local-test-auth'] === values['test-auth']) {
        headers.set('oai-authenticated-user-id', 'local-operator');
        headers.set('oai-authenticated-user-email', testAdminEmail);
      }
      const origin = `http://127.0.0.1:${server.address().port}`;
      const url = new URL(incoming.url, origin);
      if (url.origin !== origin) {
        outgoing.writeHead(400).end();
        return;
      }
      const request = { method: incoming.method, headers, redirect: 'manual' };
      if (!['GET', 'HEAD'].includes(incoming.method)) {
        request.body = Readable.toWeb(incoming);
        request.duplex = 'half';
      }
      const response = await miniflare.dispatchFetch(url.href, request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
      else outgoing.end();
    } catch (error) {
      console.error(error.message);
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    }
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.closeAllConnections();
      server.close(async () => { await miniflare.dispose(); });
    });
  }
  console.log(`Local: http://127.0.0.1:${server.address().port}`);
} catch (error) {
  await miniflare.dispose();
  throw error;
}
