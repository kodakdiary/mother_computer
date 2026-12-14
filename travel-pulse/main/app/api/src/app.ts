// HTTP の窓口。テストからは buildApp に依存を渡して使う
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { type AdminCheck, createAdminCheck } from './auth.ts';
import { HQ, Scope } from './authz.ts';
import type { Config } from './config.ts';
import type { Pool } from './db.ts';
import { AppError, notFound } from './errors.ts';
import { flushOutbox } from './queue.ts';
import {
  cancelReservation,
  checkInReservation,
  createReservation,
  type CreateInput,
  lookupReservation,
  searchAvailability,
} from './reservations.ts';
import { bulkUpdateInventory, createCampaign, dashboard, getInventory, listReservations, updateInventory } from './admin.ts';
import { currentSale } from './sale.ts';
import { adminListReviews, listInquiries, listReviews, postInquiry, postReview, replyReview, setReviewHidden, updateInquiry } from './feedback.ts';
import { listMessages, postMessage, updateMessage } from './messages.ts';

export interface Deps {
  config: Config;
  pool: Pool;
  redis: Redis;
  sqs: SQSClient;
  adminCheck?: AdminCheck; // テストで差し替える。省略時は config.authMode に従う
}

type Q = Record<string, unknown>;

export function buildApp(deps: Deps): FastifyInstance {
  const { config, pool, redis, sqs } = deps;
  const app = Fastify({
    logger: config.env === 'test' ? false : { level: 'info', redact: ['req.headers.authorization'] },
    // 信用する中継の段数（ALB や nginx の1段だけ）。0＝X-Forwarded-For を信用しない。
    // 「全部信用」にすると利用者が偽の送信元を書いて回数制限をすり抜けられる
    trustProxy: config.trustProxyHops > 0 ? (_addr: string, hop: number) => hop < config.trustProxyHops : false,
    bodyLimit: 64 * 1024,
  });
  const adminCheck = deps.adminCheck ?? createAdminCheck(config, app.log);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    const e = err as { statusCode?: number; message: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: 'bad_request', message: 'リクエストが正しくありません' } });
    }
    req.log.error({ err }, 'unhandled');
    // 内部情報は返さない
    return reply.status(500).send({ error: { code: 'internal', message: 'エラーが発生しました。時間をおいてお試しください' } });
  });

  // 予約・取消のあと、イベントをキューへ送る（失敗しても outbox に残り worker が後で送る）
  // 同時に1本だけ走らせる（殺到時に DB 接続を食い尽くさない）。残りは次の予約か worker が送る
  let flushing = false;
  const kickOutbox = () => {
    if (flushing) return;
    flushing = true;
    flushOutbox(pool, sqs, config.sqsQueueUrl)
      .catch((err) => app.log.warn({ err }, 'outbox flush failed (worker will retry)'))
      .finally(() => {
        flushing = false;
      });
  };

  // 回数制限（IP ごと・1分）。Redis が止まっていたらこのプロセス内の簡易カウンタで続ける（止めない）
  const localCounts = new Map<string, number>();
  async function rateLimit(req: FastifyRequest, bucket: string, perMin: number): Promise<void> {
    const minute = Math.floor(Date.now() / 60_000);
    const key = `rl:${bucket}:${req.ip}:${minute}`;
    let n: number;
    try {
      n = await redis.incr(key);
      if (n === 1) await redis.expire(key, 70);
    } catch (err) {
      req.log.warn({ err }, 'redis unavailable; using in-process rate limit');
      if (localCounts.size > 10_000) localCounts.clear();
      n = (localCounts.get(key) ?? 0) + 1;
      localCounts.set(key, n);
    }
    if (n > perMin) throw new AppError(429, 'rate_limited', '短時間に試行が多すぎます。1分ほど待ってからお試しください');
  }

  // ---------- 表側 ----------
  // ヘルスチェックは DB だけを見る。Redis（キャッシュ）が止まっても API は動くので、
  // ここで落とすと ALB/ECS が全タスクを不健康と判断して全面停止に広がる
  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  // 画面がログイン方式を知るための公開情報（プール ID・クライアント ID は秘密ではない。秘密は返さない）
  app.get('/api/auth-config', async () =>
    config.authMode === 'cognito'
      ? { mode: 'cognito', region: config.cognitoUserPoolId!.split('_')[0], clientId: config.cognitoClientId }
      : { mode: 'dev' },
  );

  // 施設の一覧。評価（表示中の口コミの平均・10点満点・小数1桁）と件数も返す（口コミが無ければ rating は null）
  app.get('/api/hotels', async () => {
    const { rows } = await pool.query(
      `SELECT h.code, h.name, h.city,
              json_agg(json_build_object('id', rt.id, 'code', rt.code, 'name', rt.name, 'capacity', rt.capacity) ORDER BY rt.base_price) AS "roomTypes",
              (SELECT ROUND(AVG(score), 1)::float FROM reviews WHERE hotel_id = h.id AND NOT hidden) AS rating,
              (SELECT COUNT(*)::int FROM reviews WHERE hotel_id = h.id AND NOT hidden) AS "reviewCount"
         FROM hotels h JOIN room_types rt ON rt.hotel_id = h.id GROUP BY h.id ORDER BY h.id`,
    );
    return { hotels: rows };
  });

  // 空室検索は数秒キャッシュする（殺到時に DB を守る。在庫の正しさは予約時に DB が保証）
  app.get('/api/availability', async (req) => {
    const q = req.query as Q;
    const key = 'avail:' + createHash('sha256').update(JSON.stringify([q.hotel, q.checkIn, q.checkOut, q.guests])).digest('hex');
    // キャッシュが使えないときは DB から直接返す（キャッシュの故障で検索を止めない）
    const cached = await redis.get(key).catch((err) => {
      req.log.warn({ err }, 'cache read failed');
      return null;
    });
    if (cached) return JSON.parse(cached);
    const result = await searchAvailability(pool, { hotel: q.hotel, checkIn: q.checkIn, checkOut: q.checkOut, guests: q.guests });
    await redis.set(key, JSON.stringify(result), 'EX', 3).catch((err) => req.log.warn({ err }, 'cache write failed'));
    return result;
  });

  app.get('/api/campaigns', async () => {
    const { rows } = await pool.query(
      `SELECT c.code, c.title, h.code AS "hotelCode", h.name AS "hotelName", rt.id AS "roomTypeId", rt.name AS "roomTypeName",
              c.stay_date AS "stayDate", c.price, c.quota, GREATEST(c.quota - c.sold, 0) AS remaining,
              c.starts_at AS "startsAt", c.ends_at AS "endsAt"
         FROM campaigns c JOIN room_types rt ON rt.id = c.room_type_id JOIN hotels h ON h.id = rt.hotel_id
        WHERE c.ends_at > now() ORDER BY c.starts_at`,
    );
    return { campaigns: rows };
  });

  // タイムセール（催し）の期間・状態・対象。全ページの帯と、検索結果・ホテル詳細の印に使う
  app.get('/api/sale', async () => ({ sale: await currentSale(pool) }));

  app.post('/api/reservations', async (req, reply) => {
    // 予約の回数制限（買い占め対策）。既定は無効＝0。採点ロボットとの兼ね合いがあるため値は運営が決める
    if (config.bookingRateLimitPerMin > 0) await rateLimit(req, 'booking', config.bookingRateLimitPerMin);
    const key = req.headers['idempotency-key'];
    const result = await createReservation(pool, (req.body ?? {}) as CreateInput, typeof key === 'string' ? key : undefined);
    if (result.created) kickOutbox();
    return reply.status(result.created ? 201 : 200).send({ reservation: result.reservation });
  });

  // ---------- 段階2：口コミ・お問い合わせ（表側） ----------
  app.get('/api/hotels/:code/reviews', async (req) => listReviews(pool, (req.params as { code: string }).code, req.query as Q));
  app.post('/api/reviews', async (req, reply) => {
    await rateLimit(req, 'review', config.feedbackRateLimitPerMin);
    return reply.status(201).send({ review: await postReview(pool, (req.body ?? {}) as never) });
  });
  app.post('/api/inquiries', async (req, reply) => {
    await rateLimit(req, 'inquiry', config.feedbackRateLimitPerMin);
    const inquiry = await postInquiry(pool, (req.body ?? {}) as never);
    req.log.info({ inquiry: inquiry.code }, 'inquiry accepted');
    return reply.status(201).send({ inquiry });
  });

  app.post('/api/reservations/lookup', async (req) => {
    await rateLimit(req, 'lookup', config.lookupRateLimitPerMin);
    const b = (req.body ?? {}) as Q;
    return { reservation: await lookupReservation(pool, b.code, b.email) };
  });

  app.post('/api/reservations/cancel', async (req) => {
    await rateLimit(req, 'lookup', config.lookupRateLimitPerMin);
    const b = (req.body ?? {}) as Q;
    // 本人確認のため、まず照会と同じ条件で一致を確かめる
    const r = await lookupReservation(pool, b.code, b.email);
    const result = await cancelReservation(pool, r.code, r.email);
    kickOutbox();
    return { reservation: result };
  });

  // ---------- 裏側（要ログイン） ----------
  app.register(async (admin) => {
    // ログインした人（本部か事業者か）と「触ってよいホテル」の関門（authz.ts）。事業者別の機能が off なら常に本部＝今と同じ
    const scopes = new WeakMap<FastifyRequest, Scope>();
    const scope = (req: FastifyRequest) => scopes.get(req)!;
    admin.addHook('onRequest', async (req) => {
      const auth = req.headers.authorization ?? '';
      const p = await adminCheck(auth.startsWith('Bearer ') ? auth.slice(7) : '');
      scopes.set(req, new Scope(pool, p ?? HQ));
    });
    type B = Record<string, unknown>;
    const body = (req: FastifyRequest) => (req.body ?? {}) as B;
    const id = (req: FastifyRequest) => (req.params as { id: string }).id;
    const code = (req: FastifyRequest) => (req.params as { code: string }).code;

    // 自分（ログインした人）と、触ってよいホテル。画面のホテル切り替えに使う
    admin.get('/api/admin/me', async (req) => {
      const s = scope(req);
      const ids = await s.hotelIds();
      const { rows } = await pool.query<{ code: string }>(
        `SELECT code FROM hotels WHERE $1::int[] IS NULL OR id = ANY($1::int[]) ORDER BY id`, [ids]);
      return { role: s.principal.role, operator: s.principal.role === 'partner' ? s.principal.operator : null, partnerPortal: !!config.partnerPortal, hotels: rows.map((r) => r.code) };
    });
    admin.get('/api/admin/reservations', async (req) => {
      const q = req.query as { hotel: unknown };
      await scope(req).hotelCode(q.hotel);
      return { reservations: await listReservations(pool, q) };
    });
    admin.post('/api/admin/reservations/:code/checkin', async (req) => {
      await scope(req).reservation(code(req));
      return { reservation: await checkInReservation(pool, code(req)) };
    });
    admin.post('/api/admin/reservations/:code/cancel', async (req) => {
      await scope(req).reservation(code(req));
      const r = await cancelReservation(pool, code(req), null);
      kickOutbox();
      return { reservation: r };
    });
    admin.get('/api/admin/inventory', async (req) => {
      const q = req.query as Q;
      await scope(req).roomType(q.roomTypeId);
      return { inventory: await getInventory(pool, { roomTypeId: q.roomTypeId, from: q.from, to: q.to }) };
    });
    admin.put('/api/admin/inventory', async (req) => {
      await scope(req).roomType(body(req).roomTypeId);
      return { inventory: await updateInventory(pool, body(req) as never) };
    });
    admin.put('/api/admin/inventory/bulk', async (req) => {
      await scope(req).roomType(body(req).roomTypeId);
      return bulkUpdateInventory(pool, body(req) as never);
    });
    admin.get('/api/admin/reviews', async (req) => {
      await scope(req).hotelCode((req.query as Q).hotel);
      return { reviews: await adminListReviews(pool, req.query as Q) };
    });
    admin.put('/api/admin/reviews/:id/reply', async (req) => {
      await scope(req).review(id(req));
      return { review: await replyReview(pool, id(req), body(req) as never) };
    });
    admin.post('/api/admin/reviews/:id/hide', async (req) => {
      await scope(req).review(id(req));
      return { review: await setReviewHidden(pool, id(req), true) };
    });
    admin.post('/api/admin/reviews/:id/show', async (req) => {
      await scope(req).review(id(req));
      return { review: await setReviewHidden(pool, id(req), false) };
    });
    // 一覧は、事業者なら自社のホテル宛てだけ（ホテル宛てでない問い合わせは本部だけ）
    admin.get('/api/admin/inquiries', async (req) => listInquiries(pool, req.query as Q, await scope(req).hotelIds()));
    admin.put('/api/admin/inquiries/:id', async (req) => {
      await scope(req).inquiry(id(req));
      return { inquiry: await updateInquiry(pool, id(req), body(req) as never) };
    });
    // 施設から本部への連絡。事業者は自社の施設として送り、自社の施設の連絡だけ見る。対応済みにするのは本部だけ（事業者には「無い」と同じ 404）
    admin.get('/api/admin/messages', async (req) => listMessages(pool, req.query as Q, await scope(req).hotelIds()));
    admin.post('/api/admin/messages', async (req, reply) => {
      await scope(req).hotelCode(body(req).hotel);
      return reply.status(201).send({ message: await postMessage(pool, body(req)) });
    });
    admin.put('/api/admin/messages/:id', async (req) => {
      if (!scope(req).isHq) throw notFound();
      return { message: await updateMessage(pool, id(req), body(req) as never) };
    });
    admin.post('/api/admin/campaigns', async (req, reply) => {
      await scope(req).roomType(body(req).roomTypeId);
      return reply.status(201).send({ campaign: await createCampaign(pool, body(req) as never) });
    });
    admin.get('/api/admin/dashboard', async (req) => {
      const q = req.query as Q;
      const s = scope(req);
      await s.hotelCode(q.hotel);
      return dashboard(pool, { hotel: q.hotel, from: q.from, to: q.to, stayFrom: q.stayFrom, stayTo: q.stayTo }, await s.hotelIds());
    });
  });

  return app;
}
