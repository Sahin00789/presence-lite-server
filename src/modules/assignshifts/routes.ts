import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, gt, gte, isNull, lt, ne, or } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { assignShifts, employeeDayRecords, employeeProfiles, holidays, premises, premisesShifts } from '../../db/schema.js';
import { businessWeekday, localDate } from '../../core/date.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { ownerOrganisation } from '../../core/tenant.js';
import { requireAuth } from '../auth/service.js';
import {
  assignmentIdParamsSchema,
  assignmentRangeSchema,
  createAssignmentSchema,
  employeeIdParamsSchema,
  saveEmployeeShiftScheduleSchema,
  updateAssignmentSchema,
} from './schema.js';
import {
  assignmentConflict,
  ensureScheduledAssignments,
  listEmployeeShiftSchedules,
  saveEmployeeShiftSchedule,
} from './service.js';

async function ownerGuard(request: FastifyRequest, reply: FastifyReply) {
  const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
  if (!organisationId) {
    await reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    return null;
  }
  return organisationId;
}

export async function registerAssignmentRoutes(app: FastifyInstance) {
  app.post('/shift-assignments', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const parsed = createAssignmentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: parsed.error.flatten() });
    const start = new Date(parsed.data.scheduledStart);
    const end = new Date(parsed.data.scheduledEnd);
    if (end <= start) return reply.code(400).send({ error: 'INVALID_SCHEDULE', message: 'Scheduled end must be after scheduled start. Shifts must start and end on the same day.' });
    const [employee] = await db.select({ id: employeeProfiles.id }).from(employeeProfiles)
      .where(and(eq(employeeProfiles.id, parsed.data.employeeId), eq(employeeProfiles.organisationId, organisationId), eq(employeeProfiles.status, 'ACTIVE')))
      .limit(1);
    const [shift] = await db.select({
      id: premisesShifts.id,
      dayName: premisesShifts.dayName,
      premisesId: premisesShifts.premisesId,
    }).from(premisesShifts)
      .where(and(eq(premisesShifts.id, parsed.data.premisesShiftId), eq(premisesShifts.organisationId, organisationId), eq(premisesShifts.isActive, true)))
      .limit(1);
    if (!employee || !shift) return reply.code(404).send({ error: 'ASSIGNMENT_TARGET_NOT_FOUND', message: 'Choose an active employee and shift in your organisation.' });
    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(and(eq(premises.id, shift.premisesId), eq(premises.organisationId, organisationId)))
      .limit(1);
    if (!location || businessWeekday(parsed.data.workDate) !== shift.dayName) {
      return reply.code(400).send({ error: 'SHIFT_WEEKDAY_MISMATCH', message: 'The assignment date does not match this shift’s weekday.' });
    }
    const startLocalDate = localDate(start, location.timezone);
    if (startLocalDate !== parsed.data.workDate) {
      return reply.code(400).send({ error: 'WORK_DATE_MISMATCH', message: 'Scheduled start must fall on the selected work date in the premises timezone.' });
    }
    const [holiday] = await db.select({ id: holidays.id }).from(holidays)
      .where(and(eq(holidays.organisationId, organisationId), eq(holidays.holidayDate, parsed.data.workDate)))
      .limit(1);
    if (holiday) return reply.code(409).send({ error: 'HOLIDAY_SHIFT_NOT_ALLOWED', message: 'Regular shifts cannot be assigned on a holiday; use overtime if work is required.' });
    // A per-shift leave record belongs to another assignment and must not block
    // adding a second, non-overlapping shift for the same employee and date.
    const [processedDay] = await db.select({ id: employeeDayRecords.id }).from(employeeDayRecords)
      .where(and(
        eq(employeeDayRecords.organisationId, organisationId),
        eq(employeeDayRecords.employeeId, employee.id),
        eq(employeeDayRecords.recordDate, parsed.data.workDate),
        isNull(employeeDayRecords.shiftAssignmentId),
      ))
      .limit(1);
    if (processedDay) return reply.code(409).send({ error: 'DATE_ALREADY_PROCESSED', message: 'A regular shift cannot be added after daily earnings have been posted.' });
    const conflict = await assignmentConflict(organisationId, employee.id, shift.id, parsed.data.workDate, start, end);
    if (conflict === 'ASSIGNMENT_EXISTS') return reply.code(409).send({ error: conflict, message: 'This employee already has this shift assigned for that date.' });
    if (conflict === 'SHIFT_OVERLAP') return reply.code(409).send({ error: conflict, message: 'This employee already has an overlapping shift assignment.' });
    if (conflict === 'WORK_OVERLAP') return reply.code(409).send({ error: conflict, message: 'Regular shifts cannot overlap assigned overtime.' });
    const [assignment] = await db.insert(assignShifts)
      .values({ ...parsed.data, scheduledStart: start, scheduledEnd: end, organisationId })
      .returning({
        id: assignShifts.id,
        employeeId: assignShifts.employeeId,
        premisesShiftId: assignShifts.premisesShiftId,
        workDate: assignShifts.workDate,
        scheduledStart: assignShifts.scheduledStart,
        scheduledEnd: assignShifts.scheduledEnd,
        presentPay: assignShifts.presentPay,
        halfShiftPay: assignShifts.halfShiftPay,
        absentPay: assignShifts.absentPay,
        leavePay: assignShifts.leavePay,
      });
    publishOrganisationUpdate(organisationId, ['assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return reply.code(201).send(assignment);
  });

  app.patch('/shift-assignments/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = assignmentIdParamsSchema.safeParse(request.params);
    const parsed = updateAssignmentSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return reply.code(400).send({ error: 'INVALID_REQUEST', details: parsed.success ? undefined : parsed.error.flatten() });
    }
    const start = new Date(parsed.data.scheduledStart);
    const end = new Date(parsed.data.scheduledEnd);
    if (end <= start) return reply.code(400).send({ error: 'INVALID_SCHEDULE', message: 'Scheduled end must be after scheduled start. Shifts must start and end on the same day.' });
    const [existing] = await db.select({ id: assignShifts.id, premisesShiftId: assignShifts.premisesShiftId }).from(assignShifts)
      .where(and(eq(assignShifts.id, params.data.id), eq(assignShifts.organisationId, organisationId)))
      .limit(1);
    if (!existing) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Shift assignment not found.' });
    const [employee] = await db.select({ id: employeeProfiles.id }).from(employeeProfiles)
      .where(and(eq(employeeProfiles.id, parsed.data.employeeId), eq(employeeProfiles.organisationId, organisationId), eq(employeeProfiles.status, 'ACTIVE')))
      .limit(1);
    const [shift] = await db.select({
      id: premisesShifts.id,
      dayName: premisesShifts.dayName,
      premisesId: premisesShifts.premisesId,
      isActive: premisesShifts.isActive,
    }).from(premisesShifts)
      .where(and(eq(premisesShifts.id, parsed.data.premisesShiftId), eq(premisesShifts.organisationId, organisationId)))
      .limit(1);
    if (!employee || !shift) return reply.code(404).send({ error: 'ASSIGNMENT_TARGET_NOT_FOUND', message: 'Choose an employee and shift in your organisation.' });
    if (!shift.isActive && shift.id !== existing.premisesShiftId) return reply.code(400).send({ error: 'SHIFT_INACTIVE', message: 'Only active shifts can be assigned.' });
    const [location] = await db.select({ timezone: premises.timezone }).from(premises)
      .where(and(eq(premises.id, shift.premisesId), eq(premises.organisationId, organisationId)))
      .limit(1);
    if (!location || businessWeekday(parsed.data.workDate) !== shift.dayName) {
      return reply.code(400).send({ error: 'SHIFT_WEEKDAY_MISMATCH', message: 'The assignment date does not match this shift’s weekday.' });
    }
    const startLocalDate = localDate(start, location.timezone);
    if (startLocalDate !== parsed.data.workDate) {
      return reply.code(400).send({ error: 'WORK_DATE_MISMATCH', message: 'Scheduled start must fall on the selected work date in the premises timezone.' });
    }
    if (parsed.data.status !== 'INACTIVE') {
      const [holiday] = await db.select({ id: holidays.id }).from(holidays)
        .where(and(eq(holidays.organisationId, organisationId), eq(holidays.holidayDate, parsed.data.workDate)))
        .limit(1);
      if (holiday) return reply.code(409).send({ error: 'HOLIDAY_SHIFT_NOT_ALLOWED', message: 'Regular shifts cannot be assigned on a holiday; use overtime if work is required.' });
      const [processedDay] = await db.select({ id: employeeDayRecords.id }).from(employeeDayRecords)
        .where(and(
          eq(employeeDayRecords.organisationId, organisationId),
          eq(employeeDayRecords.employeeId, employee.id),
          eq(employeeDayRecords.recordDate, parsed.data.workDate),
          or(
            isNull(employeeDayRecords.shiftAssignmentId),
            eq(employeeDayRecords.shiftAssignmentId, existing.id),
          ),
        ))
        .limit(1);
      if (processedDay) return reply.code(409).send({ error: 'DATE_ALREADY_PROCESSED', message: 'A regular shift cannot be assigned after daily earnings have been posted.' });
    }
    if (parsed.data.status !== 'INACTIVE') {
      const conflict = await assignmentConflict(organisationId, employee.id, shift.id, parsed.data.workDate, start, end, params.data.id);
      if (conflict === 'ASSIGNMENT_EXISTS') return reply.code(409).send({ error: conflict, message: 'This employee already has this shift assigned for that date.' });
      if (conflict === 'SHIFT_OVERLAP') return reply.code(409).send({ error: conflict, message: 'This employee already has an overlapping shift assignment.' });
      if (conflict === 'WORK_OVERLAP') return reply.code(409).send({ error: conflict, message: 'Regular shifts cannot overlap assigned overtime.' });
    }
    const [assignment] = await db.update(assignShifts)
      .set({ ...parsed.data, scheduledStart: start, scheduledEnd: end })
      .where(and(eq(assignShifts.id, params.data.id), eq(assignShifts.organisationId, organisationId)))
      .returning({
        id: assignShifts.id,
        employeeId: assignShifts.employeeId,
        premisesShiftId: assignShifts.premisesShiftId,
        workDate: assignShifts.workDate,
        scheduledStart: assignShifts.scheduledStart,
        scheduledEnd: assignShifts.scheduledEnd,
        presentPay: assignShifts.presentPay,
        halfShiftPay: assignShifts.halfShiftPay,
        absentPay: assignShifts.absentPay,
        leavePay: assignShifts.leavePay,
        status: assignShifts.status,
      });
    publishOrganisationUpdate(organisationId, ['assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return assignment;
  });

  app.delete('/shift-assignments/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = assignmentIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const [deleted] = await db.update(assignShifts).set({ status: 'INACTIVE' })
      .where(and(eq(assignShifts.id, params.data.id), eq(assignShifts.organisationId, organisationId)))
      .returning({ id: assignShifts.id });
    if (!deleted) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Shift assignment not found.' });
    publishOrganisationUpdate(organisationId, ['assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return reply.code(204).send();
  });

  app.get('/employees/:id/shift-assignments', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    const query = assignmentRangeSchema.safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    if (query.data.from && query.data.to) {
      const created = await ensureScheduledAssignments(organisationId, params.data.id, query.data.from, query.data.to);
      if (created > 0) {
        publishOrganisationUpdate(
          organisationId,
          ['assignments'],
          request.headers['x-presence-client-id'],
          { excludeSource: true, silent: true },
        );
      }
    }
    return db.select().from(assignShifts).where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.employeeId, params.data.id),
      ...(query.data.from ? [gte(assignShifts.workDate, query.data.from)] : []),
      ...(query.data.to ? [lt(assignShifts.workDate, query.data.to)] : []),
    )).orderBy(assignShifts.workDate);
  });

  app.get('/employees/:id/shift-schedules', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    return listEmployeeShiftSchedules(organisationId, params.data.id);
  });

  app.put('/employees/:id/shift-schedule', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = employeeIdParamsSchema.safeParse(request.params);
    const body = saveEmployeeShiftScheduleSchema.safeParse(request.body);
    if (!params.success || !body.success) {
      return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.success ? undefined : body.error.flatten() });
    }
    const result = await saveEmployeeShiftSchedule(organisationId, params.data.id, body.data.entries);
    if (result.type === 'employee-not-found') return reply.code(404).send({ error: 'EMPLOYEE_NOT_FOUND', message: 'Choose an active employee in your organisation.' });
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before scheduling shifts.' });
    if (result.type === 'shift-not-found') return reply.code(404).send({ error: 'SHIFT_NOT_FOUND', message: 'Choose active shifts that belong to your organisation.' });
    if (result.type === 'shift-overlap') return reply.code(409).send({ error: 'SHIFT_OVERLAP', message: `Shifts on ${result.dayName} overlap. Adjust their times before saving the weekly template.` });
    publishOrganisationUpdate(organisationId, ['assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return { schedules: result.schedules };
  });
}
