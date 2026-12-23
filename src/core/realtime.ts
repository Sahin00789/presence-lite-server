import type { FastifyInstance } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { authenticateAccessToken } from '../modules/auth/service.js';
import { db } from '../db/index.js';
import { organisationMembers } from '../db/schema.js';

export type RealtimeTopic = 'employees' | 'shifts' | 'assignments' | 'earnings' | 'attendance' | 'holidays' | 'overtime' | 'leave' | 'branding';

type Subscriber = { socket: WebSocket; clientId: string };
const subscribers = new Map<string, Set<Subscriber>>();
const socketSubscriptions = new WeakMap<WebSocket, { clientId: string; organisations: Set<string> }>();
const topics = new Set<RealtimeTopic>(['employees', 'shifts', 'assignments', 'earnings', 'attendance', 'holidays', 'overtime', 'leave', 'branding']);

const authMessage = z.object({
  type: z.literal('authenticate'),
  accessToken: z.string().min(1).max(2048),
  clientId: z.string().uuid(),
  organisationId: z.string().uuid(),
});

function addSubscriber(socket: WebSocket, clientId: string, organisationId: string) {
  const group = subscribers.get(organisationId) ?? new Set<Subscriber>();
  group.add({ socket, clientId });
  subscribers.set(organisationId, group);
}

function removeSubscriber(socket: WebSocket, clientId: string, organisationId: string) {
  const group = subscribers.get(organisationId);
  if (!group) return;
  for (const subscriber of group) {
    if (subscriber.socket === socket && subscriber.clientId === clientId) group.delete(subscriber);
  }
  if (group.size === 0) subscribers.delete(organisationId);
}

async function activeOrganisations(userId: string) {
  const memberships = await db.select({ organisationId: organisationMembers.organisationId })
    .from(organisationMembers)
    .where(and(eq(organisationMembers.userId, userId), eq(organisationMembers.status, 'ACTIVE')));
  return new Set(memberships.map(membership => membership.organisationId));
}

export type PublishOptions = {
  /**
   * Keep the request's own client out of the broadcast. Read endpoints use this
   * when they materialise data as a side effect, because that client already
   * receives the fresh response.
   */
  excludeSource?: boolean;
  /** Invalidate related queries without showing a toast notification. */
  silent?: boolean;
};

export function publishOrganisationUpdate(
  organisationId: string,
  changedTopics: RealtimeTopic[],
  sourceClientHeader?: string | string[],
  options: PublishOptions = {},
) {
  const parsedClientId = typeof sourceClientHeader === 'string'
    ? z.string().uuid().safeParse(sourceClientHeader)
    : null;
  const sourceClientId = parsedClientId?.success ? parsedClientId.data : undefined;
  const validTopics = [...new Set(changedTopics.filter(topic => topics.has(topic)))];
  if (!validTopics.length) return;

  const baseEvent = {
    type: 'data.updated' as const,
    topics: validTopics,
    ...(options.silent ? { silent: true } : {}),
  };
  for (const subscriber of subscribers.get(organisationId) ?? []) {
    if (subscriber.socket.readyState !== 1) continue;
    const isSource = sourceClientId !== undefined && subscriber.clientId === sourceClientId;
    if (isSource && options.excludeSource) continue;
    try {
      subscriber.socket.send(JSON.stringify({ ...baseEvent, source: isSource }));
    } catch {
      // A socket can close between the readyState check and send. The mutation
      // already succeeded, so a broken notification must never fail the request.
    }
  }
}

export function registerRealtimeRoutes(app: FastifyInstance, allowedOrigins: string[]) {
  app.get('/api/v1/realtime', {
    websocket: true,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    preValidation: async (request, reply) => {
      const origin = request.headers.origin;
      if (!origin || !allowedOrigins.includes(origin)) {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'WebSocket origin is not allowed.' });
      }
    },
  }, (socket, request) => {
    let authenticated = false;
    let authenticating = false;
    let token = '';
    let authTimeout: ReturnType<typeof setTimeout>;
    let recheckInterval: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      clearTimeout(authTimeout);
      if (recheckInterval) clearInterval(recheckInterval);
      const state = socketSubscriptions.get(socket);
      if (!state) return;
      for (const organisationId of state.organisations) removeSubscriber(socket, state.clientId, organisationId);
      socketSubscriptions.delete(socket);
    };

    authTimeout = setTimeout(() => socket.close(1008, 'Authentication required'), 5000);
    socket.on('message', (raw: Buffer) => {
      if (authenticated || authenticating || raw.length > 4096) {
        socket.close(1008, 'Invalid message');
        return;
      }
      authenticating = true;
      void (async () => {
        try {
          const parsed = authMessage.safeParse(JSON.parse(raw.toString()));
          if (!parsed.success) {
            socket.close(1008, 'Authentication required');
            return;
          }
          const result = await authenticateAccessToken(parsed.data.accessToken);
          if (!result.claims) {
            socket.send(JSON.stringify({ type: 'auth.failed' }));
            socket.close(1008, 'Authentication failed');
            return;
          }

          token = parsed.data.accessToken;
          const organisations = await activeOrganisations(result.claims.userId);
          if (!organisations.has(parsed.data.organisationId)) {
            socket.send(JSON.stringify({ type: 'auth.failed' }));
            socket.close(1008, 'Membership is inactive');
            return;
          }
          const state = { clientId: parsed.data.clientId, organisations: new Set([parsed.data.organisationId]) };
          socketSubscriptions.set(socket, state);
          for (const organisationId of state.organisations) addSubscriber(socket, state.clientId, organisationId);
          authenticated = true;
          clearTimeout(authTimeout);
          socket.send(JSON.stringify({ type: 'auth.ready' }));

          recheckInterval = setInterval(() => {
            void (async () => {
              const nextAuth = await authenticateAccessToken(token);
              if (!nextAuth.claims) {
                socket.send(JSON.stringify({ type: 'auth.failed' }));
                socket.close(1008, 'Session expired');
                return;
              }
              const current = socketSubscriptions.get(socket);
              if (!current) return;
              const nextOrganisations = await activeOrganisations(nextAuth.claims.userId);
              if (!nextOrganisations.has(parsed.data.organisationId)) {
                socket.send(JSON.stringify({ type: 'auth.failed' }));
                socket.close(1008, 'Membership is inactive');
                return;
              }
            })().catch(error => {
              request.log.error({ err: error }, 'WebSocket session validation failed');
              socket.close(1011, 'Session validation failed');
            });
          }, 60_000);
        } catch (error) {
          request.log.warn({ err: error }, 'WebSocket authentication failed');
          socket.close(1008, 'Authentication failed');
        }
      })();
    });
    socket.on('close', cleanup);
    socket.on('error', (error: Error) => {
      request.log.warn({ err: error }, 'WebSocket connection error');
      cleanup();
    });
  });
}
