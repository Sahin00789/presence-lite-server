import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { and, desc, eq, gt, inArray, lte, ne, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { isEmailConfigured, sendSignInCode } from '../../core/mailer.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { authSessions, employeeProfiles, organisationMembers, organisations, otpChallenges, premises, userIdentities, users } from '../../db/schema.js';
import { ACCESS_TOKEN_SECONDS, createAccessToken, createRefreshToken, getRefreshExpiry, hashRefreshToken, readAccessToken, requireAuth } from './service.js';
import { createOrganisationSchema, emailOtpRequestSchema, emailOtpVerifySchema, googleExchangeSchema, sessionParamsSchema, updateProfileSchema } from './schema.js';
import { env } from '../../config/env.js';

declare module 'fastify' {
  interface FastifyRequest { authUserId: string | null; authSessionId: string | null; }
}

const googleClientId = env.GOOGLE_CLIENT_ID;
const google = googleClientId ? new OAuth2Client(googleClientId) : null;
const refreshCookie = 'presence_refresh';
const otpPepper = env.SESSION_SECRET ?? '';
const isDevelopment = env.NODE_ENV === 'development';
const developmentOtpEnabled = isDevelopment && env.OTP_DEV_MODE === 'true';
const cookieOptions = (production: boolean) => ({ httpOnly: true, secure: production, sameSite: 'strict' as const, path: '/api/v1/auth', maxAge: 60 * 60 * 24 * 30 });

/** Keep a bounded number of active sessions per account for the logged-devices page. */
const MAX_ACTIVE_SESSIONS = 10;

function clientIp(request: FastifyRequest) {
  const forwarded = request.headers['x-forwarded-for'];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return (value ?? request.ip)?.trim().slice(0, 64) || null;
}

function clientUserAgent(request: FastifyRequest) {
  const value = request.headers['user-agent'];
  return typeof value === 'string' ? value.slice(0, 512) : null;
}

function clearRefreshCookie(reply: FastifyReply) {
  const options = cookieOptions(env.NODE_ENV === 'production');
  reply.clearCookie(refreshCookie, options);
  // Older builds stored the refresh cookie on the site-wide path.
  reply.clearCookie(refreshCookie, { ...options, path: '/' });
}

function hashOtp(email: string, code: string) {
  return createHmac('sha256', otpPepper).update(`${email}:${code}`).digest('hex');
}

function otpMatches(email: string, code: string, hash: string) {
  const actual = Buffer.from(hashOtp(email, code), 'hex');
  const expected = Buffer.from(hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function startSession(request: FastifyRequest, reply: FastifyReply, userId: string) {
  const refresh = createRefreshToken();
  const userAgent = clientUserAgent(request);
  const ipAddress = clientIp(request);
  const session = await db.transaction(async tx => {
    // Drop expired rows, then keep only the newest sessions for this account so
    // every device stays signed in without letting the session table grow forever.
    await tx.delete(authSessions).where(and(eq(authSessions.userId, userId), lte(authSessions.expiresAt, new Date())));
    const [created] = await tx.insert(authSessions).values({
      userId,
      refreshTokenHash: hashRefreshToken(refresh),
      expiresAt: getRefreshExpiry(),
      userAgent,
      ipAddress,
      lastUsedAt: new Date(),
    }).returning({ id: authSessions.id });
    const stale = await tx.select({ id: authSessions.id }).from(authSessions)
      .where(eq(authSessions.userId, userId))
      .orderBy(desc(authSessions.createdAt))
      .offset(MAX_ACTIVE_SESSIONS);
    if (stale.length) await tx.delete(authSessions).where(inArray(authSessions.id, stale.map(row => row.id)));
    return created;
  });
  reply.setCookie(refreshCookie, refresh, cookieOptions(env.NODE_ENV === 'production'));
  return { accessToken: createAccessToken(userId, session.id), tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_SECONDS };
}

export async function registerAuthRoutes(app: FastifyInstance) {
  app.decorateRequest('authUserId', null);
  app.decorateRequest('authSessionId', null);

  app.post('/auth/email/otp/request', { config: { rateLimit: { max: isDevelopment ? 100 : 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = emailOtpRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'Enter a valid email address.' });
    const email = parsed.data.email.toLowerCase();
    if (!developmentOtpEnabled && !isEmailConfigured()) return reply.code(503).send({ error: 'OTP_NOT_CONFIGURED', message: 'Email sign-in is not configured yet. Contact your workspace administrator.' });
    const [lastChallenge] = await db.select({ createdAt: otpChallenges.createdAt }).from(otpChallenges).where(eq(otpChallenges.email, email)).orderBy(desc(otpChallenges.createdAt)).limit(1);
    if (!isDevelopment && lastChallenge && Date.now() - lastChallenge.createdAt.getTime() < 60_000) return reply.code(429).send({ error: 'OTP_RATE_LIMITED', message: 'Wait a minute before requesting another code.' });

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    if (developmentOtpEnabled) request.log.info({ email, developmentOtp: code }, 'Development email sign-in code generated');
    else {
      try {
        await sendSignInCode(email, code);
      } catch (error) {
        request.log.error({ err: error }, 'Could not deliver email sign-in code');
        return reply.code(502).send({ error: 'OTP_DELIVERY_FAILED', message: 'We could not send the sign-in code. Please try again shortly.' });
      }
    }
    // Keep only the latest challenge per email to avoid row bloat.
    await db.delete(otpChallenges).where(eq(otpChallenges.email, email));
    await db.insert(otpChallenges).values({ email, otpHash: hashOtp(email, code), expiresAt });
    return reply.code(202).send({ message: 'If this address can sign in, a verification code has been sent.', ...(developmentOtpEnabled ? { developmentOtp: code } : {}) });
  });

  app.post('/auth/email/otp/verify', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = emailOtpVerifySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'Enter the six-digit code from your email.' });
    const email = parsed.data.email.toLowerCase();
    const [challenge] = await db.select().from(otpChallenges).where(eq(otpChallenges.email, email)).orderBy(desc(otpChallenges.createdAt)).limit(1);
    if (!challenge || challenge.expiresAt <= new Date() || challenge.attempts >= 5) return reply.code(401).send({ error: 'OTP_INVALID', message: 'That code has expired. Request a new one.' });
    if (!otpMatches(email, parsed.data.code, challenge.otpHash)) {
      await db.update(otpChallenges).set({ attempts: sql`${otpChallenges.attempts} + 1` }).where(eq(otpChallenges.id, challenge.id));
      return reply.code(401).send({ error: 'OTP_INVALID', message: 'That code is incorrect. Check it and try again.' });
    }
    const matches = await db.select({ id: employeeProfiles.id, organisationId: employeeProfiles.organisationId, userId: employeeProfiles.userId, status: employeeProfiles.status }).from(employeeProfiles).where(eq(employeeProfiles.email, email)).limit(2);
    if (parsed.data.role === 'EMPLOYEE' && !matches.length) return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'No employee workspace is assigned to this email address.' });
    if (matches.length > 1) return reply.code(409).send({ error: 'EMPLOYEE_AMBIGUOUS', message: 'Ask an organisation owner to resolve this email before signing in.' });
    if (matches[0]?.status !== undefined && matches[0].status !== 'ACTIVE') return reply.code(403).send({ error: 'ACCOUNT_DEACTIVATED', message: 'This employee account is no longer active.' });
    const verified = await db.delete(otpChallenges).where(eq(otpChallenges.id, challenge.id)).returning({ id: otpChallenges.id });
    if (!verified.length) return reply.code(401).send({ error: 'OTP_INVALID', message: 'That code has already been used.' });
    const [existingUser] = await db.select({ id: users.id, email: users.email, name: users.name }).from(users).where(eq(users.email, email)).limit(1);
    if (matches[0]?.userId && matches[0].userId !== existingUser?.id) return reply.code(409).send({ error: 'EMPLOYEE_ALREADY_LINKED', message: 'This employee account is linked to a different sign-in.' });
    const intent = parsed.data.intent ?? 'SIGN_IN';
    if (intent === 'SIGN_IN') {
      if (!existingUser && !matches[0]) {
        return reply.code(404).send({
          error: 'ACCOUNT_NOT_FOUND',
          message: parsed.data.role === 'EMPLOYEE'
            ? 'No employee workspace is assigned to this email address.'
            : 'No account found for this email. Register as an owner to create a workspace.',
        });
      }
      if (parsed.data.role === 'OWNER') {
        const [ownerMembership] = existingUser
          ? await db.select({ id: organisationMembers.id }).from(organisationMembers)
              .where(and(eq(organisationMembers.userId, existingUser.id), eq(organisationMembers.role, 'OWNER'), eq(organisationMembers.status, 'ACTIVE')))
              .limit(1)
          : [];
        const [ownedOrg] = existingUser
          ? await db.select({ id: organisations.id }).from(organisations).where(eq(organisations.ownerUserId, existingUser.id)).limit(1)
          : [];
        // Allow existing owners, and owners mid-onboarding (account exists but no org yet) to continue.
        if (!ownerMembership && !ownedOrg && !existingUser) {
          return reply.code(404).send({ error: 'ACCOUNT_NOT_FOUND', message: 'No owner account found for this email. Use Register to create your workspace.' });
        }
        if (!ownerMembership && !ownedOrg && existingUser && matches[0]) {
          return reply.code(403).send({ error: 'ROLE_MISMATCH', message: 'This email is assigned as an employee. Sign in as Employee instead.' });
        }
      }
    } else {
      // REGISTER_OWNER: only owner registration is supported.
      if (parsed.data.role === 'EMPLOYEE') return reply.code(403).send({ error: 'EMPLOYEE_SELF_REGISTER_NOT_ALLOWED', message: 'Employee accounts are created by an organisation owner.' });
    }
    let userId = existingUser?.id;
    if (!userId) {
      if (intent !== 'REGISTER_OWNER') return reply.code(404).send({ error: 'ACCOUNT_NOT_FOUND', message: 'No account found for this email. Register as an owner to create a workspace.' });
      const [created] = await db.insert(users).values({ email, name: parsed.data.name ?? null }).returning({ id: users.id });
      userId = created.id;
    } else if (!existingUser.name && parsed.data.name) await db.update(users).set({ name: parsed.data.name }).where(eq(users.id, userId));
    if (matches[0]) await db.transaction(async tx => {
      if (!matches[0].userId) await tx.update(employeeProfiles).set({ userId }).where(eq(employeeProfiles.id, matches[0].id));
      await tx.insert(organisationMembers).values({ organisationId: matches[0].organisationId, userId: userId!, role: 'EMPLOYEE' }).onConflictDoNothing();
    });
    const session = await startSession(request, reply, userId);
    return reply.send({ ...session, user: { id: userId, email, name: existingUser?.name ?? parsed.data.name ?? null } });
  });

  app.post('/auth/google/exchange', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = googleExchangeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'A Google ID token is required.' });
    if (!google || !googleClientId) return reply.code(503).send({ error: 'AUTH_NOT_CONFIGURED', message: 'Google authentication is not configured.' });
    let identity: { sub?: string; email?: string; email_verified?: boolean; name?: string } | undefined;
    try {
      const ticket = await google.verifyIdToken({ idToken: parsed.data.idToken, audience: googleClientId });
      identity = ticket.getPayload();
    } catch (error) {
      request.log.warn({ err: error }, 'Google ID token verification failed');
      return reply.code(401).send({ error: 'INVALID_TOKEN', message: 'Google ID token could not be verified.' });
    }
    if (!identity?.sub || !identity.email || !identity.email_verified) return reply.code(401).send({ error: 'INVALID_IDENTITY', message: 'Use a verified Google account.' });
      const email = identity.email.toLowerCase();
      const intent = parsed.data.intent ?? 'SIGN_IN';
      const [existingIdentity] = await db.select({ userId: userIdentities.userId }).from(userIdentities).where(and(eq(userIdentities.provider, 'google'), eq(userIdentities.providerSubject, identity.sub))).limit(1);
      const [existingUserByEmail] = await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.email, email)).limit(1);
      const matches = await db.select({ id: employeeProfiles.id, organisationId: employeeProfiles.organisationId, userId: employeeProfiles.userId, status: employeeProfiles.status }).from(employeeProfiles).where(eq(employeeProfiles.email, email)).limit(2);
      if (matches.length > 1) return reply.code(409).send({ error: 'EMPLOYEE_AMBIGUOUS', message: 'Ask the organisation owner to resolve this email before signing in.' });
      if (parsed.data.role === 'EMPLOYEE' && !matches.length) return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'No employee workspace is assigned to this email address.' });
      if (matches[0]?.status !== undefined && matches[0].status !== 'ACTIVE') return reply.code(403).send({ error: 'ACCOUNT_DEACTIVATED', message: 'This employee account is no longer active.' });
      let userId = existingIdentity?.userId ?? existingUserByEmail?.id;
      if (intent === 'SIGN_IN' && !userId && !matches[0]) {
        return reply.code(404).send({
          error: 'ACCOUNT_NOT_FOUND',
          message: parsed.data.role === 'EMPLOYEE'
            ? 'No employee workspace is assigned to this email address.'
            : 'No account found for this Google account. Register as an owner to create a workspace.',
        });
      }
      if (intent !== 'REGISTER_OWNER' && parsed.data.role === 'OWNER') {
        const [ownerMembership] = userId
          ? await db.select({ id: organisationMembers.id }).from(organisationMembers)
              .where(and(eq(organisationMembers.userId, userId), eq(organisationMembers.role, 'OWNER'), eq(organisationMembers.status, 'ACTIVE')))
              .limit(1)
          : [];
        const [ownedOrg] = userId
          ? await db.select({ id: organisations.id }).from(organisations).where(eq(organisations.ownerUserId, userId)).limit(1)
          : [];
        if (!userId) return reply.code(404).send({ error: 'ACCOUNT_NOT_FOUND', message: 'No owner account found for this Google account. Use Register to create your workspace.' });
        if (matches[0] && !ownerMembership && !ownedOrg) return reply.code(403).send({ error: 'ROLE_MISMATCH', message: 'This email is assigned as an employee. Sign in as Employee instead.' });
      }
      if (intent === 'REGISTER_OWNER' && parsed.data.role === 'EMPLOYEE') {
        return reply.code(403).send({ error: 'EMPLOYEE_SELF_REGISTER_NOT_ALLOWED', message: 'Employee accounts are created by an organisation owner.' });
      }
      if (!userId) {
        if (intent !== 'REGISTER_OWNER') return reply.code(404).send({ error: 'ACCOUNT_NOT_FOUND', message: 'No account found for this Google account. Register as an owner to create a workspace.' });
        const [created] = await db.insert(users).values({ name: identity.name ?? null, email }).returning({ id: users.id });
        userId = created.id;
      }
      if (!existingIdentity) {
        await db.insert(userIdentities).values({ userId, provider: 'google', providerSubject: identity.sub, providerEmail: email }).onConflictDoNothing();
      }
      if (matches[0]) {
        if (matches[0].userId && matches[0].userId !== userId) return reply.code(409).send({ error: 'EMPLOYEE_ALREADY_LINKED', message: 'This employee account is already linked to another identity.' });
        await db.transaction(async tx => {
          if (!matches[0].userId) await tx.update(employeeProfiles).set({ userId }).where(eq(employeeProfiles.id, matches[0].id));
          await tx.insert(organisationMembers).values({ organisationId: matches[0].organisationId, userId: userId!, role: 'EMPLOYEE' }).onConflictDoNothing();
        });
      }
      const [employeeAccount] = await db.select({ id: employeeProfiles.id, status: employeeProfiles.status }).from(employeeProfiles).where(eq(employeeProfiles.userId, userId!)).limit(1);
      if (employeeAccount && employeeAccount.status !== 'ACTIVE') return reply.code(403).send({ error: 'ACCOUNT_DEACTIVATED', message: 'This employee account is no longer active.' });
      const session = await startSession(request, reply, userId!);
      return reply.send({ ...session, user: { id: userId, email, name: identity.name ?? existingUserByEmail?.name ?? null } });
  });

  app.post('/auth/refresh', async (request, reply) => {
    const token = request.cookies[refreshCookie];
    if (!token) return reply.code(401).send({ error: 'SESSION_EXPIRED', message: 'Sign in to continue.' });
    const tokenHash = hashRefreshToken(token);
    const [session] = await db.select({ id: authSessions.id, userId: authSessions.userId }).from(authSessions).where(and(eq(authSessions.refreshTokenHash, tokenHash), gt(authSessions.expiresAt, new Date()))).limit(1);
    if (!session) { clearRefreshCookie(reply); return reply.code(401).send({ error: 'SESSION_EXPIRED', message: 'Sign in to continue.' }); }
    const nextRefresh = createRefreshToken();
    const rotated = await db.update(authSessions).set({
      refreshTokenHash: hashRefreshToken(nextRefresh),
      expiresAt: getRefreshExpiry(),
      lastUsedAt: new Date(),
      userAgent: clientUserAgent(request),
      ipAddress: clientIp(request),
    }).where(and(eq(authSessions.id, session.id), eq(authSessions.refreshTokenHash, tokenHash))).returning({ id: authSessions.id });
    if (!rotated.length) { clearRefreshCookie(reply); return reply.code(401).send({ error: 'SESSION_EXPIRED', message: 'Refresh token was already used. Sign in again.' }); }
    reply.setCookie(refreshCookie, nextRefresh, cookieOptions(env.NODE_ENV === 'production'));
    return { accessToken: createAccessToken(session.userId, session.id), tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_SECONDS };
  });

  // Kept unauthenticated on purpose: sign-out must always succeed and clear the
  // refresh cookie, even when the access token has already expired. The refresh
  // cookie is the long-lived credential, so deleting its session guarantees the
  // device cannot be revived by refresh rotation.
  app.post('/auth/logout', async (request, reply) => {
    const bearer = request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    const claims = bearer ? readAccessToken(bearer) : null;
    if (claims) await db.delete(authSessions).where(and(eq(authSessions.id, claims.sessionId), eq(authSessions.userId, claims.userId)));
    const refreshToken = request.cookies[refreshCookie];
    const refreshTokenHash = refreshToken ? hashRefreshToken(refreshToken) : null;
    if (refreshTokenHash) await db.delete(authSessions).where(eq(authSessions.refreshTokenHash, refreshTokenHash));
    clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.get('/auth/sessions', { preHandler: requireAuth }, async request => {
    const rows = await db.select({
      id: authSessions.id,
      userAgent: authSessions.userAgent,
      ipAddress: authSessions.ipAddress,
      createdAt: authSessions.createdAt,
      lastUsedAt: authSessions.lastUsedAt,
      expiresAt: authSessions.expiresAt,
    }).from(authSessions)
      .where(and(eq(authSessions.userId, request.authUserId!), gt(authSessions.expiresAt, new Date())))
      .orderBy(desc(authSessions.lastUsedAt));
    return rows.map(row => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: row.lastUsedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      current: row.id === request.authSessionId,
    }));
  });

  app.delete('/auth/sessions/:id', { preHandler: requireAuth }, async (request, reply) => {
    const parsed = sessionParamsSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'A valid session id is required.' });
    const [removed] = await db.delete(authSessions)
      .where(and(eq(authSessions.id, parsed.data.id), eq(authSessions.userId, request.authUserId!)))
      .returning({ id: authSessions.id });
    if (!removed) return reply.code(404).send({ error: 'SESSION_NOT_FOUND', message: 'That device session no longer exists.' });
    if (removed.id === request.authSessionId) clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.post('/auth/sessions/revoke-others', { preHandler: requireAuth }, async request => {
    const removed = await db.delete(authSessions)
      .where(and(eq(authSessions.userId, request.authUserId!), ne(authSessions.id, request.authSessionId!)))
      .returning({ id: authSessions.id });
    return { revoked: removed.length };
  });

  app.get('/auth/me', { preHandler: requireAuth }, async (request, reply) => {
    const [user] = await db.select({
      id: users.id,
      name: users.name,
      email: users.email,
      photoUrl: users.photoUrl,
    }).from(users).where(eq(users.id, request.authUserId!)).limit(1);
    if (!user) return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sign in to continue.' });
    const memberships = await db.select({
      organisationId: organisationMembers.organisationId,
      role: organisationMembers.role,
      organisationName: organisations.name,
      logoUrl: organisations.logoUrl,
    }).from(organisationMembers)
      .innerJoin(organisations, eq(organisations.id, organisationMembers.organisationId))
      .where(and(eq(organisationMembers.userId, user.id), eq(organisationMembers.status, 'ACTIVE')));
    const { photoUrl, ...profile } = user;
    return { user: { ...profile, avatarUrl: photoUrl }, memberships };
  });

  app.patch('/auth/me', { preHandler: requireAuth }, async (request, reply) => {
    const body = updateProfileSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const [user] = await db.update(users)
      .set({ name: body.data.name, updatedAt: new Date() })
      .where(eq(users.id, request.authUserId!))
      .returning({ id: users.id, name: users.name, email: users.email, avatarUrl: users.photoUrl });
    if (!user) return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sign in to continue.' });
    const memberships = await db.select({ organisationId: organisationMembers.organisationId })
      .from(organisationMembers)
      .where(and(eq(organisationMembers.userId, user.id), eq(organisationMembers.status, 'ACTIVE')));
    for (const membership of memberships) {
      publishOrganisationUpdate(
        membership.organisationId,
        ['employees', 'attendance', 'leave', 'branding'],
        request.headers['x-presence-client-id'],
      );
    }
    return { user };
  });

  app.post('/organisations', { preHandler: requireAuth }, async (request, reply) => {
    const body = createOrganisationSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const existing = await db.select({ id: organisations.id }).from(organisations).where(eq(organisations.ownerUserId, request.authUserId!)).limit(1);
    if (existing.length) return reply.code(409).send({ error: 'ORGANISATION_EXISTS', message: 'An owner can register one organisation.' });
    const result = await db.transaction(async tx => {
      const [organisation] = await tx.insert(organisations).values({ ownerUserId: request.authUserId!, name: body.data.organisationName }).returning({ id: organisations.id, name: organisations.name });
      await tx.insert(organisationMembers).values({ organisationId: organisation.id, userId: request.authUserId!, role: 'OWNER' });
      const [location] = await tx.insert(premises).values({ organisationId: organisation.id, name: body.data.premisesName, address: body.data.address, latitude: String(body.data.latitude), longitude: String(body.data.longitude), allowedRadiusMeters: body.data.allowedRadiusMeters, timezone: body.data.timezone }).returning({ id: premises.id, name: premises.name });
      return { organisation, premises: location };
    });
    return reply.code(201).send(result);
  });
}
