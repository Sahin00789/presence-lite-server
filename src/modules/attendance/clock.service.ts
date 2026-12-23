import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull, lt } from 'drizzle-orm';
import { db } from '../../db/index.js';
import {
  assignShifts,
  biometricVerificationChallenges,
  employeeAttendance,
  employeeFaceProfiles,
  employeeProfiles,
  premises,
  premisesShifts,
} from '../../db/schema.js';
import { matchEmployeeFace } from '../biometric/verification.service.js';
import type { BlinkLivenessAttestation } from '../biometric/liveness.schema.js';

const CHALLENGE_LIFETIME_MS = 5 * 60_000;
// Arrival opens shortly before the shift and closes at the scheduled end.
const ARRIVAL_EARLY_MS = 30 * 60_000;
// Departure keeps the late clock-out grace so an end-of-day clock-out is not lost.
const DEPARTURE_GRACE_MS = 12 * 60 * 60_000;
const MAX_GPS_BENEFIT_METERS = 100;

export type AttendanceVerificationType = 'ARRIVAL' | 'DEPARTURE';
export type FaceSummary = { status: string; enrolledAt: Date | null; lastVerifiedAt: Date | null };

export type ChallengeOutcome =
  | { type: 'created'; nonce: string; expiresAt: Date; face: FaceSummary }
  | { type: 'employee-unavailable' }
  | { type: 'assignment-unavailable' }
  | { type: 'outside-window' }
  | { type: 'already-arrived' }
  | { type: 'not-arrived' }
  | { type: 'already-departed' }
  | { type: 'on-leave' }
  | { type: 'face-not-enrolled' };

export type ClockRejection =
  | 'employee-unavailable'
  | 'assignment-unavailable'
  | 'outside-window'
  | 'already-arrived'
  | 'not-arrived'
  | 'already-departed'
  | 'on-leave'
  | 'face-not-enrolled'
  | 'face-model-mismatch'
  | 'face-match-failed'
  | 'liveness-failed'
  | 'outside-premises'
  | 'invalid-challenge';

export type ClockAttendance = {
  id: string;
  status: string | null;
  clockInAt: string | null;
  clockOutAt: string | null;
  workedMinutes: number | null;
  lateMinutes: number | null;
  earlyDepartureMinutes: number | null;
};

export type ClockOutcome =
  | {
      type: 'recorded';
      attendance: ClockAttendance;
      verification: { status: 'PASSED'; faceMatchScore: number; distanceMeters: number; workplaceStatus: 'WITHIN_RADIUS' };
    }
  | {
      type: 'rejected';
      reason: ClockRejection;
      distanceMeters?: number;
      radiusMeters?: number;
      faceMatchScore?: number;
    };

export type ChallengeInput = {
  organisationId: string;
  userId: string;
  assignmentId: string;
  verificationType: AttendanceVerificationType;
};

export type ClockInput = ChallengeInput & {
  challengeNonce: string;
  embedding: number[];
  modelVersion: string;
  embeddingVersion: string;
  location: { latitude: number; longitude: number; accuracyMeters: number };
  liveness: BlinkLivenessAttestation;
};

const failureMessages: Record<ClockRejection, string> = {
  'employee-unavailable': 'An active employee profile is required.',
  'assignment-unavailable': 'The selected shift assignment is not available.',
  'outside-window': 'This shift is not open for attendance right now.',
  'already-arrived': 'Arrival has already been recorded for this shift.',
  'not-arrived': 'Record your verified arrival before departing.',
  'already-departed': 'Departure has already been recorded for this shift.',
  'on-leave': 'Approved leave is recorded for this shift.',
  'face-not-enrolled': 'Your face is not enrolled. Ask your owner to enroll it before recording attendance.',
  'face-model-mismatch': 'Your face enrollment uses an older model. Ask your owner to re-enroll your face.',
  'face-match-failed': 'The captured face did not match your enrolled face. Try again in better light.',
  'liveness-failed': 'The blink liveness check did not pass. Blink once and try again.',
  'outside-premises': 'You are outside the workplace attendance radius.',
  'invalid-challenge': 'This verification request expired. Start again.',
};

export function rejectionMessage(reason: ClockRejection) {
  return failureMessages[reason];
}

function hashNonce(nonce: string) {
  return createHash('sha256').update(nonce).digest('hex');
}

function withinClockWindow(now: Date, scheduledStart: Date, scheduledEnd: Date, verificationType: AttendanceVerificationType) {
  if (now.getTime() < scheduledStart.getTime() - ARRIVAL_EARLY_MS) return false;
  const latest = verificationType === 'ARRIVAL'
    ? scheduledEnd.getTime()
    : scheduledEnd.getTime() + DEPARTURE_GRACE_MS;
  return now.getTime() <= latest;
}

