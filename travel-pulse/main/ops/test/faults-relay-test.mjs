// 課題の仕掛けの TCP 中継（infra/modules/app-env/files/relay.js）の試験。本物の TCP サーバ（このプロセスの中）を相手にする。AWS・Docker なし・0円。
//   node ops/test/faults-relay-test.mjs
// 確かめること：遅れが付く（1往復ごとに約 DELAY）・順番が崩れない・アプリの SSLRequest に 'N' を返す・先が切れたらアプリ側も切れる・
// 先につながらなければアプリ側を切る（黙って別の所へつながない）・待ち受けに失敗したら中継は止まる（コンテナごと止まる＝気づける）
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const RELAY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'infra', 'modules', 'app-env', 'files', 'relay.js');
let ok = 0;
let ng = 0;
const pass = (m) => (console.log(`OK  ${m}`), ok++);
const fail = (m) => (console.log(`NG  ${m}`), ng++);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 止まったまま CI を待たせない（どこかで固まったら NG で終わる）
setTimeout(() => {
  console.log(`NG  60秒で終わらない（どこかで固まった）。ここまで OK ${ok}`);
  process.exit(1);
}, 60000).unref();
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });

// 先（DB・キャッシュの代わり）：受け取ったものをそのまま返す
function echoServer() {
  const socks = new Set();
  const srv = net.createServer((c) => {
    socks.add(c);
    c.on('data', (d) => c.write(d));
    c.on('error', () => {});
    c.on('close', () => socks.delete(c));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, socks })));
}
function startRelay(env) {
  const p = spawn(process.execPath, [RELAY], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  p.errText = () => err;
  return p;
}
async function connectWhenReady(port, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      return await new Promise((res, rej) => {
        const c = net.connect(port, '127.0.0.1');
        c.once('connect', () => res(c));
        c.once('error', rej);
      });
    } catch {
      await sleep(50);
    }
  }
  throw new Error('relay did not listen');
}
// 1往復：書いて、want バイト（既定は同じ長さ）が戻るまでの時間
function roundTrip(c, buf, want = buf.length) {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    let got = Buffer.alloc(0);
    const on = (d) => {
      got = Buffer.concat([got, d]);
      if (got.length >= want) {
        c.off('data', on);
        res({ ms: Date.now() - t0, got });
      }
    };
    c.on('data', on);
    c.once('error', rej);
    c.write(buf);
  });
}
const startup = () => {
  // PG の StartupMessage（長さ・版 3.0・user だけ）
  const body = Buffer.from('user\0x\0\0');
  const b = Buffer.alloc(8 + body.length);
  b.writeInt32BE(b.length, 0);
  b.writeInt32BE(196608, 4);
  body.copy(b, 8);
  return b;
};

const DELAY = 300;

// ---- PG：遅れ・順番・SSLRequest への 'N' ----
{
  const up = await echoServer();
  const port = await freePort();
  const relay = startRelay({ PG_LISTEN: String(port), PG_HOST: '127.0.0.1', PG_PORT: String(up.port), PG_DELAY_MS: String(DELAY), PG_TLS: '0' });
  try {
    const c = await connectWhenReady(port);
    // アプリが暗号化を求めてきたら 'N'（平文で続ける）
    const ssl = Buffer.alloc(8);
    ssl.writeInt32BE(8, 0);
    ssl.writeInt32BE(80877103, 4);
    const r0 = await roundTrip(c, ssl, 1);
    r0.got.length === 1 && r0.got[0] === 0x4e ? pass("アプリの SSLRequest には 'N' を返す（中継との間は平文）") : fail(`SSLRequest への返事が 'N' でない（${r0.got.toString('hex')}）`);
    const r1 = await roundTrip(c, startup());
    r1.ms >= DELAY - 20 ? pass(`最初の1往復に遅れが付く（${r1.ms}ms ≥ ${DELAY}ms）`) : fail(`最初の1往復に遅れが付かない（${r1.ms}ms）`);
    const r2 = await roundTrip(c, Buffer.from('SELECT 1'));
    r2.ms >= DELAY - 20 && r2.ms < DELAY * 3 ? pass(`次の1往復にも約 ${DELAY}ms の遅れ（${r2.ms}ms）`) : fail(`2回目の遅れが合わない（${r2.ms}ms）`);
    // 順番：続けて書いた3つが、その順で戻る
    const order = await new Promise((res) => {
      let got = '';
      const on = (d) => {
        got += d.toString();
        if (got.length >= 3) {
          c.off('data', on);
          res(got);
        }
      };
      c.on('data', on);
      c.write('a');
      c.write('b');
      c.write('c');
    });
    order === 'abc' ? pass('続けて送った順番は崩れない') : fail(`順番が崩れた（${order}）`);
    // 先が切れたら、アプリ側も切れる
    const closed = new Promise((res) => c.once('close', () => res(true)));
    for (const s of up.socks) s.destroy();
    (await Promise.race([closed, sleep(3000).then(() => false)])) ? pass('先（DB）が切れたら、アプリ側の接続も切れる') : fail('先が切れてもアプリ側が切れない');
  } catch (e) {
    fail(`PG の試験が動かない（${e.message}）`);
  } finally {
    relay.kill();
    up.srv.close();
  }
}

