import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { employeeFaceProfiles, employeeProfiles } from '../../db/schema.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { ownerOrganisation } from '../../core/tenant.js';
import { requireAuth } from '../auth/service.js';
import { employeeIdParamsSchema } from '../employees/schema.js';
import { enrollFaceSchema } from './enrollment.schema.js';

// Kept as static UI text (not stored in DB) so the enrollment screen can show it.
export const FACE_ENROLLMENT_CONSENT_VERSION = '2026-12-v1';
const FACE_ENROLLMENT_CONSENT_TEXT = [
  'I consent to Presence creating a numerical face template for attendance verification.',
  'I understand that the original camera image is not stored, that the template is kept securely with my employee profile,',
  'and that I can withdraw this consent and request deletion through my employer at any time.',
].join(' ');

async function ownerGuard(request: FastifyRequest, reply: FastifyReply) {
  const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
  if (!organisationId) {
    await reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    return null;
  }
  return organisationId;
}

export async function registerBiometricEnrollmentRoutes(app: FastifyInstance) {
  app.get('/employees/:id/face', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });

    const [employee] = await db.select({ id: employeeProfiles.id })
      .from(employeeProfiles)
      .where(and(eq(employeeProfiles.id, params.data.id), eq(employeeProfiles.organisationId, organisationId)))
      .limit(1);
    if (!employee) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee not found.' });

    const [profile] = await db.select({
      enrollmentStatus: employeeFaceProfiles.enrollmentStatus,
      modelVersion: employeeFaceProfiles.modelVersion,
      embeddingVersion: employeeFaceProfiles.embeddingVersion,
      enrolledAt: employeeFaceProfiles.enrolledAt,
      lastVerifiedAt: employeeFaceProfiles.lastVerifiedAt,
    }).from(employeeFaceProfiles)
      .where(and(eq(employeeFaceProfiles.organisationId, organisationId), eq(employeeFaceProfiles.employeeId, employee.id), eq(employeeFaceProfiles.isActive, true)))
      .orderBy(desc(employeeFaceProfiles.enrolledAt))
      .limit(1);

    if (!profile) {
      return {
        status: 'NOT_ENROLLED' as const,
        consentVersion: FACE_ENROLLMENT_CONSENT_VERSION,
        consentText: FACE_ENROLLMENT_CONSENT_TEXT,
        enrolledAt: null,
        lastVerifiedAt: null,
        modelVersion: null,
        embeddingVersion: null,
      };
    }
    return { ...profile, status: profile.enrollmentStatus, consentVersion: FACE_ENROLLMENT_CONSENT_VERSION, consentText: FACE_ENROLLMENT_CONSENT_TEXT };
  });

  app.post('/employees/:id/face', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    const body = enrollFaceSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.success ? undefined : body.error.flatten() });
    }
    if (body.data.consentVersion && body.data.consentVersion !== FACE_ENROLLMENT_CONSENT_VERSION) {
      return reply.code(409).send({ error: 'CONSENT_VERSION_MISMATCH', message: 'The biometric consent text has changed. Reload the page and review it again.' });
    }
    if (!body.data.liveness.blinkDetected) {
      return reply.code(422).send({ error: 'LIVENESS_REQUIRED', message: 'The live blink check did not pass. Ask the employee to blink once and try again.' });
    }

    const [employee] = await db.select({ id: employeeProfiles.id, status: employeeProfiles.status })
      .from(employeeProfiles)
      .where(and(eq(employeeProfiles.id, params.data.id), eq(employeeProfiles.organisationId, organisationId)))
      .limit(1);
    if (!employee) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee not found.' });
    if (employee.status !== 'ACTIVE') return reply.code(409).send({ error: 'EMPLOYEE_INACTIVE', message: 'Activate the employee before enrolling their face.' });

    const now = new Date();
    try {
      const result = await db.transaction(async tx => {
        const [existing] = await tx.select({ id: employeeFaceProfiles.id })
          .from(employeeFaceProfiles)
          .where(and(eq(employeeFaceProfiles.employeeId, employee.id), eq(employeeFaceProfiles.isActive, true)))
          .limit(1);

        if (existing) {
          await tx.update(employeeFaceProfiles)
            .set({ isActive: false, retiredAt: now, updatedAt: now })
            .where(eq(employeeFaceProfiles.id, existing.id));
        }

        const [profile] = await tx.insert(employeeFaceProfiles).values({
          organisationId,
          employeeId: employee.id,
          faceVector: body.data.embedding,
          modelVersion: body.data.modelVersion,
          embeddingVersion: body.data.embeddingVersion,
          enrollmentStatus: 'ENROLLED',
          enrolledByUserId: request.authUserId!,
          enrolledAt: now,
        }).returning({
          id: employeeFaceProfiles.id,
          enrollmentStatus: employeeFaceProfiles.enrollmentStatus,
          modelVersion: employeeFaceProfiles.modelVersion,
          embeddingVersion: employeeFaceProfiles.embeddingVersion,
          enrolledAt: employeeFaceProfiles.enrolledAt,
          lastVerifiedAt: employeeFaceProfiles.lastVerifiedAt,
        });

        return { ...profile, status: profile.enrollmentStatus };
      });
      publishOrganisationUpdate(organisationId, ['employees'], request.headers['x-presence-client-id']);
      return reply.code(201).send(result);
    } catch (error) {
      request.log.error({ err: error }, 'Face enrollment failed');
      throw error;
    }
  });
}
