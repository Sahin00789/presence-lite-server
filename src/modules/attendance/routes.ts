import type { FastifyInstance, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { premises } from '../../db/schema.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { requireAuth } from '../auth/service.js';
import { localDate } from '../../core/date.js';
import { findOwnerMembership } from '../../core/tenant.js';
import { attendanceChallengeSchema, attendanceClockSchema, attendanceDateSchema, manualAttendanceSchema } from './schema.js';
import { listOwnerAttendance } from './service.js';
import { markAttendanceManually } from './manual.service.js';
import { ensureScheduledAssignments } from '../assignshifts/service.js';
import {
  createAttendanceChallenge,
  recordAttendanceEvent,
  rejectionMessage,
  type ChallengeOutcome,
  type ClockOutcome,
  type ClockRejection,
} from './clock.service.js';

function challengeFailure(outcome: Extract<ChallengeOutcome, { type: Exclude<ChallengeOutcome['type'], 'created'> }>, reply: FastifyReply) {
  switch (outcome.type) {
    case 'employee-unavailable':
      return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    case 'assignment-unavailable':
      return reply.code(404).send({ error: 'ASSIGNMENT_NOT_FOUND', message: 'The selected shift assignment is not available.' });
    case 'outside-window':
      return reply.code(409).send({ error: 'OUTSIDE_CLOCK_WINDOW', message: 'This shift is not open for attendance right now.' });
    case 'already-arrived':
      return reply.code(409).send({ error: 'ALREADY_ARRIVED', message: 'Arrival has already been recorded for this shift.' });
    case 'not-arrived':
      return reply.code(409).send({ error: 'NOT_ARRIVED', message: 'Record your verified arrival before departing.' });
    case 'already-departed':
      return reply.code(409).send({ error: 'ALREADY_DEPARTED', message: 'Departure has already been recorded for this shift.' });
    case 'on-leave':
      return reply.code(409).send({ error: 'ON_LEAVE', message: 'Approved leave is recorded for this shift.' });
    case 'face-not-enrolled':
      return reply.code(409).send({ error: 'FACE_NOT_ENROLLED', message: 'Your face is not enrolled. Ask your owner to enroll it before recording attendance.' });
  }
}

const clientErrorCodes: Record<ClockRejection, string> = {
  'employee-unavailable': 'EMPLOYEE_ACCESS_REQUIRED',
  'assignment-unavailable': 'ASSIGNMENT_NOT_FOUND',
  'outside-window': 'OUTSIDE_CLOCK_WINDOW',
  'already-arrived': 'ALREADY_ARRIVED',
  'not-arrived': 'NOT_ARRIVED',
  'already-departed': 'ALREADY_DEPARTED',
  'on-leave': 'ON_LEAVE',
  'face-not-enrolled': 'FACE_NOT_ENROLLED',
  'face-model-mismatch': 'FACE_MODEL_MISMATCH',
  'face-match-failed': 'FACE_MATCH_FAILED',
  'liveness-failed': 'LIVENESS_FAILED',
  'outside-premises': 'OUTSIDE_PREMISES',
  'invalid-challenge': 'INVALID_CHALLENGE',
};

function clockFailure(outcome: Extract<ClockOutcome, { type: 'rejected' }>, reply: FastifyReply) {
  const status = outcome.reason === 'face-match-failed' || outcome.reason === 'outside-premises' || outcome.reason === 'liveness-failed' ? 422
    : outcome.reason === 'employee-unavailable' ? 403
      : outcome.reason === 'assignment-unavailable' ? 404
        : 409;
  const message = outcome.reason === 'outside-premises' && outcome.distanceMeters !== undefined && outcome.radiusMeters !== undefined
    ? `You are outside the workplace attendance radius (${outcome.distanceMeters} m away, ${outcome.radiusMeters} m allowed).`
    : rejectionMessage(outcome.reason);
  return reply.code(status).send({
    error: clientErrorCodes[outcome.reason],
    message,
    ...(outcome.distanceMeters !== undefined ? { distanceMeters: outcome.distanceMeters, radiusMeters: outcome.radiusMeters } : {}),
    ...(outcome.faceMatchScore !== undefined ? { faceMatchScore: outcome.faceMatchScore } : {}),
  });
}

export async function registerAttendanceRoutes(app: FastifyInstance) {
  app.get('/owner/attendance', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const query = attendanceDateSchema.safeParse(request.query);
    if (!query.success || Number.isNaN(Date.parse(`${query.data?.date ?? ''}T00:00:00Z`))) return reply.code(400).send({ error: 'INVALID_DATE', message: 'Provide a valid attendance date.' });
    const [location] = await db.select({ timezone: premises.timezone }).from(premises).where(eq(premises.organisationId, membership.organisationId)).limit(1);
    if (!location) return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises to continue.' });
    if (query.data.date > localDate(new Date(), location.timezone)) return reply.code(400).send({ error: 'FUTURE_DATE', message: 'Attendance can only be viewed through the current date.' });
    const created = await ensureScheduledAssignments(membership.organisationId, undefined, query.data.date, query.data.date);
    if (created > 0) {
      publishOrganisationUpdate(
        membership.organisationId,
        ['assignments'],
        request.headers['x-presence-client-id'],
        { excludeSource: true, silent: true },
      );
    }
    return { date: query.data.date, attendance: await listOwnerAttendance(membership.organisationId, query.data.date) };
  });

  app.post('/owner/attendance/manual', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const body = manualAttendanceSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });

    const result = await markAttendanceManually(membership.organisationId, request.authUserId!, body.data);
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before managing attendance.' });
    if (result.type === 'not-found') return reply.code(404).send({ error: 'ASSIGNMENT_NOT_FOUND', message: 'The shift assignment was not found.' });
    if (result.type === 'not-today') return reply.code(409).send({ error: 'TODAY_ONLY', message: 'Manual attendance can only be marked for an active shift assigned today.' });
    if (result.type === 'day-already-processed') return reply.code(409).send({ error: 'DAY_ALREADY_PROCESSED', message: 'Holiday and off-day records are managed automatically.' });
    if (result.type === 'approved-leave') return reply.code(409).send({ error: 'APPROVED_LEAVE', message: 'Approved leave cannot be changed through manual attendance.' });
    if (result.type === 'already-finalized') return reply.code(409).send({ error: 'ATTENDANCE_FINALIZED', message: 'Finalized attendance cannot be changed here.' });
    if (result.type === 'invalid-time-range') return reply.code(400).send({ error: 'INVALID_TIME_RANGE', message: 'Departure must be after arrival.' });
    if (result.type === 'future-time') return reply.code(400).send({ error: 'FUTURE_TIME', message: 'Arrival and departure times cannot be in the future.' });
    if (result.type === 'half-shift-exceeds-threshold') return reply.code(400).send({ error: 'HALF_SHIFT_THRESHOLD_EXCEEDED', message: `Half-shift duration cannot exceed ${result.thresholdMinutes} minutes.` });
    publishOrganisationUpdate(membership.organisationId, ['attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return result;
  });

  app.post('/employee/attendance/challenge', { preHandler: requireAuth }, async (request, reply) => {
    const body = attendanceChallengeSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });

    const outcome = await createAttendanceChallenge({
      organisationId: body.data.organisationId,
      userId: request.authUserId!,
      assignmentId: body.data.assignmentId,
      verificationType: body.data.verificationType,
    });
    if (outcome.type !== 'created') return challengeFailure(outcome, reply);

    return {
      nonce: outcome.nonce,
      expiresAt: outcome.expiresAt.toISOString(),
      face: {
        status: outcome.face.status,
        enrolledAt: outcome.face.enrolledAt?.toISOString() ?? null,
        lastVerifiedAt: outcome.face.lastVerifiedAt?.toISOString() ?? null,
      },
    };
  });

  app.post('/employee/attendance/clock-in', { preHandler: requireAuth }, async (request, reply) => {
    const body = attendanceClockSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    if (body.data.verificationType !== 'ARRIVAL') return reply.code(400).send({ error: 'INVALID_VERIFICATION_TYPE', message: 'Clock-in requires arrival verification.' });

    const outcome = await recordAttendanceEvent({
      organisationId: body.data.organisationId,
      userId: request.authUserId!,
      assignmentId: body.data.assignmentId,
      verificationType: body.data.verificationType,
      challengeNonce: body.data.challengeNonce,
      embedding: body.data.embedding,
      modelVersion: body.data.modelVersion,
      embeddingVersion: body.data.embeddingVersion,
      location: body.data.location,
      liveness: body.data.liveness,
    });
    if (outcome.type === 'rejected') return clockFailure(outcome, reply);

    publishOrganisationUpdate(body.data.organisationId, ['attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return outcome;
  });

  app.post('/employee/attendance/clock-out', { preHandler: requireAuth }, async (request, reply) => {
    const body = attendanceClockSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    if (body.data.verificationType !== 'DEPARTURE') return reply.code(400).send({ error: 'INVALID_VERIFICATION_TYPE', message: 'Clock-out requires departure verification.' });

    const outcome = await recordAttendanceEvent({
      organisationId: body.data.organisationId,
      userId: request.authUserId!,
      assignmentId: body.data.assignmentId,
      verificationType: body.data.verificationType,
      challengeNonce: body.data.challengeNonce,
      embedding: body.data.embedding,
      modelVersion: body.data.modelVersion,
      embeddingVersion: body.data.embeddingVersion,
      location: body.data.location,
      liveness: body.data.liveness,
    });
    if (outcome.type === 'rejected') return clockFailure(outcome, reply);

    publishOrganisationUpdate(body.data.organisationId, ['attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return outcome;
  });
}
