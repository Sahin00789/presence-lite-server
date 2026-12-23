import { and, eq, gt, isNotNull, lt, ne } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { assignShifts, premises, premisesShifts } from '../../db/schema.js';
import { localDate, shiftDurationMinutes } from '../../core/date.js';
import type { createShiftSchema, updateShiftSchema } from './schema.js';
import type { z } from 'zod';

type CreateShift = z.infer<typeof createShiftSchema>;
type UpdateShift = z.infer<typeof updateShiftSchema>;

type ShiftRow = {
  id: string;
  shiftName: string;
  dayName: string;
  startTime: string;
  endTime: string;
  fullShiftThresholdMinutes: number;
  halfShiftThresholdMinutes: number;
  isActive: boolean;
};

export type ShiftMutationResult =
  | { type: 'ok'; shift: ShiftRow }
  | { type: 'premises-required' }
  | { type: 'not-found' }
  | { type: 'overlap' }
  | { type: 'invalid-thresholds' }
  | { type: 'invalid-time-range' };

export type DeleteShiftResult =
  | { type: 'ok' }
  | { type: 'not-found' }
  | { type: 'in-use' };

const shiftReturning = {
  id: premisesShifts.id,
  shiftName: premisesShifts.shiftName,
  dayName: premisesShifts.dayName,
  startTime: premisesShifts.startTime,
  endTime: premisesShifts.endTime,
  fullShiftThresholdMinutes: premisesShifts.fullShiftThresholdMinutes,
  halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes,
  isActive: premisesShifts.isActive,
};

async function overlapsActiveShift(
  organisationId: string,
  premisesId: string,
  dayName: string,
  startTime: string,
  endTime: string,
  excludeShiftId?: string,
) {
  const [overlap] = await db.select({ id: premisesShifts.id }).from(premisesShifts)
    .where(and(
      eq(premisesShifts.organisationId, organisationId),
      eq(premisesShifts.premisesId, premisesId),
      eq(premisesShifts.dayName, dayName),
      eq(premisesShifts.isActive, true),
      lt(premisesShifts.startTime, endTime),
      gt(premisesShifts.endTime, startTime),
      ...(excludeShiftId ? [ne(premisesShifts.id, excludeShiftId)] : []),
    ))
    .limit(1);
  return Boolean(overlap);
}

export async function listShifts(organisationId: string) {
  return db.select({
    premisesId: premisesShifts.premisesId,
    ...shiftReturning,
  }).from(premisesShifts).where(eq(premisesShifts.organisationId, organisationId))
    .orderBy(premisesShifts.dayName, premisesShifts.startTime);
}

export async function createShift(organisationId: string, value: CreateShift): Promise<ShiftMutationResult> {
  const [location] = await db.select({ id: premises.id }).from(premises)
    .where(eq(premises.organisationId, organisationId)).limit(1);
  if (!location) return { type: 'premises-required' };

  const fullShiftThresholdMinutes = shiftDurationMinutes(value.startTime, value.endTime);
  if (fullShiftThresholdMinutes <= 0) return { type: 'invalid-time-range' };
  if (value.halfShiftThresholdMinutes > fullShiftThresholdMinutes) return { type: 'invalid-thresholds' };
  if (await overlapsActiveShift(organisationId, location.id, value.dayName, value.startTime, value.endTime)) {
    return { type: 'overlap' };
  }

  const [shift] = await db.insert(premisesShifts)
    .values({
      ...value,
      fullShiftThresholdMinutes,
      premisesId: location.id,
      organisationId,
    })
    .returning(shiftReturning);
  return { type: 'ok', shift };
}

export async function updateShift(organisationId: string, shiftId: string, value: UpdateShift): Promise<ShiftMutationResult> {
  const [current] = await db.select({
    premisesId: premisesShifts.premisesId,
    dayName: premisesShifts.dayName,
    startTime: premisesShifts.startTime,
    endTime: premisesShifts.endTime,
    fullShiftThresholdMinutes: premisesShifts.fullShiftThresholdMinutes,
    halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes,
    isActive: premisesShifts.isActive,
  }).from(premisesShifts)
    .where(and(eq(premisesShifts.id, shiftId), eq(premisesShifts.organisationId, organisationId)))
    .limit(1);
  if (!current) return { type: 'not-found' };

  const timesChanged = value.startTime !== undefined || value.endTime !== undefined;
  const startTime = value.startTime ?? current.startTime;
  const endTime = value.endTime ?? current.endTime;
  const fullShiftThresholdMinutes = timesChanged
    ? shiftDurationMinutes(startTime, endTime)
    : current.fullShiftThresholdMinutes;
  if (timesChanged && fullShiftThresholdMinutes <= 0) return { type: 'invalid-time-range' };
  if (!timesChanged && fullShiftThresholdMinutes <= 0 && value.isActive !== false) return { type: 'invalid-time-range' };
  const halfShiftThresholdMinutes = value.halfShiftThresholdMinutes ?? current.halfShiftThresholdMinutes;
  if (halfShiftThresholdMinutes > fullShiftThresholdMinutes) return { type: 'invalid-thresholds' };
  const isActive = value.isActive ?? current.isActive;
  const scheduleChanged = timesChanged || value.dayName !== undefined || value.isActive === true;
  if (isActive && scheduleChanged && await overlapsActiveShift(
    organisationId,
    current.premisesId,
    value.dayName ?? current.dayName,
    startTime,
    endTime,
    shiftId,
  )) {
    return { type: 'overlap' };
  }

  const [shift] = await db.update(premisesShifts).set({
    ...value,
    ...(timesChanged ? { fullShiftThresholdMinutes } : {}),
  })
    .where(and(eq(premisesShifts.id, shiftId), eq(premisesShifts.organisationId, organisationId)))
    .returning(shiftReturning);
  if (!shift) return { type: 'not-found' };

  if (value.isActive === false) {
    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(eq(premises.organisationId, organisationId))
      .limit(1);
    if (location) {
      const today = localDate(new Date(), location.timezone);
      await db.update(assignShifts)
        .set({ status: 'INACTIVE' })
        .where(and(
          eq(assignShifts.organisationId, organisationId),
          eq(assignShifts.premisesShiftId, shiftId),
          eq(assignShifts.status, 'ACTIVE'),
          isNotNull(assignShifts.employeeShiftScheduleId),
          gt(assignShifts.workDate, today),
        ));
    }
  }
  return { type: 'ok', shift };
}

export async function deleteShift(organisationId: string, shiftId: string): Promise<DeleteShiftResult> {
  const [existing] = await db.select({ id: premisesShifts.id }).from(premisesShifts)
    .where(and(eq(premisesShifts.id, shiftId), eq(premisesShifts.organisationId, organisationId)))
    .limit(1);
  if (!existing) return { type: 'not-found' };

  const [assigned] = await db.select({ id: assignShifts.id }).from(assignShifts)
    .where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.premisesShiftId, shiftId),
    ))
    .limit(1);
  if (assigned) return { type: 'in-use' };

  const [deleted] = await db.delete(premisesShifts)
    .where(and(eq(premisesShifts.id, shiftId), eq(premisesShifts.organisationId, organisationId)))
    .returning({ id: premisesShifts.id });
  if (!deleted) return { type: 'not-found' };
  return { type: 'ok' };
}
