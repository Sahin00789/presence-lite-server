import { and, desc, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../../db/index.js';
import {
  assignShifts,
  employeeAttendance,
  employeeDayRecords,
  employeeEarningLedger,
  employeeProfiles,
  leaveRequests,
  premises,
  premisesShifts,
  users,
} from '../../db/schema.js';
import { businessWeekday, localDate } from '../../core/date.js';
import { ensureScheduledAssignments } from '../assignshifts/service.js';
import type { CreateLeaveInput, ReviewLeaveInput } from './schema.js';

const reviewingUsers = alias(users, 'leave_reviewing_users');

type LeaveRow = {
  leave: typeof leaveRequests.$inferSelect;
  employeeName: string;
  employeeCode: string;
  avatarUrl: string | null;
  premisesName: string;
  shiftName: string;
  startTime: string | null;
  endTime: string | null;
  reviewedByName: string | null;
};

function addDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function formatShiftHours(startTime: string | null, endTime: string | null) {
  if (!startTime || !endTime) return 'Flexible hours';
  return `${startTime.slice(0, 5)} – ${endTime.slice(0, 5)}`;
}

function mapLeave(row: LeaveRow) {
  return {
    id: row.leave.id,
    organisationId: row.leave.organisationId,
    premisesId: row.leave.premisesId,
    premisesName: row.premisesName,
    employeeId: row.leave.employeeId,
    employeeName: row.employeeName,
    employeeCode: row.employeeCode,
    avatarUrl: row.avatarUrl,
    shiftAssignmentId: row.leave.shiftAssignmentId,
    shiftName: row.shiftName,
    shiftHours: formatShiftHours(row.startTime, row.endTime),
    startTime: row.startTime,
    endTime: row.endTime,
    workDate: row.leave.workDate,
    reason: row.leave.reason,
    status: row.leave.status,
    requestedBy: row.leave.requestedBy,
    reviewedBy: row.leave.reviewedBy,
    reviewedByName: row.reviewedByName,
    reviewedAt: row.leave.reviewedAt?.toISOString() ?? null,
    reviewRemarks: row.leave.reviewRemarks,
    createdAt: row.leave.createdAt.toISOString(),
    updatedAt: row.leave.updatedAt.toISOString(),
  };
}

async function findEmployeeProfile(userId: string, organisationId?: string) {
  const [employee] = await db.select({
    id: employeeProfiles.id,
    organisationId: employeeProfiles.organisationId,
    fullName: employeeProfiles.fullName,
    employeeCode: employeeProfiles.employeeCode,
  }).from(employeeProfiles)
    .where(and(
      eq(employeeProfiles.userId, userId),
      eq(employeeProfiles.status, 'ACTIVE'),
      ...(organisationId ? [eq(employeeProfiles.organisationId, organisationId)] : []),
    ))
    .limit(1);
  return employee ?? null;
}

async function findPremisesTimeZone(organisationId: string) {
  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId))
    .limit(1);
  return location ?? null;
}

type SettlementErrorHandler = (error: unknown) => void;

/**
 * Posts leave pay for approved leave requests whose shift has already ended.
 * A leave day is recorded once per employee, date, and shift assignment, so an
 * employee can be on leave for one shift and present for another on the same
 * day. Its pay uses a day-scoped idempotency key. Safe to run before reads and
 * after approvals because both inserts ignore duplicates.
 */
export async function listDueLeaveSettlements(organisationId: string, employeeId?: string, now = new Date()) {
  return db.select({
    leave: leaveRequests,
    attendanceId: employeeAttendance.id,
    shiftName: premisesShifts.shiftName,
    leavePay: assignShifts.leavePay,
    employeeName: employeeProfiles.fullName,
    employeeCode: employeeProfiles.employeeCode,
  }).from(leaveRequests)
    .innerJoin(assignShifts, eq(assignShifts.id, leaveRequests.shiftAssignmentId))
    .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
    .innerJoin(employeeProfiles, eq(employeeProfiles.id, leaveRequests.employeeId))
    .leftJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, leaveRequests.shiftAssignmentId))
    .leftJoin(employeeDayRecords, and(
      eq(employeeDayRecords.organisationId, leaveRequests.organisationId),
      eq(employeeDayRecords.employeeId, leaveRequests.employeeId),
      eq(employeeDayRecords.recordDate, leaveRequests.workDate),
      eq(employeeDayRecords.shiftAssignmentId, leaveRequests.shiftAssignmentId),
    ))
    .where(and(
      eq(leaveRequests.organisationId, organisationId),
      eq(leaveRequests.status, 'APPROVED'),
      lte(assignShifts.scheduledEnd, now),
      isNull(employeeDayRecords.id),
      ...(employeeId ? [eq(leaveRequests.employeeId, employeeId)] : []),
    ));
}

