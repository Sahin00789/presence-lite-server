import { and, eq, gt, gte, lt, lte, ne } from 'drizzle-orm';
import { ownerOrganisation } from '../../core/tenant.js';
import { businessWeekday, datesBetween, localDate, zonedDateTimeToUtc } from '../../core/date.js';
import { db } from '../../db/index.js';
import {
  assignShifts,
  employeeEarningLedger,
  employeeProfiles,
  employeeShiftSchedules,
  holidays,
  overtimeAssignments,
  premises,
  premisesShifts,
} from '../../db/schema.js';
import type { createOvertimeSchema, manualOvertimeCompletionSchema, updateOvertimeSchema } from './schema.js';
import type { z } from 'zod';

type CreateOvertime = z.infer<typeof createOvertimeSchema>;
type UpdateOvertime = z.infer<typeof updateOvertimeSchema>;
type ManualOvertimeCompletion = z.infer<typeof manualOvertimeCompletionSchema>;

const returnFields = {
  id: overtimeAssignments.id,
  organisationId: overtimeAssignments.organisationId,
  employeeId: overtimeAssignments.employeeId,
  workDate: overtimeAssignments.workDate,
  scheduledStart: overtimeAssignments.scheduledStart,
  scheduledEnd: overtimeAssignments.scheduledEnd,
  actualStart: overtimeAssignments.actualStart,
  actualEnd: overtimeAssignments.actualEnd,
  overtimePay: overtimeAssignments.overtimePay,
  status: overtimeAssignments.status,
  notes: overtimeAssignments.notes,
  cancellationReason: overtimeAssignments.cancellationReason,
};

export async function listOvertime(organisationId: string, from?: string, to?: string, employeeId?: string) {
  return db.select(returnFields).from(overtimeAssignments).where(and(
    eq(overtimeAssignments.organisationId, organisationId),
    ...(from ? [gte(overtimeAssignments.workDate, from)] : []),
    ...(to ? [lte(overtimeAssignments.workDate, to)] : []),
    ...(employeeId ? [eq(overtimeAssignments.employeeId, employeeId)] : []),
  )).orderBy(overtimeAssignments.workDate, overtimeAssignments.scheduledStart);
}

export async function listOvertimeForEmployee(userId: string) {
  const [employee] = await db.select({
    id: employeeProfiles.id,
    organisationId: employeeProfiles.organisationId,
  }).from(employeeProfiles)
    .where(and(
      eq(employeeProfiles.userId, userId),
      eq(employeeProfiles.status, 'ACTIVE'),
    ))
    .limit(1);
  if (!employee) return null;
  return listOvertime(employee.organisationId, undefined, undefined, employee.id);
}

async function overlapsExisting(
  organisationId: string,
  employeeId: string,
  start: Date,
  end: Date,
  timeZone: string,
  excludeOvertimeId?: string,
) {
  const [regular] = await db.select({ id: assignShifts.id }).from(assignShifts)
    .where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.employeeId, employeeId),
      eq(assignShifts.status, 'ACTIVE'),
      lt(assignShifts.scheduledStart, end),
      gt(assignShifts.scheduledEnd, start),
    )).limit(1);
  if (regular) return true;

  const firstDate = localDate(start, timeZone);
  const lastDate = localDate(end, timeZone);
  const days = datesBetween(firstDate, lastDate);
  const lastCheckedDate = days.at(-1) ?? lastDate;
  const [scheduleRows, holidayRows] = await Promise.all([
    db.select({
      effectiveFrom: employeeShiftSchedules.effectiveFrom,
      dayName: premisesShifts.dayName,
      startTime: premisesShifts.startTime,
      endTime: premisesShifts.endTime,
    }).from(employeeShiftSchedules)
      .innerJoin(premisesShifts, eq(premisesShifts.id, employeeShiftSchedules.premisesShiftId))
      .where(and(
        eq(employeeShiftSchedules.organisationId, organisationId),
        eq(employeeShiftSchedules.employeeId, employeeId),
        eq(employeeShiftSchedules.status, 'ACTIVE'),
        eq(premisesShifts.isActive, true),
        lte(employeeShiftSchedules.effectiveFrom, lastCheckedDate),
      )),
    db.select({ date: holidays.holidayDate }).from(holidays)
      .where(and(
        eq(holidays.organisationId, organisationId),
        gte(holidays.holidayDate, firstDate),
        lte(holidays.holidayDate, lastCheckedDate),
      )),
  ]);
  const holidayDates = new Set(holidayRows.map(row => row.date));

  for (const date of days) {
    if (holidayDates.has(date)) continue;
    const weekday = businessWeekday(date);
    for (const schedule of scheduleRows) {
      if (schedule.effectiveFrom > date || schedule.dayName !== weekday) continue;
      const shiftStart = zonedDateTimeToUtc(date, schedule.startTime.slice(0, 5), timeZone);
      const shiftEnd = zonedDateTimeToUtc(date, schedule.endTime.slice(0, 5), timeZone);
      if (start < shiftEnd && end > shiftStart) return true;
    }
  }

  const overlaps = await db.select({ id: overtimeAssignments.id }).from(overtimeAssignments)
    .where(and(
      eq(overtimeAssignments.organisationId, organisationId),
      eq(overtimeAssignments.employeeId, employeeId),
      ne(overtimeAssignments.status, 'CANCELLED'),
      ...(excludeOvertimeId ? [ne(overtimeAssignments.id, excludeOvertimeId)] : []),
      lt(overtimeAssignments.scheduledStart, end),
      gt(overtimeAssignments.scheduledEnd, start),
    )).limit(1);
  return overlaps.length > 0;
}

