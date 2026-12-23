import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { addDays, datesBetween, localDate } from '../../core/date.js';
import { db } from '../../db/index.js';
import {
  assignShifts,
  employeeAttendance,
  employeeDayRecords,
  employeeEarningLedger,
  employeeProfiles,
  holidays,
  leaveRequests,
  premises,
  premisesShifts,
} from '../../db/schema.js';
import { processDailyEarnings } from '../holiday/service.js';
import { listDueLeaveSettlements, settleApprovedLeavePay } from '../leave/service.js';

const FINALIZE_LOOKBACK_DAYS = 14;
const DAY_RECORD_LOOKBACK_DAYS = 7;
// Match the departure window so a late clock-out cannot be replaced by an absence.
const ABSENCE_GRACE_MS = 12 * 60 * 60_000;

type FinalizableAssignment = {
  assignmentId: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  premisesShiftId: string;
  workDate: string;
  scheduledEnd: Date;
  shiftName: string;
  presentPay: number;
  halfShiftPay: number;
  absentPay: number;
  fullShiftThresholdMinutes: number;
  halfShiftThresholdMinutes: number;
  attendanceId: string | null;
  attendanceStatus: string | null;
  clockInAt: Date | null;
  clockOutAt: Date | null;
  workedMinutes: number | null;
  leaveRequestId: string | null;
  holidayId: string | null;
  fullDayRecordId: string | null;
};

export type FinalizationResult = {
  organisationId: string;
  date: string;
  attendanceProcessed: number;
  leaveSettled: number;
  leaveSettlementError: boolean;
  dayRecordsProcessed: number;
  dayRecordErrors: number;
  pendingDeparture: number;
  skipped: number;
};

function resolveAttendanceStatus(assignment: FinalizableAssignment) {
  if (assignment.attendanceStatus === 'HALF_SHIFT') return 'HALF_SHIFT' as const;
  const workedMinutes = assignment.workedMinutes ?? 0;
  if (assignment.fullShiftThresholdMinutes > 0 && workedMinutes >= assignment.fullShiftThresholdMinutes) {
    return 'PRESENT' as const;
  }
  if (assignment.halfShiftThresholdMinutes > 0 && workedMinutes >= assignment.halfShiftThresholdMinutes) {
    return 'HALF_SHIFT' as const;
  }
  return 'PRESENT' as const;
}

function earningForStatus(assignment: FinalizableAssignment, status: 'PRESENT' | 'HALF_SHIFT' | 'ABSENT') {
  if (status === 'ABSENT') return assignment.absentPay;
  return status === 'HALF_SHIFT' ? assignment.halfShiftPay : assignment.presentPay;
}

function descriptionForStatus(status: 'PRESENT' | 'HALF_SHIFT' | 'ABSENT', shiftName: string) {
  if (status === 'ABSENT') return `Absent pay · ${shiftName}`;
  return status === 'HALF_SHIFT' ? `Half shift pay · ${shiftName}` : `Present pay · ${shiftName}`;
}

async function loadFinalizableAssignments(organisationId: string, now: Date, today: string) {
  return db.select({
    assignmentId: assignShifts.id,
    employeeId: assignShifts.employeeId,
    employeeName: employeeProfiles.fullName,
    employeeCode: employeeProfiles.employeeCode,
    premisesShiftId: assignShifts.premisesShiftId,
    workDate: assignShifts.workDate,
    scheduledEnd: assignShifts.scheduledEnd,
    shiftName: premisesShifts.shiftName,
    presentPay: assignShifts.presentPay,
    halfShiftPay: assignShifts.halfShiftPay,
    absentPay: assignShifts.absentPay,
    fullShiftThresholdMinutes: premisesShifts.fullShiftThresholdMinutes,
    halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes,
    attendanceId: employeeAttendance.id,
    attendanceStatus: employeeAttendance.status,
    clockInAt: employeeAttendance.clockInAt,
    clockOutAt: employeeAttendance.clockOutAt,
    workedMinutes: employeeAttendance.workedMinutes,
    leaveRequestId: leaveRequests.id,
    holidayId: holidays.id,
    fullDayRecordId: employeeDayRecords.id,
  }).from(assignShifts)
    .innerJoin(employeeProfiles, eq(employeeProfiles.id, assignShifts.employeeId))
    .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
    .leftJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
    .leftJoin(leaveRequests, and(
      eq(leaveRequests.shiftAssignmentId, assignShifts.id),
      eq(leaveRequests.status, 'APPROVED'),
    ))
    .leftJoin(holidays, and(
      eq(holidays.organisationId, assignShifts.organisationId),
      eq(holidays.holidayDate, assignShifts.workDate),
    ))
    .leftJoin(employeeDayRecords, and(
      eq(employeeDayRecords.organisationId, assignShifts.organisationId),
      eq(employeeDayRecords.employeeId, assignShifts.employeeId),
      eq(employeeDayRecords.recordDate, assignShifts.workDate),
      isNull(employeeDayRecords.shiftAssignmentId),
    ))
    .where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.status, 'ACTIVE'),
      lte(assignShifts.scheduledEnd, now),
      gte(assignShifts.workDate, addDays(today, -FINALIZE_LOOKBACK_DAYS)),
      or(isNull(employeeAttendance.id), isNull(employeeAttendance.finalizedAt)),
    ))
    .orderBy(assignShifts.scheduledEnd);
}

