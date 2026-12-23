import { z } from 'zod';
import { faceEmbeddingSchema } from '../biometric/enrollment.schema.js';
import { blinkLivenessSchema } from '../biometric/liveness.schema.js';

export const attendanceDateSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const localTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export const manualAttendanceSchema = z.object({
  assignmentId: z.string().uuid(),
  status: z.enum(['PRESENT', 'HALF_SHIFT', 'ABSENT']),
  arrivalTime: localTimeSchema.optional(),
  departureTime: localTimeSchema.optional(),
}).superRefine((value, context) => {
  const hasArrival = Boolean(value.arrivalTime);
  const hasDeparture = Boolean(value.departureTime);
  if (value.status === 'ABSENT' && (hasArrival || hasDeparture)) {
    context.addIssue({ code: 'custom', message: 'Absent attendance cannot include arrival or departure times.' });
  }
  if (value.status !== 'ABSENT' && (!hasArrival || !hasDeparture)) {
    context.addIssue({ code: 'custom', message: 'Present and half-shift attendance require arrival and departure times.' });
  }
});

export const attendanceVerificationTypeSchema = z.enum(['ARRIVAL', 'DEPARTURE']);

const attendanceLocationSchema = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  accuracyMeters: z.number().finite().min(0).max(10_000),
});

export const attendanceChallengeSchema = z.object({
  organisationId: z.string().uuid(),
  assignmentId: z.string().uuid(),
  verificationType: attendanceVerificationTypeSchema,
});

export const attendanceClockSchema = attendanceChallengeSchema.extend({
  challengeNonce: z.string().trim().min(16).max(200),
  embedding: faceEmbeddingSchema,
  modelVersion: z.string().trim().min(1).max(120),
  embeddingVersion: z.string().trim().min(1).max(80),
  location: attendanceLocationSchema,
  liveness: blinkLivenessSchema,
});