export async function settleApprovedLeavePay(organisationId: string, employeeId?: string, now = new Date()) {
  const due = await listDueLeaveSettlements(organisationId, employeeId, now);

  let settled = 0;
  for (const row of due) {
    await db.transaction(async tx => {
      const [record] = await tx.insert(employeeDayRecords).values({
        organisationId,
        employeeId: row.leave.employeeId,
        recordDate: row.leave.workDate,
        shiftAssignmentId: row.leave.shiftAssignmentId,
        dayType: 'LEAVE',
        reason: 'LEAVE',
        amountInr: row.leavePay,
      }).onConflictDoNothing().returning({ id: employeeDayRecords.id });
      if (!record) return;
      settled += 1;

      if (row.attendanceId) {
        await tx.update(employeeAttendance)
          .set({ earningAmountInr: row.leavePay, finalizedAt: new Date(), updatedAt: new Date() })
          .where(eq(employeeAttendance.id, row.attendanceId));
      }

      await tx.insert(employeeEarningLedger).values({
        organisationId,
        employeeId: row.leave.employeeId,
        entryType: 'CREDIT',
        amountInr: row.leavePay,
        earningDate: row.leave.workDate,
        sourceType: 'LEAVE',
        sourceId: record.id,
        idempotencyKey: `day:${record.id}`,
        description: `Leave pay · ${row.shiftName}`,
        metadata: {
          leaveRequestId: row.leave.id,
          shiftAssignmentId: row.leave.shiftAssignmentId,
        },
      }).onConflictDoNothing();
    });
  }
  return settled;
}

/**
 * Settlement is a retryable side effect: approval commits first, and reads run
 * it again. A settlement failure should therefore never hide a successful
 * approval or make leave history unreadable.
 */
async function safeSettleApprovedLeavePay(
  organisationId: string,
  employeeId?: string,
  onError?: SettlementErrorHandler,
) {
  try {
    await settleApprovedLeavePay(organisationId, employeeId);
  } catch (error) {
    onError?.(error);
  }
}

export async function listUpcomingShiftsForLeave(userId: string, organisationId: string | undefined, days: number) {
  const employee = await findEmployeeProfile(userId, organisationId);
  if (!employee) return null;
  const location = await findPremisesTimeZone(employee.organisationId);
  if (!location) return null;

  const today = localDate(new Date(), location.timezone);
  const through = addDays(today, days - 1);
  await ensureScheduledAssignments(employee.organisationId, employee.id, today, through);

  const rows = await db.select({
    shiftAssignmentId: assignShifts.id,
    shiftName: premisesShifts.shiftName,
    workDate: assignShifts.workDate,
    scheduledStart: assignShifts.scheduledStart,
    scheduledEnd: assignShifts.scheduledEnd,
    startTime: premisesShifts.startTime,
    endTime: premisesShifts.endTime,
    premisesName: premises.name,
  }).from(assignShifts)
    .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
    .innerJoin(premises, eq(premises.id, premisesShifts.premisesId))
    .where(and(
      eq(assignShifts.organisationId, employee.organisationId),
      eq(assignShifts.employeeId, employee.id),
      eq(assignShifts.status, 'ACTIVE'),
      gte(assignShifts.workDate, today),
      lte(assignShifts.workDate, through),
      gte(assignShifts.scheduledEnd, new Date()),
    ))
    .orderBy(assignShifts.workDate, assignShifts.scheduledStart);

  const existing = await db.select({
    shiftAssignmentId: leaveRequests.shiftAssignmentId,
  }).from(leaveRequests)
    .where(and(
      eq(leaveRequests.organisationId, employee.organisationId),
      eq(leaveRequests.employeeId, employee.id),
      inArray(leaveRequests.status, ['PENDING', 'APPROVED']),
      gte(leaveRequests.workDate, today),
      lte(leaveRequests.workDate, through),
    ));
  const requested = new Set(existing.map(row => row.shiftAssignmentId));

  return rows.map(row => ({
    ...row,
    dayOfWeek: businessWeekday(row.workDate),
    scheduledStart: row.scheduledStart.toISOString(),
    scheduledEnd: row.scheduledEnd.toISOString(),
    alreadyRequested: requested.has(row.shiftAssignmentId),
  }));
}

