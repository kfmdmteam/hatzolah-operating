import { buildApp } from './app.ts';
import { purgeSessions } from './auth.ts';
import { config } from './config.ts';
import { migrate, pool } from './db.ts';

const applied = await migrate();
const app = await buildApp();
if (applied.length) app.log.info({ applied }, 'migrations applied');
setInterval(() => purgeSessions().catch((err) => app.log.error({ err: err.message }, 'session purge failed')), 10 * 60_000).unref();

await app.listen({ port: config.port, host: config.host });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
