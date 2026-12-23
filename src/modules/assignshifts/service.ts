import { and, eq, gt, gte, inArray, lt, lte, ne, notExists } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { addDays, businessWeekday, datesBetween, localDate, zonedDateTimeToUtc } from '../../core/date.js';
import {
  assignShifts,
  employeeAttendance,
  employeeProfiles,
  employeeShiftSchedules,
  holidays,
  overtimeAssignments,
  premises,
  premisesShifts,
} from '../../db/schema.js';

export type ScheduleEntry = {
  premisesShiftId: string;
  presentPay: number;
  halfShiftPay: number;
  absentPay: number;
  leavePay: number;
};

export async function assignmentConflict(
  organisationId: string,
  employeeId: string,
  shiftId: string,
  workDate: string,
  start: Date,
  end: Date,
  excludeAssignmentId?: string,
) {
  const [duplicate] = await db.select({ id: assignShifts.id }).from(assignShifts)
    .where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.employeeId, employeeId),
      eq(assignShifts.premisesShiftId, shiftId),
      eq(assignShifts.workDate, workDate),
      eq(assignShifts.status, 'ACTIVE'),
      ...(excludeAssignmentId ? [ne(assignShifts.id, excludeAssignmentId)] : []),
    ))
    .limit(1);
  if (duplicate) return 'ASSIGNMENT_EXISTS' as const;

  const [overlap] = await db.select({ id: assignShifts.id }).from(assignShifts)
    .where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.employeeId, employeeId),
      eq(assignShifts.status, 'ACTIVE'),
      lt(assignShifts.scheduledStart, end),
      gt(assignShifts.scheduledEnd, start),
      ...(excludeAssignmentId ? [ne(assignShifts.id, excludeAssignmentId)] : []),
    ))
    .limit(1);
  if (overlap) return 'SHIFT_OVERLAP' as const;

  const [overtimeOverlap] = await db.select({ id: overtimeAssignments.id }).from(overtimeAssignments)
    .where(and(
      eq(overtimeAssignments.organisationId, organisationId),
      eq(overtimeAssignments.employeeId, employeeId),
      ne(overtimeAssignments.status, 'CANCELLED'),
      lt(overtimeAssignments.scheduledStart, end),
      gt(overtimeAssignments.scheduledEnd, start),
    ))
    .limit(1);
  if (overtimeOverlap) return 'WORK_OVERLAP' as const;
  return null;
}

function shiftTimes(date: string, shift: { startTime: string; endTime: string }, timeZone: string) {
  const startTime = shift.startTime.slice(0, 5);
  const endTime = shift.endTime.slice(0, 5);
  return {
    scheduledStart: zonedDateTimeToUtc(date, startTime, timeZone),
    scheduledEnd: zonedDateTimeToUtc(date, endTime, timeZone),
  };
}

const SCHEDULE_HORIZON_DAYS = 60;

/**
 * Materialise dated assignments for every active weekly shift schedule in a range.
 * It is safe to call repeatedly: existing active assignments and conflicts are skipped.
 */
