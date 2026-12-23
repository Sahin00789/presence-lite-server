import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, gt, gte, isNotNull, isNull, lt, lte, ne, or } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { assignShifts, employeeAttendance, employeeDayRecords, employeeFaceProfiles, employeeProfiles, employeeShiftSchedules, holidays, organisations, overtimeAssignments, premises, premisesShifts, users } from '../../db/schema.js';
import { requireAuth } from '../auth/service.js';
import { employeeAttendanceQuerySchema, employeeDashboardQuerySchema, employeeSalaryQuerySchema, employeeSelfProfileSchema } from './schema.js';
import { localDate } from './service.js';
import { ensureScheduledAssignments } from '../assignshifts/service.js';
import { getEmployeeMonthStats } from '../attendance/month-stats.service.js';
import { getEmployeeLedgerTotals, listEmployeeLedgerEntries, listOwnerEarnings } from '../owner/service.js';

export async function registerEmployeeRoutes(app: FastifyInstance) {
  app.patch('/employee/profile', { preHandler: requireAuth }, async (request, reply) => {
    const parsed = employeeSelfProfileSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'Provide a valid phone number or address.' });
    const [employee] = await db.update(employeeProfiles)
      .set({
        ...(parsed.data.phone !== undefined ? { phone: parsed.data.phone || null } : {}),
        ...(parsed.data.address !== undefined ? { address: parsed.data.address || null } : {}),
        ...(parsed.data.gender !== undefined ? { gender: parsed.data.gender } : {}),
        updatedAt: new Date(),
      })
      .where(and(
        eq(employeeProfiles.userId, request.authUserId!),
        eq(employeeProfiles.organisationId, parsed.data.organisationId),
        eq(employeeProfiles.status, 'ACTIVE'),
      ))
      .returning({ phone: employeeProfiles.phone, address: employeeProfiles.address, gender: employeeProfiles.gender });
    if (!employee) return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    publishOrganisationUpdate(parsed.data.organisationId, ['employees', 'attendance', 'earnings', 'leave'], request.headers['x-presence-client-id']);
    return employee;
  });

  app.get('/employee/dashboard', { preHandler: requireAuth }, async (request, reply) => {
    const query = employeeDashboardQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'The selected workspace is invalid.' });
    const employeeFilters = query.data.organisationId
      ? and(eq(employeeProfiles.userId, request.authUserId!), eq(employeeProfiles.organisationId, query.data.organisationId))
      : eq(employeeProfiles.userId, request.authUserId!);
    const [employee] = await db.select({ id: employeeProfiles.id, organisationId: employeeProfiles.organisationId, employeeCode: employeeProfiles.employeeCode, fullName: employeeProfiles.fullName, email: employeeProfiles.email, phone: employeeProfiles.phone, address: employeeProfiles.address, gender: employeeProfiles.gender, designation: employeeProfiles.designation, joiningDate: employeeProfiles.joiningDate, holidayPay: employeeProfiles.holidayPay, offDayPay: employeeProfiles.offDayPay, status: employeeProfiles.status })
      .from(employeeProfiles).where(employeeFilters).limit(1);
    if (!employee || employee.status !== 'ACTIVE') return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    const [[organisation], [location]] = await Promise.all([
      db.select({ id: organisations.id, name: organisations.name, logoUrl: organisations.logoUrl, ownerUserId: organisations.ownerUserId }).from(organisations).where(eq(organisations.id, employee.organisationId)).limit(1),
      db.select({ id: premises.id, name: premises.name, address: premises.address, timezone: premises.timezone, latitude: premises.latitude, longitude: premises.longitude, allowedRadiusMeters: premises.allowedRadiusMeters }).from(premises).where(eq(premises.organisationId, employee.organisationId)).limit(1),
    ]);
    if (!organisation || !location) return reply.code(409).send({ error: 'WORKSPACE_INCOMPLETE', message: 'Your organisation workspace is not fully configured.' });
    const [owner] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, organisation.ownerUserId)).limit(1);
    if (!owner) return reply.code(409).send({ error: 'WORKSPACE_INCOMPLETE', message: 'The organisation owner profile could not be loaded.' });
    const today = localDate(new Date(), location.timezone);
    const yesterdayDate = new Date(`${today}T00:00:00Z`); yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
    const yesterday = `${yesterdayDate.getUTCFullYear()}-${String(yesterdayDate.getUTCMonth() + 1).padStart(2, '0')}-${String(yesterdayDate.getUTCDate()).padStart(2, '0')}`;
    const lateClockOutCutoff = new Date(Date.now() - 12 * 60 * 60_000);
    const throughDate = new Date(`${today}T00:00:00Z`); throughDate.setUTCDate(throughDate.getUTCDate() + 7);
    const through = `${throughDate.getUTCFullYear()}-${String(throughDate.getUTCMonth() + 1).padStart(2, '0')}-${String(throughDate.getUTCDate()).padStart(2, '0')}`;
    const created = await ensureScheduledAssignments(employee.organisationId, employee.id, today, through);
    if (created > 0) {
      publishOrganisationUpdate(
        employee.organisationId,
        ['assignments'],
        request.headers['x-presence-client-id'],
        { excludeSource: true, silent: true },
      );
    }
    const schedule = await db.select({ assignmentId: assignShifts.id, workDate: assignShifts.workDate, shiftName: premisesShifts.shiftName, dayName: premisesShifts.dayName, scheduledStart: assignShifts.scheduledStart, scheduledEnd: assignShifts.scheduledEnd, expectedPayInr: assignShifts.presentPay, attendanceStatus: employeeAttendance.status, clockInAt: employeeAttendance.clockInAt, clockOutAt: employeeAttendance.clockOutAt, workedMinutes: employeeAttendance.workedMinutes, earningAmountInr: employeeAttendance.earningAmountInr, finalizedAt: employeeAttendance.finalizedAt })
      .from(assignShifts).innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId)).leftJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
      // Keep yesterday's still-open or recently-ended assignment visible so a late clock-out after midnight is not lost.
      .where(and(
        eq(assignShifts.organisationId, employee.organisationId),
        eq(assignShifts.employeeId, employee.id),
        eq(assignShifts.status, 'ACTIVE'),
        lt(assignShifts.workDate, through),
        or(
          gte(assignShifts.workDate, today),
          and(
            eq(assignShifts.workDate, yesterday),
            gt(assignShifts.scheduledEnd, lateClockOutCutoff),
            isNull(employeeAttendance.clockOutAt),
          ),
        ),
      )).orderBy(assignShifts.workDate, assignShifts.scheduledStart);
    const [weeklyScheduleRows, premisesScheduleRows] = await Promise.all([
      db.select({
        id: employeeShiftSchedules.id,
        dayName: premisesShifts.dayName,
        shiftName: premisesShifts.shiftName,
        startTime: premisesShifts.startTime,
        endTime: premisesShifts.endTime,
        fullShiftThresholdMinutes: premisesShifts.fullShiftThresholdMinutes,
        halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes,
        presentPay: employeeShiftSchedules.presentPay,
        halfShiftPay: employeeShiftSchedules.halfShiftPay,
        absentPay: employeeShiftSchedules.absentPay,
        leavePay: employeeShiftSchedules.leavePay,
      })
        .from(employeeShiftSchedules)
        .innerJoin(premisesShifts, eq(premisesShifts.id, employeeShiftSchedules.premisesShiftId))
        .where(and(
          eq(employeeShiftSchedules.organisationId, employee.organisationId),
          eq(employeeShiftSchedules.employeeId, employee.id),
          eq(employeeShiftSchedules.status, 'ACTIVE'),
          eq(premisesShifts.isActive, true),
        )),
      db.select({ dayName: premisesShifts.dayName })
        .from(premisesShifts)
        .where(and(
          eq(premisesShifts.organisationId, employee.organisationId),
          eq(premisesShifts.isActive, true),
        )),
    ]);
    const weeklyWorkdays = [...new Set(weeklyScheduleRows.map(row => row.dayName))];
    const premisesWorkdays = [...new Set(premisesScheduleRows.map(row => row.dayName))];
    const recentAttendance = await db.select({ assignmentId: assignShifts.id, workDate: assignShifts.workDate, shiftName: premisesShifts.shiftName, scheduledStart: assignShifts.scheduledStart, scheduledEnd: assignShifts.scheduledEnd, expectedPayInr: assignShifts.presentPay, attendanceStatus: employeeAttendance.status, clockInAt: employeeAttendance.clockInAt, clockOutAt: employeeAttendance.clockOutAt, workedMinutes: employeeAttendance.workedMinutes, earningAmountInr: employeeAttendance.earningAmountInr, finalizedAt: employeeAttendance.finalizedAt })
      .from(assignShifts).innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId)).innerJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
      .where(and(eq(assignShifts.organisationId, employee.organisationId), eq(assignShifts.employeeId, employee.id), lt(assignShifts.workDate, today), isNotNull(employeeAttendance.id))).orderBy(desc(assignShifts.workDate), desc(assignShifts.scheduledStart)).limit(5);
    const recentEarnings = await listOwnerEarnings(employee.organisationId, employee.id, 5);
    const monthStart = `${today.slice(0, 7)}-01`;
    const nextMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 1));
    const monthEnd = `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const monthly = await getEmployeeLedgerTotals(employee.organisationId, employee.id, { from: monthStart, to: monthEnd });
    const upcomingHolidays = await db.select({ id: holidays.id, date: holidays.holidayDate, name: holidays.name })
      .from(holidays)
      .where(and(eq(holidays.organisationId, employee.organisationId), gte(holidays.holidayDate, today)))
      .orderBy(holidays.holidayDate);
    const [face] = await db.select({ status: employeeFaceProfiles.enrollmentStatus, enrolledAt: employeeFaceProfiles.enrolledAt, lastVerifiedAt: employeeFaceProfiles.lastVerifiedAt })
      .from(employeeFaceProfiles)
      .where(and(eq(employeeFaceProfiles.organisationId, employee.organisationId), eq(employeeFaceProfiles.employeeId, employee.id), eq(employeeFaceProfiles.isActive, true)))
      .limit(1);
    const serialize = <T extends { scheduledStart: Date; scheduledEnd: Date; clockInAt: Date | null; clockOutAt: Date | null; finalizedAt: Date | null }>(row: T) => ({ ...row, scheduledStart: row.scheduledStart.toISOString(), scheduledEnd: row.scheduledEnd.toISOString(), clockInAt: row.clockInAt?.toISOString() ?? null, clockOutAt: row.clockOutAt?.toISOString() ?? null, finalizedAt: row.finalizedAt?.toISOString() ?? null });
    return {
      date: today,
      employee,
      organisation: { id: organisation.id, name: organisation.name, logoUrl: organisation.logoUrl, owner: { name: owner.name, email: owner.email } },
      premises: { ...location, latitude: Number(location.latitude), longitude: Number(location.longitude) },
      face: {
        status: face?.status ?? 'NOT_ENROLLED',
        enrolledAt: face?.enrolledAt?.toISOString() ?? null,
        lastVerifiedAt: face?.lastVerifiedAt?.toISOString() ?? null,
      },
      summary: {
        monthlyEarnedInr: monthly.earnedInr,
        monthlyPaidInr: monthly.paidInr,
        monthlyDueInr: monthly.earnedInr - monthly.paidInr,
      },
      weeklyWorkdays,
      premisesWorkdays,
      payRules: {
        shifts: weeklyScheduleRows,
        holidayPayInr: employee.holidayPay,
        offDayPayInr: employee.offDayPay,
      },
      schedule: schedule.map(serialize),
      recentAttendance: recentAttendance.map(serialize),
      recentEarnings,
      holidays: upcomingHolidays,
    };
  });

  app.get('/employee/attendance', { preHandler: requireAuth }, async (request, reply) => {
    const query = employeeAttendanceQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'The selected attendance month is invalid.' });
    const employeeFilters = query.data.organisationId
      ? and(eq(employeeProfiles.userId, request.authUserId!), eq(employeeProfiles.organisationId, query.data.organisationId))
      : eq(employeeProfiles.userId, request.authUserId!);
    const [employee] = await db.select({ id: employeeProfiles.id, organisationId: employeeProfiles.organisationId, status: employeeProfiles.status })
      .from(employeeProfiles).where(employeeFilters).limit(1);
    if (!employee || employee.status !== 'ACTIVE') return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(eq(premises.organisationId, employee.organisationId)).limit(1);
    if (!location) return reply.code(409).send({ error: 'WORKSPACE_INCOMPLETE', message: 'Your organisation workspace is not fully configured.' });

    const today = localDate(new Date(), location.timezone);
    const month = query.data.month ?? today.slice(0, 7);
    const [year, monthNumber] = month.split('-').map(Number);
    const monthStart = `${month}-01`;
    const nextMonth = new Date(Date.UTC(year, monthNumber, 1));
    const monthEnd = `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const [rows, overtimeRows, dayRecords] = await Promise.all([
      db.select({
        assignmentId: assignShifts.id,
        workDate: assignShifts.workDate,
        shiftName: premisesShifts.shiftName,
        scheduledStart: assignShifts.scheduledStart,
        scheduledEnd: assignShifts.scheduledEnd,
        attendanceStatus: employeeAttendance.status,
        clockInAt: employeeAttendance.clockInAt,
        clockOutAt: employeeAttendance.clockOutAt,
        workedMinutes: employeeAttendance.workedMinutes,
        earningAmountInr: employeeAttendance.earningAmountInr,
        finalizedAt: employeeAttendance.finalizedAt,
      }).from(assignShifts)
        .innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId))
        .leftJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
        .where(and(
          eq(assignShifts.organisationId, employee.organisationId),
          eq(assignShifts.employeeId, employee.id),
          eq(assignShifts.status, 'ACTIVE'),
          gte(assignShifts.workDate, monthStart),
          lt(assignShifts.workDate, monthEnd),
        ))
        .orderBy(desc(assignShifts.workDate), asc(assignShifts.scheduledStart)),
      db.select({
        assignmentId: overtimeAssignments.id,
        workDate: overtimeAssignments.workDate,
        scheduledStart: overtimeAssignments.scheduledStart,
        scheduledEnd: overtimeAssignments.scheduledEnd,
        actualStart: overtimeAssignments.actualStart,
        actualEnd: overtimeAssignments.actualEnd,
        status: overtimeAssignments.status,
      }).from(overtimeAssignments).where(and(
        eq(overtimeAssignments.organisationId, employee.organisationId),
        eq(overtimeAssignments.employeeId, employee.id),
        ne(overtimeAssignments.status, 'CANCELLED'),
        gte(overtimeAssignments.workDate, monthStart),
        lt(overtimeAssignments.workDate, monthEnd),
        lte(overtimeAssignments.workDate, today),
      )),
      db.select({
        assignmentId: employeeDayRecords.id,
        workDate: employeeDayRecords.recordDate,
        eventType: employeeDayRecords.dayType,
        reason: employeeDayRecords.reason,
      }).from(employeeDayRecords).where(and(
        eq(employeeDayRecords.organisationId, employee.organisationId),
        eq(employeeDayRecords.employeeId, employee.id),
        isNull(employeeDayRecords.shiftAssignmentId),
        gte(employeeDayRecords.recordDate, monthStart),
        lt(employeeDayRecords.recordDate, monthEnd),
        lte(employeeDayRecords.recordDate, today),
        or(eq(employeeDayRecords.dayType, 'OFF_DAY'), eq(employeeDayRecords.dayType, 'HOLIDAY')),
      )),
    ]);

    const nowMs = Date.now();
    const shiftRecords = rows.map(row => {
      const status = row.attendanceStatus && row.attendanceStatus !== 'PENDING'
        ? row.attendanceStatus
        : row.scheduledStart.getTime() <= nowMs
          ? 'PENDING'
          : 'SCHEDULED';
      return {
        eventType: 'SHIFT' as const,
        assignmentId: row.assignmentId,
        workDate: row.workDate,
        shiftName: row.shiftName,
        scheduledStart: row.scheduledStart.toISOString(),
        scheduledEnd: row.scheduledEnd.toISOString(),
        status,
        clockInAt: row.clockInAt?.toISOString() ?? null,
        clockOutAt: row.clockOutAt?.toISOString() ?? null,
        workedMinutes: row.workedMinutes,
        earningAmountInr: row.earningAmountInr,
        finalizedAt: row.finalizedAt?.toISOString() ?? null,
        reason: null,
      };
    });
    const overtimeRecords = overtimeRows.map(row => ({
      eventType: 'OVERTIME' as const,
      assignmentId: row.assignmentId,
      workDate: row.workDate,
      shiftName: 'Overtime',
      status: row.status,
      scheduledStart: row.scheduledStart.toISOString(),
      scheduledEnd: row.scheduledEnd.toISOString(),
      clockInAt: row.actualStart?.toISOString() ?? null,
      clockOutAt: row.actualEnd?.toISOString() ?? null,
      workedMinutes: row.actualStart && row.actualEnd
        ? Math.round((row.actualEnd.getTime() - row.actualStart.getTime()) / 60_000)
        : null,
      earningAmountInr: null,
      finalizedAt: null,
      reason: null,
    }));
    const dayEventRecords = dayRecords.map(row => ({
      eventType: row.eventType,
      assignmentId: row.assignmentId,
      workDate: row.workDate,
      shiftName: row.eventType === 'HOLIDAY'
        ? 'Holiday'
        : row.reason === 'PREMISES_OFFDAY' ? 'Premises off day' : 'Employee off day',
      status: 'RECORDED',
      scheduledStart: null,
      scheduledEnd: null,
      clockInAt: null,
      clockOutAt: null,
      workedMinutes: null,
      earningAmountInr: null,
      finalizedAt: null,
      reason: row.reason,
    }));
    const records = [...shiftRecords, ...overtimeRecords, ...dayEventRecords]
      .sort((a, b) => b.workDate.localeCompare(a.workDate)
        || (a.scheduledStart ?? '').localeCompare(b.scheduledStart ?? ''));
    const monthStats = await getEmployeeMonthStats(employee.organisationId, employee.id, month);
    const summary = {
      present: monthStats.shifts.present,
      halfShift: monthStats.shifts.halfShift,
      absent: monthStats.shifts.absent,
      leave: monthStats.shifts.leave,
      offDays: monthStats.offDays,
      holidays: monthStats.holidays,
      overtime: monthStats.overtime,
      total: records.length,
    };
    return { month, summary, records: records.filter(record => record.workDate <= today) };
  });

  app.get('/employee/salary', { preHandler: requireAuth }, async (request, reply) => {
    const query = employeeSalaryQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'The selected salary month is invalid.' });
    const employeeFilters = query.data.organisationId
      ? and(eq(employeeProfiles.userId, request.authUserId!), eq(employeeProfiles.organisationId, query.data.organisationId))
      : eq(employeeProfiles.userId, request.authUserId!);
    const [employee] = await db.select({ id: employeeProfiles.id, organisationId: employeeProfiles.organisationId, status: employeeProfiles.status })
      .from(employeeProfiles).where(employeeFilters).limit(1);
    if (!employee || employee.status !== 'ACTIVE') return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(eq(premises.organisationId, employee.organisationId)).limit(1);
    if (!location) return reply.code(409).send({ error: 'WORKSPACE_INCOMPLETE', message: 'Your organisation workspace is not fully configured.' });

    const today = localDate(new Date(), location.timezone);
    const month = query.data.month ?? today.slice(0, 7);
    const [year, monthNumber] = month.split('-').map(Number);
    const monthStart = `${month}-01`;
    const nextMonth = new Date(Date.UTC(year, monthNumber, 1));
    const monthEnd = `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const [entries, summary, overallSummary] = await Promise.all([
      listEmployeeLedgerEntries(employee.organisationId, employee.id, monthStart, monthEnd),
      getEmployeeLedgerTotals(employee.organisationId, employee.id, { from: monthStart, to: monthEnd }),
      getEmployeeLedgerTotals(employee.organisationId, employee.id),
    ]);

    const { earnedInr, paidInr } = summary;
    const { earnedInr: overallEarnedInr, paidInr: overallPaidInr } = overallSummary;
    return {
      month,
      summary: { earnedInr, paidInr, dueInr: earnedInr - paidInr },
      overallSummary: {
        earnedInr: overallEarnedInr,
        paidInr: overallPaidInr,
        dueInr: overallEarnedInr - overallPaidInr,
      },
      entries,
    };
  });
}
