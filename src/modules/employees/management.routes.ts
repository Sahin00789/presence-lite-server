import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, count, eq, gte, lt, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import {
  assignShifts,
  authSessions,
  employeeAttendance,
  employeeDayRecords,
  employeeEarningLedger,
  employeeFaceProfiles,
  employeePayments,
  employeeGeneralPaymentRules,
  employeeProfiles,
  employeeShiftSchedules,
  leaveRequests,
  organisationMembers,
  overtimeAssignments,
  premises,
  users,
} from '../../db/schema.js';
import { localDate } from '../../core/date.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { ownerOrganisation } from '../../core/tenant.js';
import { requireAuth } from '../auth/service.js';
import { createEmployeeSchema, employeeIdParamsSchema, employeeStatusSchema, updateEmployeeSchema } from './schema.js';

async function ownerGuard(request: FastifyRequest, reply: FastifyReply) {
  const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
  if (!organisationId) {
    await reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    return null;
  }
  return organisationId;
}

export async function registerEmployeeManagementRoutes(app: FastifyInstance) {
  app.get('/employees', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(eq(premises.organisationId, organisationId)).limit(1);
    const today = localDate(new Date(), location?.timezone ?? 'Asia/Kolkata');
    const monthStart = `${today.slice(0, 7)}-01`;
    const [year, month] = today.split('-').map(Number);
    const nextMonth = new Date(Date.UTC(year, month, 1));
    const monthEnd = `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, '0')}-01`;

    const [rows, weeklyShifts, monthlyOvertime, monthlyLeaves, monthlyEarned, monthlyPaid] = await Promise.all([
      db.select({
        id: employeeProfiles.id,
        avatarUrl: users.photoUrl,
        employeeCode: employeeProfiles.employeeCode,
        fullName: employeeProfiles.fullName,
        email: employeeProfiles.email,
        phone: employeeProfiles.phone,
        address: employeeProfiles.address,
        gender: employeeProfiles.gender,
        designation: employeeProfiles.designation,
        status: employeeProfiles.status,
        joiningDate: employeeProfiles.joiningDate,
        holidayPay: employeeProfiles.holidayPay,
        offDayPay: employeeProfiles.offDayPay,
        faceEnrollmentStatus: employeeFaceProfiles.enrollmentStatus,
        faceEnrolledAt: employeeFaceProfiles.enrolledAt,
        faceLastVerifiedAt: employeeFaceProfiles.lastVerifiedAt,
      }).from(employeeProfiles)
        .leftJoin(users, eq(users.id, employeeProfiles.userId))
        .leftJoin(employeeFaceProfiles, and(eq(employeeFaceProfiles.employeeId, employeeProfiles.id), eq(employeeFaceProfiles.isActive, true)))
        .where(eq(employeeProfiles.organisationId, organisationId))
        .orderBy(employeeProfiles.fullName),
      db.select({ employeeId: employeeShiftSchedules.employeeId, total: count() }).from(employeeShiftSchedules)
        .where(and(eq(employeeShiftSchedules.organisationId, organisationId), eq(employeeShiftSchedules.status, 'ACTIVE')))
        .groupBy(employeeShiftSchedules.employeeId),
      db.select({ employeeId: overtimeAssignments.employeeId, total: count() }).from(overtimeAssignments)
        .where(and(
          eq(overtimeAssignments.organisationId, organisationId),
          eq(overtimeAssignments.status, 'COMPLETED'),
          gte(overtimeAssignments.workDate, monthStart),
          lt(overtimeAssignments.workDate, monthEnd),
        ))
        .groupBy(overtimeAssignments.employeeId),
      db.select({ employeeId: leaveRequests.employeeId, total: count() }).from(leaveRequests)
        .where(and(
          eq(leaveRequests.organisationId, organisationId),
          eq(leaveRequests.status, 'APPROVED'),
          gte(leaveRequests.workDate, monthStart),
          lt(leaveRequests.workDate, monthEnd),
        ))
        .groupBy(leaveRequests.employeeId),
      db.select({
        employeeId: employeeEarningLedger.employeeId,
        total: sql<number>`coalesce(sum(${employeeEarningLedger.amountInr}), 0)`,
      }).from(employeeEarningLedger)
        .where(and(
          eq(employeeEarningLedger.organisationId, organisationId),
          gte(employeeEarningLedger.earningDate, monthStart),
          lt(employeeEarningLedger.earningDate, monthEnd),
        ))
        .groupBy(employeeEarningLedger.employeeId),
      db.select({
        employeeId: employeePayments.employeeId,
        total: sql<number>`coalesce(sum(${employeePayments.amountInr}), 0)`,
      }).from(employeePayments)
        .where(and(
          eq(employeePayments.organisationId, organisationId),
          gte(employeePayments.paymentDate, monthStart),
          lt(employeePayments.paymentDate, monthEnd),
        ))
        .groupBy(employeePayments.employeeId),
    ]);

    const weeklyMap = new Map(weeklyShifts.map(row => [row.employeeId, Number(row.total)]));
    const overtimeMap = new Map(monthlyOvertime.map(row => [row.employeeId, Number(row.total)]));
    const leaveMap = new Map(monthlyLeaves.map(row => [row.employeeId, Number(row.total)]));
    const earnedMap = new Map(monthlyEarned.map(row => [row.employeeId, Math.round(Number(row.total))]));
    const paidMap = new Map(monthlyPaid.map(row => [row.employeeId, Math.round(Number(row.total))]));

    return rows.map(row => {
      const earnedInr = earnedMap.get(row.id) ?? 0;
      const paidInr = paidMap.get(row.id) ?? 0;
      return {
        ...row,
        weeklyShiftCount: weeklyMap.get(row.id) ?? 0,
        monthlyOvertimeCompleted: overtimeMap.get(row.id) ?? 0,
        monthlyLeaves: leaveMap.get(row.id) ?? 0,
        monthlyEarnedInr: earnedInr,
        monthlyPaidInr: paidInr,
        monthlyDueInr: earnedInr - paidInr,
      };
    });
  });

  app.post('/employees', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const parsed = createEmployeeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: parsed.error.flatten() });
    try {
      const [location] = await db.select({ timezone: premises.timezone }).from(premises)
        .where(eq(premises.organisationId, organisationId)).limit(1);
      if (!location) return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before creating employees.' });
      const employee = await db.transaction(async tx => {
        const [created] = await tx.insert(employeeProfiles).values({
          ...parsed.data,
          email: parsed.data.email.toLowerCase(),
          organisationId,
          phone: parsed.data.phone || null,
          address: parsed.data.address || null,
          gender: parsed.data.gender ?? null,
          designation: parsed.data.designation || null,
          holidayPay: parsed.data.holidayPay ?? 0,
          offDayPay: parsed.data.offDayPay ?? 0,
        }).returning({
          id: employeeProfiles.id,
          employeeCode: employeeProfiles.employeeCode,
          fullName: employeeProfiles.fullName,
          email: employeeProfiles.email,
          phone: employeeProfiles.phone,
          address: employeeProfiles.address,
          gender: employeeProfiles.gender,
          designation: employeeProfiles.designation,
          status: employeeProfiles.status,
          holidayPay: employeeProfiles.holidayPay,
          offDayPay: employeeProfiles.offDayPay,
        });
        await tx.insert(employeeGeneralPaymentRules).values({
          organisationId,
          employeeId: created.id,
          effectiveFrom: localDate(new Date(), location.timezone),
          holidayPay: parsed.data.holidayPay ?? 0,
          offDayPay: parsed.data.offDayPay ?? 0,
          createdByUserId: request.authUserId!,
        });
        return created;
      });
      publishOrganisationUpdate(organisationId, ['employees', 'attendance', 'earnings', 'leave'], request.headers['x-presence-client-id']);
      return reply.code(201).send(employee);
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
        request.log.warn({ err: error }, 'Employee create conflict');
        return reply.code(409).send({ error: 'EMPLOYEE_CONFLICT', message: 'Employee code or email is already in use in this organisation.' });
      }
      request.log.error({ err: error }, 'Employee create failed');
      throw error;
    }
  });

  app.patch('/employees/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    const parsed = updateEmployeeSchema.safeParse(request.body);
    if (!params.success || !parsed.success || Object.keys(parsed.data).length === 0) {
      return reply.code(400).send({ error: 'INVALID_REQUEST', details: parsed.success ? undefined : parsed.error.flatten() });
    }
    try {
      const changes = {
        ...parsed.data,
        ...(parsed.data.email ? { email: parsed.data.email.toLowerCase() } : {}),
        ...(parsed.data.phone !== undefined ? { phone: parsed.data.phone || null } : {}),
        ...(parsed.data.address !== undefined ? { address: parsed.data.address || null } : {}),
        ...(parsed.data.designation !== undefined ? { designation: parsed.data.designation || null } : {}),
        updatedAt: new Date(),
      };
      const [employee] = await db.update(employeeProfiles).set(changes)
        .where(and(eq(employeeProfiles.id, params.data.id), eq(employeeProfiles.organisationId, organisationId)))
        .returning({
          id: employeeProfiles.id,
          employeeCode: employeeProfiles.employeeCode,
          fullName: employeeProfiles.fullName,
          email: employeeProfiles.email,
          phone: employeeProfiles.phone,
          address: employeeProfiles.address,
          gender: employeeProfiles.gender,
          designation: employeeProfiles.designation,
          status: employeeProfiles.status,
          joiningDate: employeeProfiles.joiningDate,
          holidayPay: employeeProfiles.holidayPay,
          offDayPay: employeeProfiles.offDayPay,
        });
      if (!employee) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee not found.' });
      publishOrganisationUpdate(organisationId, ['employees', 'attendance', 'earnings', 'leave'], request.headers['x-presence-client-id']);
      return employee;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
        request.log.warn({ err: error }, 'Employee update conflict');
        return reply.code(409).send({ error: 'EMPLOYEE_CONFLICT', message: 'Employee code or email is already in use in this organisation.' });
      }
      request.log.error({ err: error }, 'Employee update failed');
      throw error;
    }
  });

  app.patch('/employees/:id/status', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    const body = employeeStatusSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const [employee] = await db.update(employeeProfiles)
      .set({ status: body.data.status, updatedAt: new Date() })
      .where(and(eq(employeeProfiles.id, params.data.id), eq(employeeProfiles.organisationId, organisationId)))
      .returning({ id: employeeProfiles.id, status: employeeProfiles.status });
    if (!employee) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee not found.' });
    publishOrganisationUpdate(organisationId, ['employees', 'attendance', 'earnings', 'leave'], request.headers['x-presence-client-id']);
    return employee;
  });

  app.delete('/employees/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const employeeId = params.data.id;

    try {
      const result = await db.transaction(async tx => {
        const [employee] = await tx.select({
          id: employeeProfiles.id,
          userId: employeeProfiles.userId,
          fullName: employeeProfiles.fullName,
        }).from(employeeProfiles)
          .where(and(eq(employeeProfiles.id, employeeId), eq(employeeProfiles.organisationId, organisationId)))
          .limit(1);
        if (!employee) return { status: 'not_found' as const };

        const [ledger] = await tx.select({ id: employeeEarningLedger.id }).from(employeeEarningLedger)
          .where(and(eq(employeeEarningLedger.organisationId, organisationId), eq(employeeEarningLedger.employeeId, employeeId)))
          .limit(1);
        if (ledger) return { status: 'blocked' as const, reason: 'payroll' as const };

        const [attendance] = await tx.select({ id: employeeAttendance.id }).from(employeeAttendance)
          .innerJoin(assignShifts, eq(employeeAttendance.shiftAssignmentId, assignShifts.id))
          .where(and(
            eq(employeeAttendance.organisationId, organisationId),
            eq(assignShifts.organisationId, organisationId),
            eq(assignShifts.employeeId, employeeId),
          ))
          .limit(1);
        if (attendance) return { status: 'blocked' as const, reason: 'attendance' as const };

        const [overtime] = await tx.select({ id: overtimeAssignments.id }).from(overtimeAssignments)
          .where(and(eq(overtimeAssignments.organisationId, organisationId), eq(overtimeAssignments.employeeId, employeeId)))
          .limit(1);
        if (overtime) return { status: 'blocked' as const, reason: 'overtime' as const };

        // Remove child records in FK-safe order before deleting the profile.
        await tx.delete(leaveRequests).where(and(eq(leaveRequests.organisationId, organisationId), eq(leaveRequests.employeeId, employeeId)));
        await tx.delete(employeeDayRecords).where(and(eq(employeeDayRecords.organisationId, organisationId), eq(employeeDayRecords.employeeId, employeeId)));
        await tx.delete(assignShifts).where(and(eq(assignShifts.organisationId, organisationId), eq(assignShifts.employeeId, employeeId)));
        await tx.delete(employeeFaceProfiles).where(and(eq(employeeFaceProfiles.organisationId, organisationId), eq(employeeFaceProfiles.employeeId, employeeId)));
        await tx.delete(employeeProfiles).where(and(eq(employeeProfiles.id, employeeId), eq(employeeProfiles.organisationId, organisationId)));

        if (employee.userId) {
          await tx.update(organisationMembers)
            .set({ status: 'INACTIVE' })
            .where(and(
              eq(organisationMembers.organisationId, organisationId),
              eq(organisationMembers.userId, employee.userId),
              eq(organisationMembers.role, 'EMPLOYEE'),
            ));
          await tx.delete(authSessions).where(eq(authSessions.userId, employee.userId));
        }

        return { status: 'deleted' as const, fullName: employee.fullName };
      });

      if (result.status === 'not_found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee not found.' });
      if (result.status === 'blocked') {
        const message = result.reason === 'payroll'
          ? 'This employee has payroll history and cannot be deleted. Deactivate them instead.'
          : result.reason === 'attendance'
            ? 'This employee has attendance history and cannot be deleted. Deactivate them instead.'
            : 'This employee has overtime history and cannot be deleted. Deactivate them instead.';
        return reply.code(409).send({ error: 'EMPLOYEE_HAS_HISTORY', message });
      }

      publishOrganisationUpdate(organisationId, ['employees', 'attendance', 'earnings', 'leave'], request.headers['x-presence-client-id']);
      return reply.code(204).send();
    } catch (error) {
      request.log.error({ err: error }, 'Employee delete failed');
      throw error;
    }
  });
}
