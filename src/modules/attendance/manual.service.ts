import { and, eq, isNull } from 'drizzle-orm';
import { localDate, zonedDateTimeToUtc } from '../../core/date.js';
import { db } from '../../db/index.js';
import {
  assignShifts,
  employeeAttendance,
  employeeDayRecords,
  employeeEarningLedger,
  holidays,
  leaveRequests,
  premises,
  premisesShifts,
} from '../../db/schema.js';
import type { manualAttendanceSchema } from './schema.js';
import type { z } from 'zod';

type ManualAttendance = z.infer<typeof manualAttendanceSchema>;

export async function markAttendanceManually(
  organisationId: string,
  ownerUserId: string,
  value: ManualAttendance,
  now = new Date(),
) {
  const [location] = await db.select({ timezone: premises.timezone })
    .from(premises)
    .where(eq(premises.organisationId, organisationId))
    .limit(1);
  if (!location) return { type: 'premises-required' as const };

  const today = localDate(now, location.timezone);
  return db.transaction(async tx => {
    const [assignment] = await tx.select({
      id: assignShifts.id,
      employeeId: assignShifts.employeeId,
      workDate: assignShifts.workDate,
      status: assignShifts.status,
      shiftName: premisesShifts.shiftName,
      scheduledStart: assignShifts.scheduledStart,
      scheduledEnd: assignShifts.scheduledEnd,
      presentPay: assignShifts.presentPay,
      halfShiftPay: assignShifts.halfShiftPay,
      absentPay: assignShifts.absentPay,
      premisesShiftId: premisesShifts.id,
      halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes,
    }).from(assignShifts)
      .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
      .where(and(
        eq(assignShifts.id, value.assignmentId),
        eq(assignShifts.organisationId, organisationId),
      ))
      .for('update')
      .limit(1);

    if (!assignment) return { type: 'not-found' as const };
    if (assignment.status !== 'ACTIVE' || assignment.workDate !== today) return { type: 'not-today' as const };

    const [holiday] = await tx.select({ id: holidays.id }).from(holidays)
      .where(and(
        eq(holidays.organisationId, organisationId),
        eq(holidays.holidayDate, today),
      ))
      .limit(1);
    if (holiday) return { type: 'day-already-processed' as const };

    const [dayRecord] = await tx.select({ id: employeeDayRecords.id }).from(employeeDayRecords)
      .where(and(
        eq(employeeDayRecords.organisationId, organisationId),
        eq(employeeDayRecords.employeeId, assignment.employeeId),
        eq(employeeDayRecords.recordDate, today),
        isNull(employeeDayRecords.shiftAssignmentId),
      ))
      .limit(1);
    if (dayRecord) return { type: 'day-already-processed' as const };

    const [approvedLeave] = await tx.select({ id: leaveRequests.id }).from(leaveRequests)
      .where(and(
        eq(leaveRequests.organisationId, organisationId),
        eq(leaveRequests.employeeId, assignment.employeeId),
        eq(leaveRequests.shiftAssignmentId, assignment.id),
        eq(leaveRequests.workDate, today),
        eq(leaveRequests.status, 'APPROVED'),
      ))
      .limit(1);
    if (approvedLeave) return { type: 'approved-leave' as const };

    const [existing] = await tx.select({
      id: employeeAttendance.id,
      status: employeeAttendance.status,
      finalizedAt: employeeAttendance.finalizedAt,
    }).from(employeeAttendance)
      .where(eq(employeeAttendance.shiftAssignmentId, assignment.id))
      .for('update')
      .limit(1);
    if (existing?.status === 'LEAVE') return { type: 'approved-leave' as const };
    if (existing?.finalizedAt) return { type: 'already-finalized' as const };

    const clockInAt = value.status === 'ABSENT'
      ? null
      : zonedDateTimeToUtc(today, value.arrivalTime!, location.timezone);
    const clockOutAt = value.status === 'ABSENT'
      ? null
      : zonedDateTimeToUtc(today, value.departureTime!, location.timezone);

    if (clockInAt && clockOutAt && clockOutAt <= clockInAt) return { type: 'invalid-time-range' as const };
    if ((clockInAt && clockInAt > now) || (clockOutAt && clockOutAt > now)) return { type: 'future-time' as const };

    const workedMinutes = clockInAt && clockOutAt
      ? Math.round((clockOutAt.getTime() - clockInAt.getTime()) / 60_000)
      : null;
    if (value.status === 'HALF_SHIFT' && (workedMinutes ?? 0) > assignment.halfShiftThresholdMinutes) {
      return { type: 'half-shift-exceeds-threshold' as const, thresholdMinutes: assignment.halfShiftThresholdMinutes };
    }

    const amount = value.status === 'PRESENT'
      ? assignment.presentPay
      : value.status === 'HALF_SHIFT'
        ? assignment.halfShiftPay
        : assignment.absentPay;
    const attendanceValues = {
      status: value.status,
      clockInAt,
      clockOutAt,
      scheduledEndAt: assignment.scheduledEnd,
      workedMinutes,
      lateMinutes: clockInAt ? Math.max(0, Math.round((clockInAt.getTime() - assignment.scheduledStart.getTime()) / 60_000)) : null,
      earlyDepartureMinutes: clockOutAt ? Math.max(0, Math.round((assignment.scheduledEnd.getTime() - clockOutAt.getTime()) / 60_000)) : null,
      earningAmountInr: amount,
      finalizedAt: now,
      updatedAt: now,
    };

    let attendanceId = existing?.id;
    if (attendanceId) {
      await tx.update(employeeAttendance)
        .set(attendanceValues)
        .where(and(eq(employeeAttendance.id, attendanceId), isNull(employeeAttendance.finalizedAt)));
    } else {
      const [created] = await tx.insert(employeeAttendance).values({
        organisationId,
        shiftAssignmentId: assignment.id,
        ...attendanceValues,
      }).onConflictDoNothing().returning({ id: employeeAttendance.id });
      if (!created) return { type: 'already-finalized' as const };
      attendanceId = created.id;
    }

    const description = value.status === 'ABSENT'
      ? `Absent pay · ${assignment.shiftName}`
      : value.status === 'HALF_SHIFT'
        ? 'Half shift pay · Manual attendance'
        : 'Present pay · Manual attendance';
    await tx.insert(employeeEarningLedger).values({
      organisationId,
      employeeId: assignment.employeeId,
      entryType: 'CREDIT',
      amountInr: amount,
      earningDate: today,
      sourceType: 'ATTENDANCE',
      sourceId: attendanceId,
      idempotencyKey: `attendance:${attendanceId}:final`,
      description,
      metadata: {
        shiftAssignmentId: assignment.id,
        premisesShiftId: assignment.premisesShiftId,
        attendanceStatus: value.status,
        manuallyMarkedByUserId: ownerUserId,
      },
    }).onConflictDoNothing();

    return { type: 'marked' as const, status: value.status };
  });
}