export async function ensureScheduledAssignments(
  organisationId: string,
  employeeId: string | undefined,
  from: string,
  to: string,
) {
  if (from > to) return 0;
  const cappedTo = to > addDays(from, 120) ? addDays(from, 120) : to;
  const schedules = await db.select({
    id: employeeShiftSchedules.id,
    employeeId: employeeShiftSchedules.employeeId,
    premisesShiftId: employeeShiftSchedules.premisesShiftId,
    presentPay: employeeShiftSchedules.presentPay,
    halfShiftPay: employeeShiftSchedules.halfShiftPay,
    absentPay: employeeShiftSchedules.absentPay,
    leavePay: employeeShiftSchedules.leavePay,
    effectiveFrom: employeeShiftSchedules.effectiveFrom,
    dayName: premisesShifts.dayName,
    startTime: premisesShifts.startTime,
    endTime: premisesShifts.endTime,
    timezone: premises.timezone,
  }).from(employeeShiftSchedules)
    .innerJoin(employeeProfiles, eq(employeeProfiles.id, employeeShiftSchedules.employeeId))
    .innerJoin(premisesShifts, eq(premisesShifts.id, employeeShiftSchedules.premisesShiftId))
    .innerJoin(premises, eq(premises.id, premisesShifts.premisesId))
    .where(and(
      eq(employeeShiftSchedules.organisationId, organisationId),
      eq(employeeShiftSchedules.status, 'ACTIVE'),
      eq(employeeProfiles.status, 'ACTIVE'),
      eq(premisesShifts.isActive, true),
      ...(employeeId ? [eq(employeeShiftSchedules.employeeId, employeeId)] : []),
    ));
  if (!schedules.length) return 0;

  const holidayRows = await db.select({ date: holidays.holidayDate }).from(holidays)
    .where(and(
      eq(holidays.organisationId, organisationId),
      gte(holidays.holidayDate, from),
      lte(holidays.holidayDate, cappedTo),
    ));
  const holidayDates = new Set(holidayRows.map(row => row.date));
  const now = new Date();
  let created = 0;

  for (const schedule of schedules) {
    const today = localDate(now, schedule.timezone);
    const startDate = from > today ? from : today;
    const effectiveFrom = schedule.effectiveFrom > startDate ? schedule.effectiveFrom : startDate;
    if (effectiveFrom > cappedTo) continue;

    for (const date of datesBetween(effectiveFrom, cappedTo)) {
      if (holidayDates.has(date) || businessWeekday(date) !== schedule.dayName) continue;
      const times = shiftTimes(date, schedule, schedule.timezone);
      if (times.scheduledEnd <= times.scheduledStart) continue;
      const conflict = await assignmentConflict(
        organisationId,
        schedule.employeeId,
        schedule.premisesShiftId,
        date,
        times.scheduledStart,
        times.scheduledEnd,
      );
      if (conflict) continue;
      await db.insert(assignShifts).values({
        organisationId,
        employeeId: schedule.employeeId,
        premisesShiftId: schedule.premisesShiftId,
        employeeShiftScheduleId: schedule.id,
        workDate: date,
        ...times,
        presentPay: schedule.presentPay,
        halfShiftPay: schedule.halfShiftPay,
        absentPay: schedule.absentPay,
        leavePay: schedule.leavePay,
      });
      created += 1;
    }
  }
  return created;
}

export async function listEmployeeShiftSchedules(organisationId: string, employeeId: string) {
  return db.select({
    id: employeeShiftSchedules.id,
    employeeId: employeeShiftSchedules.employeeId,
    premisesShiftId: employeeShiftSchedules.premisesShiftId,
    presentPay: employeeShiftSchedules.presentPay,
    halfShiftPay: employeeShiftSchedules.halfShiftPay,
    absentPay: employeeShiftSchedules.absentPay,
    leavePay: employeeShiftSchedules.leavePay,
    effectiveFrom: employeeShiftSchedules.effectiveFrom,
    shiftName: premisesShifts.shiftName,
    dayName: premisesShifts.dayName,
    startTime: premisesShifts.startTime,
    endTime: premisesShifts.endTime,
    isActive: premisesShifts.isActive,
  }).from(employeeShiftSchedules)
    .innerJoin(premisesShifts, eq(premisesShifts.id, employeeShiftSchedules.premisesShiftId))
    .where(and(
      eq(employeeShiftSchedules.organisationId, organisationId),
      eq(employeeShiftSchedules.employeeId, employeeId),
      eq(employeeShiftSchedules.status, 'ACTIVE'),
    ))
    .orderBy(premisesShifts.dayName, premisesShifts.startTime);
}

