// local TCP relay (PG / Valkey). env: PG_LISTEN PG_HOST PG_PORT PG_DELAY_MS PG_CA PG_TLS REDIS_LISTEN REDIS_HOST REDIS_PORT REDIS_DELAY_MS REDIS_TLS
'use strict';
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');

const env = process.env;
const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;

function pipeDelayed(src, dst, ms) {
  src.on('data', (c) => (ms > 0 ? setTimeout(() => dst.writable && dst.write(c), ms) : dst.write(c)));
  src.on('end', () => (ms > 0 ? setTimeout(() => dst.end(), ms) : dst.end()));
}
function bind(client, upstream, ms) {
  const kill = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', kill);
  upstream.on('error', kill);
  client.on('close', kill);
  upstream.on('close', kill);
  pipeDelayed(client, upstream, ms);
  pipeDelayed(upstream, client, 0);
}

function pgUpstream(cb) {
  const host = env.PG_HOST;
  const port = Number(env.PG_PORT || 5432);
  const raw = net.connect(port, host);
  raw.once('error', cb);
  raw.once('connect', () => {
    if (env.PG_TLS === '0') return cb(null, raw);
    const req = Buffer.alloc(8);
    req.writeInt32BE(8, 0);
    req.writeInt32BE(SSL_REQUEST, 4);
    raw.write(req);
    raw.once('data', (d) => {
      if (d[0] !== 0x53) return cb(new Error('upstream refused TLS'));
      const ca = env.PG_CA ? fs.readFileSync(env.PG_CA) : undefined;
      const t = tls.connect({ socket: raw, host, servername: host, ca });
      t.once('secureConnect', () => cb(null, t));
      t.once('error', cb);
    });
  });
}
function servePg(client) {
  client.pause();
  let buf = Buffer.alloc(0);
  const onData = (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 8 && buf.readInt32BE(0) === 8 && [SSL_REQUEST, GSS_REQUEST].includes(buf.readInt32BE(4))) {
      client.write('N');
      buf = buf.subarray(8);
    }
    if (buf.length < 8) return;
    client.off('data', onData);
    client.pause();
    pgUpstream((err, up) => {
      if (err) return client.destroy();
      const first = buf;
      setTimeout(() => up.write(first), Number(env.PG_DELAY_MS || 0));
      bind(client, up, Number(env.PG_DELAY_MS || 0));
      client.resume();
    });
  };
  client.on('data', onData);
  client.on('error', () => client.destroy());
  client.resume();
}
function serveRedis(client) {
  client.pause();
  const host = env.REDIS_HOST;
  const port = Number(env.REDIS_PORT || 6379);
  const up = env.REDIS_TLS === '0' ? net.connect(port, host) : tls.connect({ host, port, servername: host });
  up.once(env.REDIS_TLS === '0' ? 'connect' : 'secureConnect', () => {
    bind(client, up, Number(env.REDIS_DELAY_MS || 0));
    client.resume();
  });
  up.once('error', () => client.destroy());
}

const listen = (port, fn) =>
  net
    .createServer(fn)
    .on('error', (e) => {
      console.error(`listen ${port}: ${e.message}`);
      process.exit(1);
    })
    .listen(Number(port), '127.0.0.1');
if (env.PG_LISTEN) listen(env.PG_LISTEN, servePg);
if (env.REDIS_LISTEN) listen(env.REDIS_LISTEN, serveRedis);
if (!env.PG_LISTEN && !env.REDIS_LISTEN) {
  console.error('nothing to listen');
  process.exit(1);
}