function haversineMeters(latitude: number, longitude: number, otherLatitude: number, otherLongitude: number) {
  const earthRadius = 6_371_000;
  const toRadians = (value: number) => (value * Math.PI) / 180;
  const deltaLatitude = toRadians(otherLatitude - latitude);
  const deltaLongitude = toRadians(otherLongitude - longitude);
  const a = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(toRadians(latitude)) * Math.cos(toRadians(otherLatitude)) * Math.sin(deltaLongitude / 2) ** 2;
  return earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function iso(value: Date | null) {
  return value?.toISOString() ?? null;
}

async function findEmployee(userId: string, organisationId: string) {
  const [employee] = await db.select({ id: employeeProfiles.id, status: employeeProfiles.status })
    .from(employeeProfiles)
    .where(and(eq(employeeProfiles.userId, userId), eq(employeeProfiles.organisationId, organisationId)))
    .limit(1);
  return employee;
}

async function findAssignment(organisationId: string, employeeId: string, assignmentId: string) {
  const [assignment] = await db.select({
    id: assignShifts.id,
    status: assignShifts.status,
    scheduledStart: assignShifts.scheduledStart,
    scheduledEnd: assignShifts.scheduledEnd,
    fullShiftThresholdMinutes: premisesShifts.fullShiftThresholdMinutes,
    halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes,
    premisesLatitude: premises.latitude,
    premisesLongitude: premises.longitude,
    allowedRadiusMeters: premises.allowedRadiusMeters,
    attendanceId: employeeAttendance.id,
    attendanceStatus: employeeAttendance.status,
    clockInAt: employeeAttendance.clockInAt,
    clockOutAt: employeeAttendance.clockOutAt,
  })
    .from(assignShifts)
    .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
    .innerJoin(premises, eq(premises.id, premisesShifts.premisesId))
    .leftJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
    .where(and(
      eq(assignShifts.id, assignmentId),
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.employeeId, employeeId),
    ))
    .limit(1);
  return assignment;
}

async function findFaceProfile(organisationId: string, employeeId: string) {
  const [face] = await db.select({
    id: employeeFaceProfiles.id,
    status: employeeFaceProfiles.enrollmentStatus,
    enrolledAt: employeeFaceProfiles.enrolledAt,
    lastVerifiedAt: employeeFaceProfiles.lastVerifiedAt,
  })
    .from(employeeFaceProfiles)
    .where(and(
      eq(employeeFaceProfiles.organisationId, organisationId),
      eq(employeeFaceProfiles.employeeId, employeeId),
      eq(employeeFaceProfiles.isActive, true),
    ))
    .limit(1);
  return face;
}

export async function createAttendanceChallenge(input: ChallengeInput): Promise<ChallengeOutcome> {
  const employee = await findEmployee(input.userId, input.organisationId);
  if (!employee || employee.status !== 'ACTIVE') return { type: 'employee-unavailable' };

  const assignment = await findAssignment(input.organisationId, employee.id, input.assignmentId);
  if (!assignment || assignment.status !== 'ACTIVE') return { type: 'assignment-unavailable' };
  if (!withinClockWindow(new Date(), assignment.scheduledStart, assignment.scheduledEnd, input.verificationType)) return { type: 'outside-window' };

  if (input.verificationType === 'ARRIVAL') {
    if (assignment.attendanceStatus === 'LEAVE') return { type: 'on-leave' };
    if (assignment.clockInAt) return { type: 'already-arrived' };
  } else {
    if (!assignment.clockInAt) return { type: 'not-arrived' };
    if (assignment.clockOutAt) return { type: 'already-departed' };
  }

  const face = await findFaceProfile(input.organisationId, employee.id);
  if (!face || face.status !== 'ENROLLED') return { type: 'face-not-enrolled' };

  const nonce = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + CHALLENGE_LIFETIME_MS);
  await db.transaction(async tx => {
    // Remove expired/unused challenges for this employee to prevent row buildup.
    await tx.delete(biometricVerificationChallenges).where(and(
      eq(biometricVerificationChallenges.employeeId, employee.id),
      lt(biometricVerificationChallenges.expiresAt, new Date()),
    ));
    await tx.insert(biometricVerificationChallenges).values({
      organisationId: input.organisationId,
      employeeId: employee.id,
      shiftAssignmentId: assignment.id,
      verificationType: input.verificationType,
      nonceHash: hashNonce(nonce),
      expiresAt,
    });
  });

  return {
    type: 'created',
    nonce,
    expiresAt,
    face: { status: face.status, enrolledAt: face.enrolledAt, lastVerifiedAt: face.lastVerifiedAt },
  };
}

