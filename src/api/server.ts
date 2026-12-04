/**
 * Starts the read API + dashboard:  npx tsx src/api/server.ts   (or: npm run api)
 *
 * Binds to 127.0.0.1 by default (set API_HOST=0.0.0.0 to expose it); port = env().API_PORT (8787).
 * The control endpoints (pause/resume) are enabled only when CONTROL_TOKEN is set; the token is
 * never logged.
 */
import { serve } from '@hono/node-server';
import { env } from '../config/env.ts';
import { openDb } from '../store/db.ts';
import { createApp } from './app.ts';

const cfg = env();
const port = cfg.API_PORT;
const hostname = process.env.API_HOST?.trim() || '127.0.0.1';
const db = openDb();
const app = createApp(db);

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  const shown = hostname === '0.0.0.0' || hostname === '::' ? 'localhost' : hostname;
  console.log(`LiquidityOS dashboard: http://${shown}:${info.port}/`);
  console.log(`LiquidityOS API:       http://${shown}:${info.port}/api/state`);
  console.log(`Control API (pause/resume): ${cfg.CONTROL_TOKEN ? 'enabled (Bearer CONTROL_TOKEN)' : 'disabled (CONTROL_TOKEN not set)'}`);
});

const shutdown = (signal: string): void => {
  console.log(`\n${signal}: shutting down`);
  server.close(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