/**
 * Finalises one shift assignment. Each assignment owns its pay snapshot, so an
 * employee with several shifts on the same day gets one outcome per shift.
 */
async function finalizeAssignment(
  organisationId: string,
  assignment: FinalizableAssignment,
  status: 'PRESENT' | 'HALF_SHIFT' | 'ABSENT',
  now: Date,
) {
  const amount = earningForStatus(assignment, status);
  return db.transaction(async tx => {
    let attendanceId = assignment.attendanceId;

    if (!attendanceId) {
      const [created] = await tx.insert(employeeAttendance).values({
        organisationId,
        shiftAssignmentId: assignment.assignmentId,
        status,
        scheduledEndAt: assignment.scheduledEnd,
        earningAmountInr: amount,
        finalizedAt: now,
      }).onConflictDoNothing().returning({ id: employeeAttendance.id });
      if (!created) return false;
      attendanceId = created.id;
    } else {
      const [locked] = await tx.select({
        id: employeeAttendance.id,
        finalizedAt: employeeAttendance.finalizedAt,
      }).from(employeeAttendance)
        .where(eq(employeeAttendance.id, attendanceId))
        .for('update')
        .limit(1);
      if (!locked || locked.finalizedAt) return false;

      await tx.update(employeeAttendance)
        .set({
          status,
          earningAmountInr: amount,
          finalizedAt: now,
          updatedAt: now,
        })
        .where(eq(employeeAttendance.id, attendanceId));
    }

    await tx.insert(employeeEarningLedger).values({
      organisationId,
      employeeId: assignment.employeeId,
      entryType: 'CREDIT',
      amountInr: amount,
      earningDate: assignment.workDate,
      sourceType: 'ATTENDANCE',
      sourceId: attendanceId,
      idempotencyKey: `attendance:${attendanceId}:final`,
      description: descriptionForStatus(status, assignment.shiftName),
      metadata: {
        shiftAssignmentId: assignment.assignmentId,
        premisesShiftId: assignment.premisesShiftId,
        attendanceStatus: status,
      },
    }).onConflictDoNothing();

    return true;
  });
}

/**
 * Attendance/leave finalisation for one organisation. Safe to call repeatedly:
 * every write is guarded by a unique key or a finalized-at check.
 */
export async function finalizeOrganisation(organisationId: string, now = new Date()): Promise<FinalizationResult | null> {
  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId))
    .limit(1);
  if (!location) return null;

  const today = localDate(now, location.timezone);
  const result: FinalizationResult = {
    organisationId,
    date: today,
    attendanceProcessed: 0,
    leaveSettled: 0,
    leaveSettlementError: false,
    dayRecordsProcessed: 0,
    dayRecordErrors: 0,
    pendingDeparture: 0,
    skipped: 0,
  };

  // Leave pay follows the shift assignment and is posted once the shift ends.
  try {
    result.leaveSettled = await settleApprovedLeavePay(organisationId);
  } catch {
    result.leaveSettlementError = true;
  }

  const candidates = await loadFinalizableAssignments(organisationId, now, today);

  for (const assignment of candidates) {
    // Holiday and day-level off-day pay is handled by processDailyEarnings.
    if (assignment.holidayId || assignment.fullDayRecordId) {
      result.skipped += 1;
      continue;
    }
    // Approved leave is settled above and must never become an absence.
    if (assignment.leaveRequestId || assignment.attendanceStatus === 'LEAVE') {
      result.skipped += 1;
      continue;
    }

    const graceOver = assignment.scheduledEnd.getTime() + ABSENCE_GRACE_MS <= now.getTime();

    if (!assignment.attendanceId || !assignment.clockInAt) {
      if (!graceOver) continue;
      if (await finalizeAssignment(organisationId, assignment, 'ABSENT', now)) {
        result.attendanceProcessed += 1;
      }
      continue;
    }

    // Clocked in without a departure: do not infer the departure silently.
    if (!assignment.clockOutAt) {
      if (graceOver) result.pendingDeparture += 1;
      continue;
    }

    const status = resolveAttendanceStatus(assignment);
    if (await finalizeAssignment(organisationId, assignment, status, now)) {
      result.attendanceProcessed += 1;
    }
  }

  // Holiday and weekly-off pay are complete-day records. Only days that have
  // finished in the premises timezone are eligible.
  const dayRecordDates = datesBetween(addDays(today, -DAY_RECORD_LOOKBACK_DAYS), addDays(today, -1));
  for (const date of dayRecordDates) {
    try {
      const processed = await processDailyEarnings(organisationId, date, { strict: false });
      if (processed.type === 'processed') result.dayRecordsProcessed += processed.processed;
    } catch {
      // Keep the rest of the day's payroll moving; the next run retries this date.
      result.dayRecordErrors += 1;
    }
  }

  return result;
}