export async function createOvertime(organisationId: string, userId: string, value: CreateOvertime) {
  const [employee] = await db.select({ id: employeeProfiles.id }).from(employeeProfiles)
    .where(and(eq(employeeProfiles.id, value.employeeId), eq(employeeProfiles.organisationId, organisationId), eq(employeeProfiles.status, 'ACTIVE')))
    .limit(1);
  if (!employee) return { type: 'employee-not-found' as const };
  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId)).limit(1);
  if (!location) return { type: 'premises-required' as const };
  const start = new Date(value.scheduledStart);
  const end = new Date(value.scheduledEnd);
  if (end <= start) return { type: 'invalid-interval' as const };
  if (localDate(start, location.timezone) !== value.workDate) return { type: 'work-date-mismatch' as const };
  if (await overlapsExisting(organisationId, employee.id, start, end, location.timezone)) return { type: 'overlap' as const };
  const [assignment] = await db.insert(overtimeAssignments).values({
    organisationId,
    employeeId: employee.id,
    workDate: value.workDate,
    scheduledStart: start,
    scheduledEnd: end,
    overtimePay: value.overtimePay,
    notes: value.notes ?? null,
    createdByUserId: userId,
  }).returning(returnFields);
  return { type: 'created' as const, assignment };
}

export async function updateOvertime(organisationId: string, overtimeId: string, value: UpdateOvertime) {
  const [existing] = await db.select({
    id: overtimeAssignments.id,
    employeeId: overtimeAssignments.employeeId,
    workDate: overtimeAssignments.workDate,
    status: overtimeAssignments.status,
    scheduledStart: overtimeAssignments.scheduledStart,
    scheduledEnd: overtimeAssignments.scheduledEnd,
  }).from(overtimeAssignments)
    .where(and(eq(overtimeAssignments.id, overtimeId), eq(overtimeAssignments.organisationId, organisationId)))
    .limit(1);
  if (!existing) return { type: 'not-found' as const };
  if (existing.status !== 'SCHEDULED') return { type: 'not-editable' as const };
  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId)).limit(1);
  if (!location) return { type: 'premises-required' as const };
  const start = value.scheduledStart ? new Date(value.scheduledStart) : existing.scheduledStart;
  const end = value.scheduledEnd ? new Date(value.scheduledEnd) : existing.scheduledEnd;
  if (end <= start) return { type: 'invalid-interval' as const };
  if (localDate(start, location.timezone) !== existing.workDate) return { type: 'work-date-mismatch' as const };
  if (await overlapsExisting(organisationId, existing.employeeId, start, end, location.timezone, overtimeId)) return { type: 'overlap' as const };
  const [assignment] = await db.update(overtimeAssignments)
    .set({ ...value, scheduledStart: start, scheduledEnd: end, updatedAt: new Date() })
    .where(and(eq(overtimeAssignments.id, overtimeId), eq(overtimeAssignments.organisationId, organisationId), eq(overtimeAssignments.status, 'SCHEDULED')))
    .returning(returnFields);
  return assignment ? { type: 'updated' as const, assignment } : { type: 'not-editable' as const };
}

async function canManageOrWorkOnOvertime(userId: string, organisationId: string, employeeId: string) {
  if (await ownerOrganisation(userId) === organisationId) return true;
  const [employee] = await db.select({ id: employeeProfiles.id }).from(employeeProfiles)
    .where(and(
      eq(employeeProfiles.id, employeeId),
      eq(employeeProfiles.organisationId, organisationId),
      eq(employeeProfiles.userId, userId),
      eq(employeeProfiles.status, 'ACTIVE'),
    )).limit(1);
  return Boolean(employee);
}

export async function startOvertime(userId: string, overtimeId: string) {
  const [existing] = await db.select().from(overtimeAssignments).where(eq(overtimeAssignments.id, overtimeId)).limit(1);
  if (!existing) return { type: 'not-found' as const };
  if (!await canManageOrWorkOnOvertime(userId, existing.organisationId, existing.employeeId)) return { type: 'forbidden' as const };
  if (existing.status === 'IN_PROGRESS') return { type: 'started' as const, assignment: existing };
  if (existing.status !== 'SCHEDULED') return { type: 'not-startable' as const };
  const now = new Date();
  const [assignment] = await db.update(overtimeAssignments)
    .set({ status: 'IN_PROGRESS', actualStart: now, updatedAt: now })
    .where(and(eq(overtimeAssignments.id, overtimeId), eq(overtimeAssignments.status, 'SCHEDULED')))
    .returning(returnFields);
  return assignment ? { type: 'started' as const, assignment } : { type: 'not-startable' as const };
}

