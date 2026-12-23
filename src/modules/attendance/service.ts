import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { assignShifts, employeeAttendance, employeeProfiles, premisesShifts, users } from '../../db/schema.js';

export async function listOwnerAttendance(organisationId: string, date: string) {
  const rows = await db.select({
    assignmentId: assignShifts.id,
    employeeId: employeeProfiles.id,
    employeeName: employeeProfiles.fullName,
    avatarUrl: users.photoUrl,
    designation: employeeProfiles.designation,
    shiftName: premisesShifts.shiftName,
    halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes,
    scheduledStart: assignShifts.scheduledStart,
    scheduledEnd: assignShifts.scheduledEnd,
    attendanceStatus: employeeAttendance.status,
    clockInAt: employeeAttendance.clockInAt,
    clockOutAt: employeeAttendance.clockOutAt,
    lateMinutes: employeeAttendance.lateMinutes,
    finalizedAt: employeeAttendance.finalizedAt,
  })
    .from(assignShifts)
    .innerJoin(employeeProfiles, eq(employeeProfiles.id, assignShifts.employeeId))
    .leftJoin(users, eq(users.id, employeeProfiles.userId))
    .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
    .leftJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
    .where(and(eq(assignShifts.organisationId, organisationId), eq(assignShifts.workDate, date), eq(assignShifts.status, 'ACTIVE')))
    .orderBy(assignShifts.scheduledStart);

  return rows.map(row => ({
    ...row,
    scheduledStart: row.scheduledStart.toISOString(),
    scheduledEnd: row.scheduledEnd.toISOString(),
    clockInAt: row.clockInAt?.toISOString() ?? null,
    clockOutAt: row.clockOutAt?.toISOString() ?? null,
  }));
}
