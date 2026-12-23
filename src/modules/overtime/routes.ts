import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ownerOrganisation } from '../../core/tenant.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { requireAuth } from '../auth/service.js';
import { cancelOvertimeSchema, createOvertimeSchema, manualOvertimeCompletionSchema, overtimeIdParamsSchema, overtimeQuerySchema, updateOvertimeSchema } from './schema.js';
import { cancelOvertime, completeOvertime, completeOvertimeManually, createOvertime, listOvertime, listOvertimeForEmployee, startOvertime, updateOvertime } from './service.js';

async function ownerGuard(request: FastifyRequest, reply: FastifyReply) {
  const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
  if (!organisationId) {
    await reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    return null;
  }
  return organisationId;
}

function publish(request: FastifyRequest, organisationId: string) {
  publishOrganisationUpdate(organisationId, ['overtime', 'assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
}

export async function registerOvertimeRoutes(app: FastifyInstance) {
  app.get('/overtime', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const query = overtimeQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: query.error.flatten() });
    return listOvertime(organisationId, query.data.from, query.data.to, query.data.employeeId);
  });

  app.get('/employee/overtime', { preHandler: requireAuth }, async (request, reply) => {
    const rows = await listOvertimeForEmployee(request.authUserId!);
    if (!rows) return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    return rows;
  });

  app.post('/overtime', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const body = createOvertimeSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const result = await createOvertime(organisationId, request.authUserId!, body.data);
    if (result.type === 'employee-not-found') return reply.code(404).send({ error: 'EMPLOYEE_NOT_FOUND', message: 'Choose an active employee in this organisation.' });
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before assigning overtime.' });
    if (result.type === 'invalid-interval') return reply.code(400).send({ error: 'INVALID_SCHEDULE', message: 'Scheduled end must be after scheduled start.' });
    if (result.type === 'work-date-mismatch') return reply.code(400).send({ error: 'WORK_DATE_MISMATCH', message: 'Scheduled start must fall on the selected work date in the premises timezone.' });
    if (result.type === 'overlap') return reply.code(409).send({ error: 'WORK_OVERLAP', message: 'This employee already has a shift or overtime assignment during the selected time.' });
    publish(request, organisationId);
    return reply.code(201).send(result.assignment);
  });

  app.patch('/overtime/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = overtimeIdParamsSchema.safeParse(request.params);
    const body = updateOvertimeSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await updateOvertime(organisationId, params.data.id, body.data);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Overtime assignment not found.' });
    if (result.type === 'not-editable') return reply.code(409).send({ error: 'OVERTIME_NOT_EDITABLE', message: 'Only scheduled overtime can be changed.' });
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before managing overtime.' });
    if (result.type === 'invalid-interval') return reply.code(400).send({ error: 'INVALID_SCHEDULE', message: 'Scheduled end must be after scheduled start.' });
    if (result.type === 'work-date-mismatch') return reply.code(400).send({ error: 'WORK_DATE_MISMATCH', message: 'Scheduled start must fall on the selected work date in the premises timezone.' });
    if (result.type === 'overlap') return reply.code(409).send({ error: 'WORK_OVERLAP', message: 'This employee already has a shift or overtime assignment during the selected time.' });
    publish(request, organisationId);
    return result.assignment;
  });

  app.post('/overtime/:id/start', { preHandler: requireAuth }, async (request, reply) => {
    const params = overtimeIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await startOvertime(request.authUserId!, params.data.id);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Overtime assignment not found.' });
    if (result.type === 'forbidden') return reply.code(403).send({ error: 'FORBIDDEN', message: 'Only the assigned employee or organisation owner can start this overtime.' });
    if (result.type === 'not-startable') return reply.code(409).send({ error: 'OVERTIME_NOT_STARTABLE', message: 'Only scheduled overtime can be started.' });
    publish(request, result.assignment.organisationId);
    return result.assignment;
  });

  app.post('/overtime/:id/complete', { preHandler: requireAuth }, async (request, reply) => {
    const params = overtimeIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await completeOvertime(request.authUserId!, params.data.id);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Overtime assignment not found.' });
    if (result.type === 'forbidden') return reply.code(403).send({ error: 'FORBIDDEN', message: 'Only the assigned employee or organisation owner can complete this overtime.' });
    if (result.type === 'not-in-progress') return reply.code(409).send({ error: 'OVERTIME_NOT_IN_PROGRESS', message: 'Start overtime before completing it.' });
    publish(request, result.assignment.organisationId);
    return result.assignment;
  });

  app.post('/overtime/:id/complete-manual', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = overtimeIdParamsSchema.safeParse(request.params);
    const body = manualOvertimeCompletionSchema.safeParse(request.body);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: params.error.flatten() });
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const result = await completeOvertimeManually(organisationId, request.authUserId!, params.data.id, body.data);
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before managing overtime.' });
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Overtime assignment not found.' });
    if (result.type === 'not-today') return reply.code(409).send({ error: 'TODAY_ONLY', message: 'Only today’s overtime can be completed manually.' });
    if (result.type === 'not-completable') return reply.code(409).send({ error: 'OVERTIME_NOT_COMPLETABLE', message: 'Only scheduled or active overtime can be completed manually.' });
    if (result.type === 'invalid-start-date') return reply.code(400).send({ error: 'INVALID_START_DATE', message: 'Overtime arrival must be on its scheduled work date.' });
    if (result.type === 'invalid-time-range') return reply.code(400).send({ error: 'INVALID_TIME_RANGE', message: 'Departure must be after arrival.' });
    if (result.type === 'future-time') return reply.code(400).send({ error: 'FUTURE_TIME', message: 'Overtime arrival and departure cannot be in the future.' });
    publish(request, organisationId);
    return result.assignment;
  });

  app.post('/overtime/:id/cancel', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = overtimeIdParamsSchema.safeParse(request.params);
    const body = cancelOvertimeSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await cancelOvertime(organisationId, params.data.id, body.data.reason);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Overtime assignment not found.' });
    if (result.type === 'not-cancellable') return reply.code(409).send({ error: 'OVERTIME_NOT_CANCELLABLE', message: 'Only scheduled overtime can be cancelled.' });
    publish(request, organisationId);
    return result.assignment;
  });
}