export async function completeOvertime(userId: string, overtimeId: string) {
  return db.transaction(async tx => {
    const [existing] = await tx.select().from(overtimeAssignments)
      .where(eq(overtimeAssignments.id, overtimeId))
      .limit(1);
    if (!existing) return { type: 'not-found' as const };
    if (!await canManageOrWorkOnOvertime(userId, existing.organisationId, existing.employeeId)) return { type: 'forbidden' as const };
    if (existing.status === 'COMPLETED') return { type: 'completed' as const, assignment: existing };
    if (existing.status !== 'IN_PROGRESS' || !existing.actualStart) return { type: 'not-in-progress' as const };
    const completedAt = new Date();
    const [assignment] = await tx.update(overtimeAssignments)
      .set({ status: 'COMPLETED', actualEnd: completedAt, completedByUserId: userId, updatedAt: completedAt })
      .where(and(eq(overtimeAssignments.id, overtimeId), eq(overtimeAssignments.status, 'IN_PROGRESS')))
      .returning(returnFields);
    if (!assignment) return { type: 'not-in-progress' as const };
    await tx.insert(employeeEarningLedger).values({
      organisationId: existing.organisationId,
      employeeId: existing.employeeId,
      entryType: 'CREDIT',
      amountInr: existing.overtimePay,
      earningDate: existing.workDate,
      sourceType: 'OVERTIME',
      sourceId: existing.id,
      idempotencyKey: `overtime:${existing.id}:finalized`,
      description: 'Overtime pay',
    }).onConflictDoNothing();
    return { type: 'completed' as const, assignment };
  });
}

export async function completeOvertimeManually(
  organisationId: string,
  userId: string,
  overtimeId: string,
  value: ManualOvertimeCompletion,
  now = new Date(),
) {
  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId)).limit(1);
  if (!location) return { type: 'premises-required' as const };
  const today = localDate(now, location.timezone);
  const actualStart = new Date(value.actualStart);
  const actualEnd = new Date(value.actualEnd);

  return db.transaction(async tx => {
    const [existing] = await tx.select().from(overtimeAssignments)
      .where(and(
        eq(overtimeAssignments.id, overtimeId),
        eq(overtimeAssignments.organisationId, organisationId),
      ))
      .for('update')
      .limit(1);
    if (!existing) return { type: 'not-found' as const };
    if (existing.workDate !== today) return { type: 'not-today' as const };
    if (existing.status !== 'SCHEDULED' && existing.status !== 'IN_PROGRESS') return { type: 'not-completable' as const };
    if (localDate(actualStart, location.timezone) !== existing.workDate) return { type: 'invalid-start-date' as const };
    if (actualEnd <= actualStart) return { type: 'invalid-time-range' as const };
    if (actualStart > now || actualEnd > now) return { type: 'future-time' as const };

    const [assignment] = await tx.update(overtimeAssignments)
      .set({
        status: 'COMPLETED',
        actualStart,
        actualEnd,
        completedByUserId: userId,
        updatedAt: now,
      })
      .where(and(
        eq(overtimeAssignments.id, overtimeId),
        eq(overtimeAssignments.organisationId, organisationId),
        eq(overtimeAssignments.status, existing.status),
      ))
      .returning(returnFields);
    if (!assignment) return { type: 'not-completable' as const };

    await tx.insert(employeeEarningLedger).values({
      organisationId,
      employeeId: existing.employeeId,
      entryType: 'CREDIT',
      amountInr: existing.overtimePay,
      earningDate: existing.workDate,
      sourceType: 'OVERTIME',
      sourceId: existing.id,
      idempotencyKey: `overtime:${existing.id}:finalized`,
      description: 'Overtime pay',
      metadata: {
        manuallyCompletedByUserId: userId,
        actualStart: actualStart.toISOString(),
        actualEnd: actualEnd.toISOString(),
      },
    }).onConflictDoNothing();

    return { type: 'completed' as const, assignment };
  });
}

export async function cancelOvertime(organisationId: string, overtimeId: string, reason: string) {
  const [assignment] = await db.update(overtimeAssignments)
    .set({ status: 'CANCELLED', cancellationReason: reason, updatedAt: new Date() })
    .where(and(
      eq(overtimeAssignments.id, overtimeId),
      eq(overtimeAssignments.organisationId, organisationId),
      eq(overtimeAssignments.status, 'SCHEDULED'),
    ))
    .returning(returnFields);
  if (assignment) return { type: 'cancelled' as const, assignment };
  const [existing] = await db.select({ id: overtimeAssignments.id, status: overtimeAssignments.status })
    .from(overtimeAssignments)
    .where(and(eq(overtimeAssignments.id, overtimeId), eq(overtimeAssignments.organisationId, organisationId)))
    .limit(1);
  return existing ? { type: 'not-cancellable' as const } : { type: 'not-found' as const };
}
