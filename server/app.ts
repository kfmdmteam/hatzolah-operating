import Fastify from 'fastify';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ZodError } from 'zod';
import { authPlugin, HttpError } from './auth.ts';
import { config } from './config.ts';
import { q } from './db.ts';
import { adminRoutes } from './routes/admin.ts';
import { callRoutes } from './routes/calls.ts';
import { pcrRoutes } from './routes/pcr.ts';
import { opsRoutes } from './routes/ops.ts';
import { privacyRoutes } from './routes/privacy.ts';
import { reportRoutes } from './routes/reports.ts';

export async function buildApp(opts: { logger?: boolean; rateLimit?: boolean } = {}) {
  const app = Fastify({
    trustProxy: config.trustProxy,
    bodyLimit: 512 * 1024,
    // Request bodies and query strings are never logged - they can carry patient data.
    logger: opts.logger === false ? false : {
      level: 'info',
      serializers: { req: (r) => ({ method: r.method, url: r.url.split('?')[0], ip: r.ip }) },
    },
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], workerSrc: ["'self'"], manifestSrc: ["'self'"],
        objectSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"],
      },
    },
    hsts: config.production ? { maxAge: 31536000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' },
  });
  await app.register(compress);
  await app.register(cookie);
  if (opts.rateLimit !== false) await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });

  // API responses can contain patient data: never cache them anywhere.
  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    if (err instanceof ZodError) {
      const i = err.issues[0];
      const where = i.path.length ? `${i.path.join('.')}: ` : '';
      return reply.status(400).send({ error: `${where}${i.message}`, code: 'validation' });
    }
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message, code: 'request' });
    req.log.error({ err: { message: err.message, stack: err.stack, code: err.code } }, 'unhandled error');
    return reply.status(500).send({ error: 'Something went wrong on the server. Your last change may not have been saved.', code: 'server' });
  });

  // Called directly (not app.register) so the session hook is NOT encapsulated and guards every route.
  await authPlugin(app);
  await app.register(callRoutes);
  await app.register(pcrRoutes);
  await app.register(reportRoutes);
  await app.register(adminRoutes);
  await app.register(opsRoutes);
  await app.register(privacyRoutes);

  app.get('/api/health', { config: { public: true } }, async () => {
    await q('select 1');
    return { ok: true };
  });

  // ---- Live updates (Server-Sent Events). Carries topic names only; clients refetch through the normal, audited API.
  const streams = new Set<{ send: (topic: string) => void; hash: string; close: () => void }>();
  let listener: pg.Client | undefined;
  let closing = false;
  async function listen() {
    if (closing) return;
    const c = new pg.Client({ connectionString: config.databaseUrl });
    const retry = () => { if (listener === c) { listener = undefined; setTimeout(() => listen().catch(() => {}), 2000).unref(); } };
    c.on('error', retry).on('end', retry);
    c.on('notification', (n) => { for (const s of streams) s.send(n.payload ?? ''); });
    listener = c;
    try {
      await c.connect();
      await c.query('listen ems');
      for (const s of streams) s.send('resync'); // anything may have been missed while disconnected
    } catch { retry(); }
  }
  await listen();

  app.get('/api/events', { config: { passive: true } }, (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    reply.raw.write('retry: 3000\n\n');
    const s = {
      hash: req.sessionHash,
      send: (topic: string) => reply.raw.write(`data: ${topic}\n\n`),
      close: () => { streams.delete(s); reply.raw.end(); },
    };
    streams.add(s);
    req.raw.on('close', () => streams.delete(s));
  });

  // Heartbeat; also drops streams whose session has ended (logout, timeout, deactivation).
  const beat = setInterval(async () => {
    if (!streams.size) return;
    try {
      const live = new Set((await q(
        `select token_hash from sessions where token_hash = any($1) and expires_at > now() and last_seen > now() - make_interval(mins => $2)`,
        [[...streams].map((s) => s.hash), config.sessionIdleMin])).map((r) => r.token_hash));
      for (const s of streams) live.has(s.hash) ? s.send('ping') : s.close();
    } catch { /* database blip: keep streams, try again next beat */ }
  }, 20_000);
  beat.unref();

  app.addHook('onClose', async () => {
    closing = true;
    clearInterval(beat);
    for (const s of streams) s.close();
    await listener?.end().catch(() => {});
  });

  // ---- Web client (built with `npm run build`)
  const dist = fileURLToPath(new URL('../web/dist', import.meta.url));
  if (existsSync(dist)) {
    await app.register(fastifyStatic, {
      root: dist,
      setHeaders: (res, path) => void res.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'),
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.method !== 'GET') return reply.status(404).send({ error: 'Not found', code: 'not_found' });
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }
  return app;
}