export async function createLeaveRequests(userId: string, value: CreateLeaveInput) {
  const employee = await findEmployeeProfile(userId, value.organisationId);
  if (!employee) return { type: 'employee-not-found' as const };
  const location = await findPremisesTimeZone(employee.organisationId);
  if (!location) return { type: 'premises-required' as const };

  const today = localDate(new Date(), location.timezone);
  const created = await db.transaction(async tx => {
    const prepared: Array<{
      id: string;
      workDate: string;
      premisesId: string;
      premisesName: string;
      shiftName: string;
      startTime: string | null;
      endTime: string | null;
    }> = [];

    // Validate every selected shift before writing anything so a rejected
    // selection cannot leave a partially-created multi-shift request behind.
    for (const shiftAssignmentId of [...new Set(value.shiftAssignmentIds)]) {
      const [assignment] = await tx.select({
        id: assignShifts.id,
        workDate: assignShifts.workDate,
        scheduledEnd: assignShifts.scheduledEnd,
        premisesId: premises.id,
        premisesName: premises.name,
        shiftName: premisesShifts.shiftName,
        startTime: premisesShifts.startTime,
        endTime: premisesShifts.endTime,
      }).from(assignShifts)
        .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
        .innerJoin(premises, eq(premises.id, premisesShifts.premisesId))
        .where(and(
          eq(assignShifts.id, shiftAssignmentId),
          eq(assignShifts.organisationId, employee.organisationId),
          eq(assignShifts.employeeId, employee.id),
          eq(assignShifts.status, 'ACTIVE'),
        ))
        .limit(1);

      if (!assignment) return { type: 'shift-not-found' as const, shiftAssignmentId };
      if (assignment.workDate < today || assignment.scheduledEnd.getTime() <= Date.now()) {
        return { type: 'past-work-date' as const, workDate: assignment.workDate };
      }

      const [overlapping] = await tx.select({ id: leaveRequests.id }).from(leaveRequests)
        .where(and(
          eq(leaveRequests.shiftAssignmentId, assignment.id),
          inArray(leaveRequests.status, ['PENDING', 'APPROVED']),
        ))
        .limit(1);
      if (overlapping) return { type: 'leave-overlap' as const, workDate: assignment.workDate };

      const [attendance] = await tx.select({
        clockInAt: employeeAttendance.clockInAt,
        clockOutAt: employeeAttendance.clockOutAt,
        status: employeeAttendance.status,
      }).from(employeeAttendance)
        .where(eq(employeeAttendance.shiftAssignmentId, assignment.id))
        .limit(1);
      if (attendance && (
        attendance.clockInAt !== null
        || attendance.clockOutAt !== null
        || attendance.status === 'PRESENT'
        || attendance.status === 'HALF_SHIFT'
      )) {
        return { type: 'attendance-conflict' as const, workDate: assignment.workDate };
      }

      prepared.push(assignment);
    }

    const results: LeaveRow[] = [];
    for (const assignment of prepared) {
      const [leave] = await tx.insert(leaveRequests).values({
        organisationId: employee.organisationId,
        premisesId: assignment.premisesId,
        employeeId: employee.id,
        shiftAssignmentId: assignment.id,
        workDate: assignment.workDate,
        reason: value.reason,
        requestedBy: userId,
        status: 'PENDING',
      }).returning();

      results.push({
        leave,
        employeeName: employee.fullName,
        employeeCode: employee.employeeCode,
        avatarUrl: null,
        premisesName: assignment.premisesName,
        shiftName: assignment.shiftName,
        startTime: assignment.startTime,
        endTime: assignment.endTime,
        reviewedByName: null,
      });
    }
    return { type: 'created' as const, leaves: results.map(mapLeave) };
  });

  return created;
}

const leaveListFields = {
  leave: leaveRequests,
  employeeName: employeeProfiles.fullName,
  employeeCode: employeeProfiles.employeeCode,
  avatarUrl: users.photoUrl,
  premisesName: premises.name,
  shiftName: premisesShifts.shiftName,
  startTime: premisesShifts.startTime,
  endTime: premisesShifts.endTime,
  reviewedByName: reviewingUsers.name,
};