// ---- PG：先につながらない → アプリ側を切る ----
{
  const dead = await freePort();
  const port = await freePort();
  const relay = startRelay({ PG_LISTEN: String(port), PG_HOST: '127.0.0.1', PG_PORT: String(dead), PG_DELAY_MS: '0', PG_TLS: '0' });
  try {
    const c = await connectWhenReady(port);
    const closed = new Promise((res) => c.once('close', () => res(true)));
    c.on('error', () => {});
    c.write(startup());
    (await Promise.race([closed, sleep(3000).then(() => false)])) ? pass('先につながらなければ、アプリ側の接続を切る') : fail('先につながらないのにアプリ側が切れない');
  } finally {
    relay.kill();
  }
}

// ---- キャッシュ：遅れが付く ----
{
  const up = await echoServer();
  const port = await freePort();
  const relay = startRelay({ REDIS_LISTEN: String(port), REDIS_HOST: '127.0.0.1', REDIS_PORT: String(up.port), REDIS_DELAY_MS: String(DELAY), REDIS_TLS: '0' });
  try {
    const c = await connectWhenReady(port);
    await sleep(100);
    const r = await roundTrip(c, Buffer.from('*1\r\n$4\r\nPING\r\n'));
    r.ms >= DELAY - 20 && r.ms < DELAY * 3 ? pass(`キャッシュの1往復に約 ${DELAY}ms の遅れ（${r.ms}ms）`) : fail(`キャッシュの遅れが合わない（${r.ms}ms）`);
    c.destroy();
  } catch (e) {
    fail(`キャッシュの試験が動かない（${e.message}）`);
  } finally {
    relay.kill();
    up.srv.close();
  }
}

// ---- 遅れ 0 なら、ほぼ遅れない（比べる基準） ----
{
  const up = await echoServer();
  const port = await freePort();
  const relay = startRelay({ PG_LISTEN: String(port), PG_HOST: '127.0.0.1', PG_PORT: String(up.port), PG_DELAY_MS: '0', PG_TLS: '0' });
  try {
    const c = await connectWhenReady(port);
    await roundTrip(c, startup());
    const r = await roundTrip(c, Buffer.from('SELECT 1'));
    r.ms < DELAY / 2 ? pass(`遅れ 0 ならほぼ遅れない（${r.ms}ms）`) : fail(`遅れ 0 でも遅い（${r.ms}ms）`);
    c.destroy();
  } finally {
    relay.kill();
    up.srv.close();
  }
}

// ---- 待ち受けに失敗したら止まる・何も指定しなければ止まる ----
{
  const busy = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => busy.once('listening', r));
  const relay = startRelay({ PG_LISTEN: String(busy.address().port), PG_HOST: '127.0.0.1', PG_PORT: '1', PG_TLS: '0' });
  const code = await new Promise((r) => relay.once('exit', r));
  code !== 0 ? pass('待ち受けの口が使えなければ中継は止まる（コンテナごと止まる＝気づける）') : fail('待ち受けに失敗しても中継が止まらない');
  busy.close();
  const none = startRelay({});
  const code2 = await new Promise((r) => none.once('exit', r));
  code2 !== 0 ? pass('何も指定しなければ中継は止まる') : fail('指定なしでも中継が動いた');
}

console.log(`結果: OK ${ok} / NG ${ng}`);
process.exit(ng ? 1 : 0);
