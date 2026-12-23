import { env } from './config/env.js';
import { createApp } from './core/app.js';
import { startScheduler } from './core/scheduler.js';

const app = await createApp();
let stopScheduler = () => {};
app.addHook('onClose', async () => { stopScheduler(); });
try {
  const address = await app.listen({ port: env.PORT, host: '0.0.0.0' });
  stopScheduler = startScheduler(app);
  app.log.info({ environment: env.NODE_ENV, address, webOrigins: env.WEB_ORIGIN }, 'Presence API is ready');
} catch (error) {
  app.log.error({ err: error, port: env.PORT }, 'Presence API failed to start');
  await app.close();
  process.exitCode = 1;
}
