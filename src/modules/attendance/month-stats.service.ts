import { and, count, eq, gte, lt } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { assignShifts, employeeAttendance, employeeDayRecords, overtimeAssignments } from '../../db/schema.js';

export async function getEmployeeMonthStats(organisationId: string, employeeId: string, month: string) {
  const [year, monthNumber] = month.split('-').map(Number);
  const monthStart = `${month}-01`;
  const nextMonthStart = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);

  const attendanceRows = await db.select({ status: employeeAttendance.status, total: count() })
    .from(employeeAttendance)
    .innerJoin(assignShifts, eq(assignShifts.id, employeeAttendance.shiftAssignmentId))
    .where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.employeeId, employeeId),
      eq(assignShifts.status, 'ACTIVE'),
      gte(assignShifts.workDate, monthStart),
      lt(assignShifts.workDate, nextMonthStart),
    ))
    .groupBy(employeeAttendance.status);

  const shifts = { present: 0, halfShift: 0, absent: 0, leave: 0 };
  for (const row of attendanceRows) {
    const total = Number(row.total);
    if (row.status === 'PRESENT') shifts.present += total;
    else if (row.status === 'HALF_SHIFT') shifts.halfShift += total;
    else if (row.status === 'ABSENT') shifts.absent += total;
    else if (row.status === 'LEAVE') shifts.leave += total;
  }

  const dayRows = await db.select({ dayType: employeeDayRecords.dayType, reason: employeeDayRecords.reason })
    .from(employeeDayRecords)
    .where(and(
      eq(employeeDayRecords.organisationId, organisationId),
      eq(employeeDayRecords.employeeId, employeeId),
      gte(employeeDayRecords.recordDate, monthStart),
      lt(employeeDayRecords.recordDate, nextMonthStart),
    ));

  const offDays = { employee: 0, premises: 0 };
  let holidays = 0;
  for (const row of dayRows) {
    if (row.dayType === 'HOLIDAY') holidays += 1;
    else if (row.dayType === 'OFF_DAY') {
      if (row.reason === 'PREMISES_OFFDAY') offDays.premises += 1;
      else offDays.employee += 1;
    }
  }

  const [overtime] = await db.select({ total: count() })
    .from(overtimeAssignments)
    .where(and(
      eq(overtimeAssignments.organisationId, organisationId),
      eq(overtimeAssignments.employeeId, employeeId),
      eq(overtimeAssignments.status, 'COMPLETED'),
      gte(overtimeAssignments.workDate, monthStart),
      lt(overtimeAssignments.workDate, nextMonthStart),
    ));

  return {
    month,
    shifts,
    offDays,
    holidays,
    overtime: Number(overtime?.total ?? 0),
  };
}
