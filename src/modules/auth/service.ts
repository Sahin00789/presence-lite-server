import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../../db/index.js';
import { authSessions, employeeProfiles, organisationMembers } from '../../db/schema.js';
import { env } from '../../config/env.js';

const secret: string = env.SESSION_SECRET ?? '';
if (!secret || secret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
const accessLifetimeSeconds = 15 * 60;
const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1000;

function sign(value: string) {
  return createHmac('sha256', secret).update(value).digest('base64url');
}
export function createAccessToken(userId: string, sessionId: string) {
  const payload = Buffer.from(JSON.stringify({ sub: userId, sid: sessionId, exp: Math.floor(Date.now() / 1000) + accessLifetimeSeconds })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
export function readAccessToken(token: string): { userId: string; sessionId: string } | null {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string; sid?: string; exp?: number };
    if (!value.sub || !value.sid || !value.exp || value.exp <= Math.floor(Date.now() / 1000)) return null;
    return { userId: value.sub, sessionId: value.sid };
  } catch { return null; }
}
export function createRefreshToken() { return randomBytes(48).toString('base64url'); }
export function hashRefreshToken(token: string) { return createHmac('sha256', secret).update(token).digest('hex'); }
export function getRefreshExpiry() { return new Date(Date.now() + refreshLifetimeMs); }
export const ACCESS_TOKEN_SECONDS = accessLifetimeSeconds;

export async function authenticateAccessToken(token: string) {
  const claims = readAccessToken(token);
  if (!claims) return { claims: null, error: 'UNAUTHENTICATED' as const };
  const [session] = await db.select({ id: authSessions.id }).from(authSessions).where(and(eq(authSessions.id, claims.sessionId), eq(authSessions.userId, claims.userId), gt(authSessions.expiresAt, new Date()))).limit(1);
  if (!session) return { claims: null, error: 'SESSION_EXPIRED' as const };
  const employeeAccounts = await db.select({ status: employeeProfiles.status }).from(employeeProfiles).where(eq(employeeProfiles.userId, claims.userId));
  if (employeeAccounts.length && employeeAccounts.every(account => account.status !== 'ACTIVE')) {
    const [owner] = await db.select({ id: organisationMembers.id }).from(organisationMembers).where(and(eq(organisationMembers.userId, claims.userId), eq(organisationMembers.role, 'OWNER'), eq(organisationMembers.status, 'ACTIVE'))).limit(1);
    if (!owner) {
      await db.delete(authSessions).where(eq(authSessions.id, claims.sessionId));
      return { claims: null, error: 'ACCOUNT_DEACTIVATED' as const };
    }
  }
  return { claims, error: null };
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  const bearer = request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const result = bearer ? await authenticateAccessToken(bearer) : null;
  if (!result?.claims) {
    if (result?.error === 'ACCOUNT_DEACTIVATED') return reply.code(403).send({ error: 'ACCOUNT_DEACTIVATED', message: 'This employee account is no longer active.' });
    const error = result?.error === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED';
    return reply.code(401).send({ error, message: error === 'SESSION_EXPIRED' ? 'Your session has expired.' : 'Sign in to continue.' });
  }
  request.authUserId = result.claims.userId;
  request.authSessionId = result.claims.sessionId;
}
