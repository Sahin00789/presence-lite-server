import type { FastifyInstance } from 'fastify';
import { and, asc, count, desc, eq, gte, isNotNull, isNull, lt, lte, ne, or, sum } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { assignShifts, employeeAttendance, employeeDayRecords, employeeEarningLedger, employeeProfiles, organisationMembers, organisations, overtimeAssignments, premises, premisesShifts, users } from '../../db/schema.js';
import { requireAuth } from '../auth/service.js';
import { z } from 'zod';
import { publishOrganisationUpdate, type RealtimeTopic } from '../../core/realtime.js';
import { addDays, localDate } from '../../core/date.js';
import { findOwnerMembership } from '../../core/tenant.js';
import { ownerPaymentSchema, updateOrganisationSchema, updatePremisesSchema } from './schema.js';
import { listOwnerEarnings, recordOwnerPayment } from './service.js';
import { ensureScheduledAssignments } from '../assignshifts/service.js';
import { finalizeOrganisation, listPendingPayrollJobs } from '../attendance/finalizer.service.js';
import { getEmployeeMonthStats } from '../attendance/month-stats.service.js';

export async function registerOwnerRoutes(app: FastifyInstance) {
  app.patch('/owner/settings/organisation', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const body = updateOrganisationSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const [organisation] = await db.update(organisations)
      .set({ name: body.data.name, updatedAt: new Date() })
      .where(eq(organisations.id, membership.organisationId))
      .returning({ id: organisations.id, name: organisations.name });
    if (!organisation) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Organisation was not found.' });
    publishOrganisationUpdate(membership.organisationId, ['branding', 'employees', 'attendance', 'earnings', 'leave'], request.headers['x-presence-client-id']);
    return { organisation };
  });

  app.patch('/owner/settings/premises', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const body = updatePremisesSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const [location] = await db.update(premises)
      .set({
        name: body.data.name,
        address: body.data.address,
        timezone: body.data.timezone,
        allowedRadiusMeters: body.data.allowedRadiusMeters,
        ...(body.data.latitude !== undefined && body.data.longitude !== undefined
          ? { latitude: String(body.data.latitude), longitude: String(body.data.longitude) }
          : {}),
      })
      .where(eq(premises.organisationId, membership.organisationId))
      .returning({
        id: premises.id,
        name: premises.name,
        address: premises.address,
        timezone: premises.timezone,
        allowedRadiusMeters: premises.allowedRadiusMeters,
      });
    if (!location) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Premises was not found.' });
    publishOrganisationUpdate(membership.organisationId, ['branding', 'employees', 'shifts', 'assignments', 'attendance', 'earnings', 'holidays', 'overtime', 'leave'], request.headers['x-presence-client-id']);
    return { premises: location };
  });

  app.get('/owner/earnings', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    return listOwnerEarnings(membership.organisationId);
  });

  app.get('/owner/employees/:employeeId/earnings', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const params = z.object({ employeeId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'Provide a valid employee.' });
    return listOwnerEarnings(membership.organisationId, params.data.employeeId);
  });

  app.get('/owner/employees/:employeeId/month-stats', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const params = z.object({ employeeId: z.string().uuid() }).safeParse(request.params);
    const query = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'Provide a valid employee and month.' });
    return getEmployeeMonthStats(membership.organisationId, params.data.employeeId, query.data.month);
  });

  app.get('/owner/employees/:employeeId/attendance', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const params = z.object({ employeeId: z.string().uuid() }).safeParse(request.params);
    const query = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'Provide a valid employee and month.' });

    const [employee] = await db.select({ id: employeeProfiles.id, organisationId: employeeProfiles.organisationId, status: employeeProfiles.status })
      .from(employeeProfiles).where(and(eq(employeeProfiles.id, params.data.employeeId), eq(employeeProfiles.organisationId, membership.organisationId))).limit(1);
    if (!employee) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee was not found in this organisation.' });

    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(eq(premises.organisationId, membership.organisationId)).limit(1);
    if (!location) return reply.code(409).send({ error: 'WORKSPACE_INCOMPLETE', message: 'Your organisation workspace is not fully configured.' });

    const today = localDate(new Date(), location.timezone);
    const month = query.data.month;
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
          eq(assignShifts.organisationId, membership.organisationId),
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
        eq(overtimeAssignments.organisationId, membership.organisationId),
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
        eq(employeeDayRecords.organisationId, membership.organisationId),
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
    const monthStats = await getEmployeeMonthStats(membership.organisationId, employee.id, month);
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

  app.post('/owner/earnings/payments', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const parsed = ownerPaymentSchema.safeParse(request.body);
    if (!parsed.success || Number.isNaN(Date.parse(`${parsed.data?.paymentDate ?? ''}T00:00:00Z`))) return reply.code(400).send({ error: 'INVALID_REQUEST', message: 'Provide a valid employee, payment amount, date, and method.' });
    const result = await recordOwnerPayment(membership.organisationId, parsed.data, request.authUserId ?? undefined);
    if (result.type === 'employee-not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee was not found in this organisation.' });
    if (result.type === 'payment-exceeds-balance') return reply.code(400).send({ error: 'PAYMENT_EXCEEDS_BALANCE', message: 'Payment cannot exceed the employee’s current ledger balance.' });
    if (result.type === 'idempotency-conflict') return reply.code(409).send({ error: 'IDEMPOTENCY_CONFLICT', message: 'This idempotency key was already used for a different payment.' });
    if (result.type === 'already-recorded') return result.entry;
    publishOrganisationUpdate(membership.organisationId, ['earnings', 'employees', 'attendance'], request.headers['x-presence-client-id']);
    return reply.code(201).send(result.entry);
  });

  // Read-only preview of the jobs the scheduler would post on its next run.
  app.get('/owner/payroll/pending', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const pending = await listPendingPayrollJobs(membership.organisationId);
    if (!pending) return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises to continue.' });
    return pending;
  });

  // Manual trigger for the same catch-up work the in-process scheduler runs.
  app.post('/owner/payroll/finalize', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(eq(premises.organisationId, membership.organisationId)).limit(1);
    if (!location) return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises to continue.' });
    const today = localDate(new Date(), location.timezone);
    const created = await ensureScheduledAssignments(membership.organisationId, undefined, today, addDays(today, 14));
    const result = await finalizeOrganisation(membership.organisationId);
    if (!result) return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises to continue.' });
    if (created > 0 || result.attendanceProcessed > 0 || result.leaveSettled > 0 || result.dayRecordsProcessed > 0) {
      const changedTopics: RealtimeTopic[] = [];
      if (result.attendanceProcessed > 0 || result.leaveSettled > 0 || result.dayRecordsProcessed > 0) {
        changedTopics.push('attendance', 'earnings', 'holidays', 'employees', 'leave');
      }
      if (created > 0) changedTopics.push('assignments');
      publishOrganisationUpdate(
        membership.organisationId,
        changedTopics,
        request.headers['x-presence-client-id'],
      );
    }
    return result;
  });

  app.get('/owner/dashboard', { preHandler: requireAuth }, async (request, reply) => {
    const { hasMembership, membership } = await findOwnerMembership(request.authUserId!);
    if (!hasMembership) return reply.code(409).send({ error: 'ONBOARDING_REQUIRED', message: 'Register your organisation to continue.' });
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required.' });
    const [[location], [organisation]] = await Promise.all([
      db.select({
        id: premises.id,
        name: premises.name,
        address: premises.address,
        timezone: premises.timezone,
        latitude: premises.latitude,
        longitude: premises.longitude,
        allowedRadiusMeters: premises.allowedRadiusMeters,
      }).from(premises).where(eq(premises.organisationId, membership.organisationId)).limit(1),
      db.select({ logoUrl: organisations.logoUrl, createdAt: organisations.createdAt }).from(organisations).where(eq(organisations.id, membership.organisationId)).limit(1),
    ]);
    if (!location) return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises to continue.' });
    const now = new Date();
    const today = localDate(now, location.timezone);
    const created = await ensureScheduledAssignments(membership.organisationId, undefined, today, today);
    if (created > 0) {
      publishOrganisationUpdate(
        membership.organisationId,
        ['assignments'],
        request.headers['x-presence-client-id'],
        { excludeSource: true, silent: true },
      );
    }
    const dateParts = today.split('-').map(Number);
    const monthStart = `${dateParts[0]}-${String(dateParts[1]).padStart(2, '0')}-01`;
    const monthEndDate = new Date(Date.UTC(dateParts[0], dateParts[1], 1));
    const monthEnd = `${monthEndDate.getUTCFullYear()}-${String(monthEndDate.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const [employeeCount] = await db.select({ total: count() }).from(employeeProfiles).where(and(eq(employeeProfiles.organisationId, membership.organisationId), eq(employeeProfiles.status, 'ACTIVE')));
    const assigned = await db.select({ assignmentId: assignShifts.id, employeeId: employeeProfiles.id, employeeName: employeeProfiles.fullName, avatarUrl: users.photoUrl, designation: employeeProfiles.designation, shiftName: premisesShifts.shiftName, halfShiftThresholdMinutes: premisesShifts.halfShiftThresholdMinutes, scheduledStart: assignShifts.scheduledStart, scheduledEnd: assignShifts.scheduledEnd, attendanceStatus: employeeAttendance.status, clockInAt: employeeAttendance.clockInAt, clockOutAt: employeeAttendance.clockOutAt, lateMinutes: employeeAttendance.lateMinutes, finalizedAt: employeeAttendance.finalizedAt })
      .from(assignShifts).innerJoin(employeeProfiles, eq(employeeProfiles.id, assignShifts.employeeId)).leftJoin(users, eq(users.id, employeeProfiles.userId)).innerJoin(premisesShifts, eq(premisesShifts.id, assignShifts.premisesShiftId)).leftJoin(employeeAttendance, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
      .where(and(eq(assignShifts.organisationId, membership.organisationId), eq(assignShifts.workDate, today), eq(assignShifts.status, 'ACTIVE'))).orderBy(assignShifts.scheduledStart);
    const [earned] = await db.select({ total: sum(employeeEarningLedger.amountInr) }).from(employeeEarningLedger).where(and(eq(employeeEarningLedger.organisationId, membership.organisationId), gte(employeeEarningLedger.earningDate, monthStart), lt(employeeEarningLedger.earningDate, monthEnd)));
    const [activeShifts] = await db.select({ total: count() }).from(premisesShifts).where(and(eq(premisesShifts.organisationId, membership.organisationId), eq(premisesShifts.isActive, true)));
    const registrationDate = localDate(new Date(organisation?.createdAt ?? now), location.timezone);
    return {
      date: today,
      organisation: {
        id: membership.organisationId,
        name: membership.organisationName,
        logoUrl: organisation?.logoUrl ?? null,
        registrationDate,
      },
      premises: {
        id: location.id,
        name: location.name,
        address: location.address,
        timezone: location.timezone,
        latitude: Number(location.latitude),
        longitude: Number(location.longitude),
        allowedRadiusMeters: location.allowedRadiusMeters,
      },
      summary: {
        employees: employeeCount.total,
        assigned: assigned.length,
        present: assigned.filter(row => row.clockInAt !== null).length,
        late: assigned.filter(row => Number(row.lateMinutes ?? 0) > 0).length,
        notArrived: assigned.filter(row => row.clockInAt === null).length,
        monthlyEarnedInr: Number(earned.total ?? 0),
        activeShifts: activeShifts.total,
      },
      attendance: assigned.map(row => ({ ...row, scheduledStart: row.scheduledStart.toISOString(), scheduledEnd: row.scheduledEnd.toISOString(), clockInAt: row.clockInAt?.toISOString() ?? null, clockOutAt: row.clockOutAt?.toISOString() ?? null })),
    };
  });
}