export type PendingPayrollJob = {
  assignmentId: string;
  employeeName: string;
  employeeCode: string;
  shiftName: string;
  workDate: string;
  status: 'PRESENT' | 'HALF_SHIFT' | 'ABSENT';
  amountInr: number;
};

export type PendingPayroll = {
  date: string;
  attendance: PendingPayrollJob[];
  leave: Array<{
    leaveRequestId: string;
    assignmentId: string;
    employeeName: string;
    employeeCode: string;
    shiftName: string;
    workDate: string;
    amountInr: number;
  }>;
  dayRecords: Array<{
    date: string;
    dayType: 'HOLIDAY' | 'OFF_DAY';
    employeeName: string;
    employeeCode: string;
    reason: string;
    amountInr: number;
  }>;
  pendingDepartures: Array<{
    assignmentId: string;
    employeeName: string;
    employeeCode: string;
    shiftName: string;
    workDate: string;
    clockInAt: Date | null;
  }>;
  notDue: number;
};

/**
 * Read-only preview of the jobs the next finalizer run would post.
 * Mirrors `finalizeOrganisation` without writing attendance or ledger rows.
 */
export async function listPendingPayrollJobs(organisationId: string, now = new Date()): Promise<PendingPayroll | null> {
  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId))
    .limit(1);
  if (!location) return null;

  const today = localDate(now, location.timezone);
  const candidates = await loadFinalizableAssignments(organisationId, now, today);
  const attendance: PendingPayrollJob[] = [];
  const pendingDepartures: PendingPayroll['pendingDepartures'] = [];
  let notDue = 0;

  for (const assignment of candidates) {
    if (assignment.holidayId || assignment.fullDayRecordId) continue;
    if (assignment.leaveRequestId || assignment.attendanceStatus === 'LEAVE') continue;

    const graceOver = assignment.scheduledEnd.getTime() + ABSENCE_GRACE_MS <= now.getTime();
    const base = {
      assignmentId: assignment.assignmentId,
      employeeName: assignment.employeeName,
      employeeCode: assignment.employeeCode,
      shiftName: assignment.shiftName,
      workDate: assignment.workDate,
    };

    if (!assignment.attendanceId || !assignment.clockInAt) {
      if (!graceOver) {
        notDue += 1;
        continue;
      }
      attendance.push({ ...base, status: 'ABSENT', amountInr: assignment.absentPay });
      continue;
    }

    if (!assignment.clockOutAt) {
      if (graceOver) pendingDepartures.push({ ...base, clockInAt: assignment.clockInAt });
      else notDue += 1;
      continue;
    }

    const status = resolveAttendanceStatus(assignment);
    attendance.push({ ...base, status, amountInr: earningForStatus(assignment, status) });
  }

  const leaveRows = await listDueLeaveSettlements(organisationId, undefined, now);
  const leave = leaveRows.map(row => ({
    leaveRequestId: row.leave.id,
    assignmentId: row.leave.shiftAssignmentId,
    employeeName: row.employeeName,
    employeeCode: row.employeeCode,
    shiftName: row.shiftName,
    workDate: row.leave.workDate,
    amountInr: row.leavePay,
  }));

  const dayRecords: PendingPayroll['dayRecords'] = [];
  const dayRecordDates = datesBetween(addDays(today, -DAY_RECORD_LOOKBACK_DAYS), addDays(today, -1));
  for (const date of dayRecordDates) {
    try {
      const preview = await processDailyEarnings(organisationId, date, { strict: false, dryRun: true });
      if (preview.type === 'dry-run') {
        for (const item of preview.items) {
          dayRecords.push({
            date,
            dayType: preview.dayType,
            employeeName: item.employeeName,
            employeeCode: item.employeeCode,
            reason: item.reason,
            amountInr: item.amountInr,
          });
        }
      }
    } catch {
      // The sync run reports day-record errors; the preview stays best-effort.
    }
  }

  return { date: today, attendance, leave, dayRecords, pendingDepartures, notDue };
}
