import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth/service.js';
import { readManifest } from './service.js';

export async function registerBiometricRoutes(app: FastifyInstance) {
  app.get('/assets/manifest', { preHandler: requireAuth }, async (_request, reply) => {
    try { return await readManifest(); }
    catch (error) {
      app.log.error({ err: error }, 'Biometric asset manifest is invalid');
      return reply.code(503).send({ error: 'ASSET_MANIFEST_UNAVAILABLE', message: 'Biometric verification assets are not configured.' });
    }
  });
  app.get('/assets/health', { preHandler: requireAuth }, async (request, reply) => {
    try {
      const manifest = await readManifest();
      return { status: manifest.status, manifestVersion: manifest.version, assets: manifest.assets.length, requiredAssets: manifest.assets.filter((asset) => asset.required).length };
    } catch (error) {
      request.log.error({ err: error }, 'Biometric asset health check failed');
      return reply.code(503).send({ status: 'unavailable', error: 'ASSET_MANIFEST_UNAVAILABLE' });
    }
  });
}