export async function saveEmployeeShiftSchedule(
  organisationId: string,
  employeeId: string,
  entries: ScheduleEntry[],
) {
  const [employee] = await db.select({ id: employeeProfiles.id }).from(employeeProfiles)
    .where(and(
      eq(employeeProfiles.id, employeeId),
      eq(employeeProfiles.organisationId, organisationId),
      eq(employeeProfiles.status, 'ACTIVE'),
    ))
    .limit(1);
  if (!employee) return { type: 'employee-not-found' as const };

  const shiftIds = [...new Set(entries.map(entry => entry.premisesShiftId))];
  if (shiftIds.length) {
    const shifts = await db.select({
      id: premisesShifts.id,
      isActive: premisesShifts.isActive,
      dayName: premisesShifts.dayName,
      startTime: premisesShifts.startTime,
      endTime: premisesShifts.endTime,
    }).from(premisesShifts)
      .where(and(
        eq(premisesShifts.organisationId, organisationId),
        inArray(premisesShifts.id, shiftIds),
      ));
    if (shifts.length !== shiftIds.length || shifts.some(shift => !shift.isActive)) {
      return { type: 'shift-not-found' as const };
    }

    // Catch overlapping weekly entries before materialisation silently skips them.
    const byDay = new Map<string, Array<{ start: number; end: number }>>();
    for (const shift of shifts) {
      const [startHour, startMinute] = shift.startTime.slice(0, 5).split(':').map(Number);
      const [endHour, endMinute] = shift.endTime.slice(0, 5).split(':').map(Number);
      const start = startHour * 60 + startMinute;
      const end = endHour * 60 + endMinute;
      if (end <= start) return { type: 'shift-not-found' as const };
      const list = byDay.get(shift.dayName) ?? [];
      list.push({ start, end });
      byDay.set(shift.dayName, list);
    }
    for (const [dayName, list] of byDay) {
      list.sort((a, b) => a.start - b.start);
      for (let index = 1; index < list.length; index += 1) {
        if (list[index].start < list[index - 1].end) {
          return { type: 'shift-overlap' as const, dayName };
        }
      }
    }
  }

  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId))
    .limit(1);
  if (!location) return { type: 'premises-required' as const };

  const today = localDate(new Date(), location.timezone);
  const selectedShiftIds = new Set(shiftIds);

  await db.transaction(async tx => {
    const existing = await tx.select({
      id: employeeShiftSchedules.id,
      premisesShiftId: employeeShiftSchedules.premisesShiftId,
      effectiveFrom: employeeShiftSchedules.effectiveFrom,
      status: employeeShiftSchedules.status,
    }).from(employeeShiftSchedules)
      .where(and(
        eq(employeeShiftSchedules.organisationId, organisationId),
        eq(employeeShiftSchedules.employeeId, employeeId),
      ));
    const byShift = new Map(existing.map(schedule => [schedule.premisesShiftId, schedule]));

    for (const schedule of existing) {
      if (schedule.status !== 'ACTIVE' || selectedShiftIds.has(schedule.premisesShiftId)) continue;
      await tx.update(employeeShiftSchedules)
        .set({ status: 'INACTIVE', updatedAt: new Date() })
        .where(eq(employeeShiftSchedules.id, schedule.id));
      // Keep today's assignment so attendance already in progress is not lost.
      await tx.update(assignShifts)
        .set({ status: 'INACTIVE' })
        .where(and(
          eq(assignShifts.organisationId, organisationId),
          eq(assignShifts.employeeId, employeeId),
          eq(assignShifts.employeeShiftScheduleId, schedule.id),
          eq(assignShifts.status, 'ACTIVE'),
          gt(assignShifts.workDate, today),
        ));
    }

    for (const entry of entries) {
      const current = byShift.get(entry.premisesShiftId);
      if (current) {
        await tx.update(employeeShiftSchedules)
          .set({
            presentPay: entry.presentPay,
            halfShiftPay: entry.halfShiftPay,
            absentPay: entry.absentPay,
            leavePay: entry.leavePay,
            status: 'ACTIVE',
            effectiveFrom: current.status === 'ACTIVE' ? current.effectiveFrom : today,
            updatedAt: new Date(),
          })
          .where(eq(employeeShiftSchedules.id, current.id));
        await tx.update(assignShifts)
          .set({
            presentPay: entry.presentPay,
            halfShiftPay: entry.halfShiftPay,
            absentPay: entry.absentPay,
            leavePay: entry.leavePay,
          })
          .where(and(
            eq(assignShifts.organisationId, organisationId),
            eq(assignShifts.employeeId, employeeId),
            eq(assignShifts.employeeShiftScheduleId, current.id),
            eq(assignShifts.status, 'ACTIVE'),
            gte(assignShifts.workDate, today),
            notExists(tx.select({ id: employeeAttendance.id }).from(employeeAttendance)
              .where(eq(employeeAttendance.shiftAssignmentId, assignShifts.id))),
          ));
      } else {
        await tx.insert(employeeShiftSchedules).values({
          organisationId,
          employeeId,
          premisesShiftId: entry.premisesShiftId,
          presentPay: entry.presentPay,
          halfShiftPay: entry.halfShiftPay,
          absentPay: entry.absentPay,
          leavePay: entry.leavePay,
          effectiveFrom: today,
        });
      }
    }
  });

  await ensureScheduledAssignments(organisationId, employeeId, today, addDays(today, SCHEDULE_HORIZON_DAYS));
  return { type: 'saved' as const, schedules: await listEmployeeShiftSchedules(organisationId, employeeId) };
}