export async function recordAttendanceEvent(input: ClockInput): Promise<ClockOutcome> {
  const now = new Date();
  const employee = await findEmployee(input.userId, input.organisationId);
  if (!employee || employee.status !== 'ACTIVE') return { type: 'rejected', reason: 'employee-unavailable' };
  if (!input.liveness.blinkDetected) return { type: 'rejected', reason: 'liveness-failed' };

  const assignment = await findAssignment(input.organisationId, employee.id, input.assignmentId);
  if (!assignment || assignment.status !== 'ACTIVE') return { type: 'rejected', reason: 'assignment-unavailable' };
  if (!withinClockWindow(now, assignment.scheduledStart, assignment.scheduledEnd, input.verificationType)) return { type: 'rejected', reason: 'outside-window' };

  if (input.verificationType === 'ARRIVAL') {
    if (assignment.attendanceStatus === 'LEAVE') return { type: 'rejected', reason: 'on-leave' };
    if (assignment.clockInAt) return { type: 'rejected', reason: 'already-arrived' };
  } else {
    if (!assignment.clockInAt) return { type: 'rejected', reason: 'not-arrived' };
    if (assignment.clockOutAt) return { type: 'rejected', reason: 'already-departed' };
  }

  const nonceHash = hashNonce(input.challengeNonce);
  const [challenge] = await db.select({
    id: biometricVerificationChallenges.id,
    expiresAt: biometricVerificationChallenges.expiresAt,
  })
    .from(biometricVerificationChallenges)
    .where(and(
      eq(biometricVerificationChallenges.nonceHash, nonceHash),
      eq(biometricVerificationChallenges.organisationId, input.organisationId),
      eq(biometricVerificationChallenges.employeeId, employee.id),
      eq(biometricVerificationChallenges.shiftAssignmentId, input.assignmentId),
      eq(biometricVerificationChallenges.verificationType, input.verificationType),
    ))
    .limit(1);
  if (!challenge || challenge.expiresAt.getTime() <= now.getTime()) {
    return { type: 'rejected', reason: 'invalid-challenge' };
  }

  const face = await matchEmployeeFace(
    input.organisationId,
    employee.id,
    input.embedding,
    input.modelVersion,
    input.embeddingVersion,
  );

  let rejection: ClockRejection | null = null;
  let faceMatchScore: number | null = null;
  let faceProfileId: string | null = null;
  if (face.status === 'NOT_ENROLLED') rejection = 'face-not-enrolled';
  else if (face.status === 'MODEL_MISMATCH') rejection = 'face-model-mismatch';
  else {
    faceProfileId = face.profileId;
    faceMatchScore = face.score;
    if (face.status === 'REJECTED') rejection = 'face-match-failed';
  }

  const distanceMeters = haversineMeters(
    input.location.latitude,
    input.location.longitude,
    Number(assignment.premisesLatitude),
    Number(assignment.premisesLongitude),
  );
  const radiusMeters = assignment.allowedRadiusMeters;
  const effectiveDistance = Math.max(0, distanceMeters - Math.min(input.location.accuracyMeters, MAX_GPS_BENEFIT_METERS));
  const withinPremises = effectiveDistance <= radiusMeters;
  if (!rejection && !withinPremises) rejection = 'outside-premises';

  const workplaceStatus = withinPremises ? 'WITHIN_RADIUS' as const : 'OUTSIDE_RADIUS' as const;
  const gpsLatitude = input.location.latitude.toFixed(7);
  const gpsLongitude = input.location.longitude.toFixed(7);
  const gpsAccuracy = input.location.accuracyMeters.toFixed(2);

  return db.transaction(async tx => {
    // Atomic consume: delete the challenge so it cannot be replayed and no dead rows accumulate.
    const [consumed] = await tx.delete(biometricVerificationChallenges)
      .where(eq(biometricVerificationChallenges.id, challenge.id))
      .returning({ id: biometricVerificationChallenges.id });
    if (!consumed) return { type: 'rejected', reason: 'invalid-challenge' } as const;

    if (rejection) {
      return {
        type: 'rejected',
        reason: rejection,
        distanceMeters: Math.round(distanceMeters),
        radiusMeters,
        faceMatchScore: faceMatchScore ?? undefined,
      } as const;
    }

    if (input.verificationType === 'ARRIVAL') {
      const lateMinutes = Math.max(0, Math.round((now.getTime() - assignment.scheduledStart.getTime()) / 60_000));
      const [created] = await tx.insert(employeeAttendance).values({
        organisationId: input.organisationId,
        shiftAssignmentId: assignment.id,
        status: 'PRESENT',
        clockInAt: now,
        scheduledEndAt: assignment.scheduledEnd,
        arrivalLatitude: gpsLatitude,
        arrivalLongitude: gpsLongitude,
        arrivalAccuracyMeters: Math.round(input.location.accuracyMeters),
        arrivalDistanceMeters: Math.round(distanceMeters),
        lateMinutes,
      }).onConflictDoNothing().returning({
        id: employeeAttendance.id,
        status: employeeAttendance.status,
        clockInAt: employeeAttendance.clockInAt,
        clockOutAt: employeeAttendance.clockOutAt,
        workedMinutes: employeeAttendance.workedMinutes,
        lateMinutes: employeeAttendance.lateMinutes,
        earlyDepartureMinutes: employeeAttendance.earlyDepartureMinutes,
      });
      if (!created) return { type: 'rejected', reason: 'already-arrived' } as const;

      await tx.update(employeeFaceProfiles)
        .set({ lastVerifiedAt: now, updatedAt: now })
        .where(eq(employeeFaceProfiles.id, faceProfileId!));

      return {
        type: 'recorded',
        attendance: {
          id: created.id,
          status: created.status,
          clockInAt: iso(created.clockInAt),
          clockOutAt: iso(created.clockOutAt),
          workedMinutes: created.workedMinutes,
          lateMinutes: created.lateMinutes,
          earlyDepartureMinutes: created.earlyDepartureMinutes,
        },
        verification: {
          status: 'PASSED',
          faceMatchScore: faceMatchScore ?? 0,
          distanceMeters: Math.round(distanceMeters),
          workplaceStatus: 'WITHIN_RADIUS',
        },
      } as const;
    }

    const clockInAt = assignment.clockInAt!;
    const workedMinutes = Math.max(0, Math.round((now.getTime() - clockInAt.getTime()) / 60_000));
    const earlyDepartureMinutes = Math.max(0, Math.round((assignment.scheduledEnd.getTime() - now.getTime()) / 60_000));
    // Provisional status; attendance finalization can still resolve short or missing-departure cases.
    const status = assignment.fullShiftThresholdMinutes > 0 && workedMinutes >= assignment.fullShiftThresholdMinutes
      ? 'PRESENT'
      : assignment.halfShiftThresholdMinutes > 0 && workedMinutes >= assignment.halfShiftThresholdMinutes
        ? 'HALF_SHIFT'
        : 'PRESENT';

    const [updated] = await tx.update(employeeAttendance).set({
      status,
      clockOutAt: now,
      departureLatitude: gpsLatitude,
      departureLongitude: gpsLongitude,
      departureAccuracyMeters: Math.round(input.location.accuracyMeters),
      departureDistanceMeters: Math.round(distanceMeters),
      departureLocationStatus: workplaceStatus,
      workedMinutes,
      earlyDepartureMinutes,
      updatedAt: now,
    })
      .where(and(
        eq(employeeAttendance.id, assignment.attendanceId!),
        isNull(employeeAttendance.clockOutAt),
      ))
      .returning({
        id: employeeAttendance.id,
        status: employeeAttendance.status,
        clockInAt: employeeAttendance.clockInAt,
        clockOutAt: employeeAttendance.clockOutAt,
        workedMinutes: employeeAttendance.workedMinutes,
        lateMinutes: employeeAttendance.lateMinutes,
        earlyDepartureMinutes: employeeAttendance.earlyDepartureMinutes,
      });
    if (!updated) return { type: 'rejected', reason: 'already-departed' } as const;

    await tx.update(employeeFaceProfiles)
      .set({ lastVerifiedAt: now, updatedAt: now })
      .where(eq(employeeFaceProfiles.id, faceProfileId!));

    return {
      type: 'recorded',
      attendance: {
        id: updated.id,
        status: updated.status,
        clockInAt: iso(updated.clockInAt),
        clockOutAt: iso(updated.clockOutAt),
        workedMinutes: updated.workedMinutes,
        lateMinutes: updated.lateMinutes,
        earlyDepartureMinutes: updated.earlyDepartureMinutes,
      },
      verification: {
        status: 'PASSED',
        faceMatchScore: faceMatchScore ?? 0,
        distanceMeters: Math.round(distanceMeters),
        workplaceStatus: 'WITHIN_RADIUS',
      },
    } as const;
  });
}
