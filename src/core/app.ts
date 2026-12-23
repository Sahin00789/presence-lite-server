import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import multipart from '@fastify/multipart';
import { sql } from 'drizzle-orm';
import { env } from '../config/env.js';
import { registerAuthRoutes } from '../modules/auth/routes.js';
import { registerOwnerRoutes } from '../modules/owner/routes.js';
import { registerEmployeeRoutes } from '../modules/employees/routes.js';
import { registerEmployeeManagementRoutes } from '../modules/employees/management.routes.js';
import { registerShiftRoutes } from '../modules/shifts/routes.js';
import { registerAssignmentRoutes } from '../modules/assignshifts/routes.js';
import { registerBiometricRoutes } from '../modules/biometric/routes.js';
import { registerBiometricEnrollmentRoutes } from '../modules/biometric/enrollment.routes.js';
import { registerAttendanceRoutes } from '../modules/attendance/routes.js';
import { registerUnworkPayRoutes } from '../modules/unworkpays/routes.js';
import { registerHolidayRoutes } from '../modules/holiday/routes.js';
import { registerOvertimeRoutes } from '../modules/overtime/routes.js';
import { registerLeaveRoutes } from '../modules/leave/routes.js';
import { registerMediaRoutes } from '../modules/media/routes.js';
import { registerRealtimeRoutes } from './realtime.js';
import { client, db } from '../db/index.js';

export async function createApp() {
  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'development' ? 'debug' : 'info',
      ...(env.NODE_ENV === 'development' && {
        transport: {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:standard',
            ignore: 'pid,hostname',
            singleLine: true,
          },
        },
      }),
    },
    trustProxy: env.NODE_ENV === 'production',
  });
  await app.register(helmet);
  await app.register(cors, { origin: env.WEB_ORIGIN, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, { max: 100, timeWindow: '1 minute' });
  await app.register(websocket, { options: { maxPayload: 4096 } });
  await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } });

  app.get('/api/v1/health', async (_request, reply) => {
    try {
      await db.execute(sql`select 1`);
      return { status: 'ok', service: 'presence-api', database: 'ready' };
    } catch (error) {
      app.log.error({ err: error }, 'Database health check failed');
      return reply.code(503).send({ status: 'degraded', service: 'presence-api', database: 'unavailable' });
    }
  });

  await app.register(registerAuthRoutes, { prefix: '/api/v1' });
  await app.register(registerOwnerRoutes, { prefix: '/api/v1' });
  await app.register(registerEmployeeRoutes, { prefix: '/api/v1' });
  await app.register(registerEmployeeManagementRoutes, { prefix: '/api/v1' });
  await app.register(registerShiftRoutes, { prefix: '/api/v1' });
  await app.register(registerAssignmentRoutes, { prefix: '/api/v1' });
  await app.register(registerBiometricRoutes, { prefix: '/api/v1' });
  await app.register(registerBiometricEnrollmentRoutes, { prefix: '/api/v1' });
  await app.register(registerAttendanceRoutes, { prefix: '/api/v1' });
  await app.register(registerUnworkPayRoutes, { prefix: '/api/v1' });
  await app.register(registerHolidayRoutes, { prefix: '/api/v1' });
  await app.register(registerOvertimeRoutes, { prefix: '/api/v1' });
  await app.register(registerLeaveRoutes, { prefix: '/api/v1' });
  await app.register(registerMediaRoutes, { prefix: '/api/v1' });
  registerRealtimeRoutes(app, env.WEB_ORIGIN);
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'NOT_FOUND', message: 'Route not found.' }));
  app.addHook('onClose', async () => { await client.end(); });
  return app;
}