function leaveListQuery() {
  return db.select(leaveListFields).from(leaveRequests)
    .innerJoin(employeeProfiles, eq(employeeProfiles.id, leaveRequests.employeeId))
    .leftJoin(users, eq(users.id, employeeProfiles.userId))
    .innerJoin(assignShifts, eq(assignShifts.id, leaveRequests.shiftAssignmentId))
    .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
    .innerJoin(premises, eq(premises.id, leaveRequests.premisesId))
    .leftJoin(reviewingUsers, eq(reviewingUsers.id, leaveRequests.reviewedBy));
}

export async function listOrganisationLeave(
  organisationId: string,
  query: { status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'; employeeId?: string; from?: string; to?: string },
  onSettlementError?: SettlementErrorHandler,
) {
  await safeSettleApprovedLeavePay(organisationId, undefined, onSettlementError);
  const rows = await leaveListQuery()
    .where(and(
      eq(leaveRequests.organisationId, organisationId),
      ...(query.status ? [eq(leaveRequests.status, query.status)] : []),
      ...(query.employeeId ? [eq(leaveRequests.employeeId, query.employeeId)] : []),
      ...(query.from ? [gte(leaveRequests.workDate, query.from)] : []),
      ...(query.to ? [lte(leaveRequests.workDate, query.to)] : []),
    ))
    .orderBy(desc(leaveRequests.createdAt));
  return rows.map(mapLeave);
}

export async function listMyLeave(
  userId: string,
  organisationId: string | undefined,
  status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED',
  onSettlementError?: SettlementErrorHandler,
) {
  const employee = await findEmployeeProfile(userId, organisationId);
  if (!employee) return null;
  await safeSettleApprovedLeavePay(employee.organisationId, employee.id, onSettlementError);
  const rows = await leaveListQuery()
    .where(and(
      eq(leaveRequests.organisationId, employee.organisationId),
      eq(leaveRequests.employeeId, employee.id),
      ...(status ? [eq(leaveRequests.status, status)] : []),
    ))
    .orderBy(desc(leaveRequests.workDate), desc(leaveRequests.createdAt));
  return rows.map(mapLeave);
}

export async function getLeaveDetails(organisationId: string, leaveRequestId: string) {
  const [row] = await leaveListQuery()
    .where(and(
      eq(leaveRequests.id, leaveRequestId),
      eq(leaveRequests.organisationId, organisationId),
    ))
    .limit(1);
  return row ? mapLeave(row) : null;
}

export async function reviewLeaveRequest(
  organisationId: string,
  actorUserId: string,
  leaveRequestId: string,
  value: ReviewLeaveInput,
  onSettlementError?: SettlementErrorHandler,
) {
  const [existing] = await db.select({
    id: leaveRequests.id,
    employeeId: leaveRequests.employeeId,
    shiftAssignmentId: leaveRequests.shiftAssignmentId,
    workDate: leaveRequests.workDate,
    reason: leaveRequests.reason,
    status: leaveRequests.status,
  }).from(leaveRequests)
    .where(and(
      eq(leaveRequests.id, leaveRequestId),
      eq(leaveRequests.organisationId, organisationId),
    ))
    .limit(1);
  if (!existing) return { type: 'not-found' as const };
  if (existing.status !== 'PENDING') return { type: 'already-reviewed' as const };

  if (value.decision === 'APPROVED') {
    const outcome = await db.transaction(async tx => {
      const [pending] = await tx.select({ status: leaveRequests.status }).from(leaveRequests)
        .where(eq(leaveRequests.id, leaveRequestId))
        .for('update')
        .limit(1);
      if (!pending || pending.status !== 'PENDING') return { type: 'already-reviewed' as const };

      const [assignment] = await tx.select({
        id: assignShifts.id,
        scheduledEnd: assignShifts.scheduledEnd,
        leavePay: assignShifts.leavePay,
      }).from(assignShifts)
        .where(eq(assignShifts.id, existing.shiftAssignmentId))
        .limit(1);
      if (!assignment) return { type: 'assignment-not-found' as const };

      const [attendance] = await tx.select({
        id: employeeAttendance.id,
        clockInAt: employeeAttendance.clockInAt,
        clockOutAt: employeeAttendance.clockOutAt,
        status: employeeAttendance.status,
        finalizedAt: employeeAttendance.finalizedAt,
        earningAmountInr: employeeAttendance.earningAmountInr,
      }).from(employeeAttendance)
        .where(eq(employeeAttendance.shiftAssignmentId, existing.shiftAssignmentId))
        .limit(1);
      if (attendance && (
        attendance.clockInAt !== null
        || attendance.clockOutAt !== null
        || attendance.status === 'PRESENT'
        || attendance.status === 'HALF_SHIFT'
      )) {
        return { type: 'attendance-conflict' as const };
      }

      if (attendance) {
        // The scheduler may already have posted an absence. Reverse that credit
        // before leave settlement posts the leave amount for the same shift.
        if (attendance.status === 'ABSENT' && attendance.finalizedAt) {
          const [original] = await tx.select({
            id: employeeEarningLedger.id,
            amountInr: employeeEarningLedger.amountInr,
            earningDate: employeeEarningLedger.earningDate,
          }).from(employeeEarningLedger)
            .where(and(
              eq(employeeEarningLedger.organisationId, organisationId),
              eq(employeeEarningLedger.idempotencyKey, `attendance:${attendance.id}:final`),
            ))
            .limit(1);
          if (original) {
            await tx.insert(employeeEarningLedger).values({
              organisationId,
              employeeId: existing.employeeId,
              entryType: 'REVERSAL',
              amountInr: -original.amountInr,
              earningDate: original.earningDate,
              sourceType: 'ATTENDANCE',
              sourceId: attendance.id,
              reversalOfId: original.id,
              idempotencyKey: `attendance:${attendance.id}:absence-reversal`,
              description: 'Absence reversed · leave approved',
              metadata: { shiftAssignmentId: existing.shiftAssignmentId, leaveRequestId },
            }).onConflictDoNothing();
          }
        }

        await tx.update(employeeAttendance)
          .set({
            status: 'LEAVE',
            scheduledEndAt: assignment.scheduledEnd,
            earningAmountInr: 0,
            finalizedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(employeeAttendance.id, attendance.id));
      } else {
        await tx.insert(employeeAttendance).values({
          organisationId,
          shiftAssignmentId: existing.shiftAssignmentId,
          status: 'LEAVE',
          scheduledEndAt: assignment.scheduledEnd,
        });
      }

      await tx.update(leaveRequests)
        .set({
          status: 'APPROVED',
          reviewedBy: actorUserId,
          reviewedAt: new Date(),
          reviewRemarks: value.note ?? null,
          updatedAt: new Date(),
        })
        .where(eq(leaveRequests.id, leaveRequestId));

      return { type: 'approved' as const };
    });

    if (outcome.type !== 'approved') return outcome;
    await safeSettleApprovedLeavePay(organisationId, existing.employeeId, onSettlementError);
  } else {
    const [updated] = await db.update(leaveRequests)
      .set({
        status: 'REJECTED',
        reviewedBy: actorUserId,
        reviewedAt: new Date(),
        reviewRemarks: value.note ?? null,
        updatedAt: new Date(),
      })
      .where(and(
        eq(leaveRequests.id, leaveRequestId),
        eq(leaveRequests.status, 'PENDING'),
      ))
      .returning({ id: leaveRequests.id });
    if (!updated) return { type: 'already-reviewed' as const };
  }

  const leave = await getLeaveDetails(organisationId, leaveRequestId);
  return leave ? { type: 'reviewed' as const, leave } : { type: 'not-found' as const };
}

export async function cancelLeaveRequest(userId: string, organisationId: string | undefined, leaveRequestId: string) {
  const employee = await findEmployeeProfile(userId, organisationId);
  if (!employee) return { type: 'not-found' as const };

  const [cancelled] = await db.update(leaveRequests)
    .set({ status: 'CANCELLED', updatedAt: new Date() })
    .where(and(
      eq(leaveRequests.id, leaveRequestId),
      eq(leaveRequests.organisationId, employee.organisationId),
      eq(leaveRequests.employeeId, employee.id),
      eq(leaveRequests.status, 'PENDING'),
    ))
    .returning({ id: leaveRequests.id });

  if (cancelled) return { type: 'cancelled' as const, id: cancelled.id, organisationId: employee.organisationId };

  const [existing] = await db.select({ status: leaveRequests.status }).from(leaveRequests)
    .where(and(
      eq(leaveRequests.id, leaveRequestId),
      eq(leaveRequests.organisationId, employee.organisationId),
      eq(leaveRequests.employeeId, employee.id),
    ))
    .limit(1);
  return existing ? { type: 'not-cancellable' as const } : { type: 'not-found' as const };
}
