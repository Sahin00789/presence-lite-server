import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ownerOrganisation } from '../../core/tenant.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { requireAuth } from '../auth/service.js';
import { createHolidaySchema, holidayParamsSchema, holidayQuerySchema, processDailyEarningsSchema, updateHolidaySchema } from './schema.js';
import { createHoliday, deleteHoliday, listHolidays, processDailyEarnings, renameHoliday } from './service.js';

async function ownerGuard(request: FastifyRequest, reply: FastifyReply) {
  const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
  if (!organisationId) {
    await reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    return null;
  }
  return organisationId;
}

export async function registerHolidayRoutes(app: FastifyInstance) {
  app.get('/holidays', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const query = holidayQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: query.error.flatten() });
    return listHolidays(organisationId, query.data.from, query.data.to);
  });

  app.post('/holidays', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const body = createHolidaySchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const result = await createHoliday(organisationId, request.authUserId!, body.data);
    if (result.type === 'assignments-exist') return reply.code(409).send({ error: 'HOLIDAY_ASSIGNMENTS_EXIST', message: 'Deactivate scheduled shifts before declaring this date a holiday.' });
    if (result.type === 'date-processed') return reply.code(409).send({ error: 'DATE_ALREADY_PROCESSED', message: 'Daily earnings have already been posted for this date.' });
    if (result.type === 'duplicate') return reply.code(409).send({ error: 'HOLIDAY_EXISTS', message: 'A holiday is already configured for this date.' });
    publishOrganisationUpdate(organisationId, ['holidays', 'assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return reply.code(201).send(result.holiday);
  });

  app.patch('/holidays/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = holidayParamsSchema.safeParse(request.params);
    const body = updateHolidaySchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await renameHoliday(organisationId, params.data.id, body.data);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Holiday not found.' });
    if (result.type === 'date-processed') return reply.code(409).send({ error: 'DATE_ALREADY_PROCESSED', message: 'A holiday name cannot be changed after daily earnings have been posted.' });
    publishOrganisationUpdate(organisationId, ['holidays'], request.headers['x-presence-client-id']);
    return result.holiday;
  });

  app.delete('/holidays/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = holidayParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await deleteHoliday(organisationId, params.data.id);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Holiday not found.' });
    if (result.type === 'date-processed') return reply.code(409).send({ error: 'DATE_ALREADY_PROCESSED', message: 'A holiday cannot be deleted after daily earnings have been posted.' });
    publishOrganisationUpdate(organisationId, ['holidays', 'assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return reply.code(204).send();
  });

  app.post('/holidays/process', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const body = processDailyEarningsSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    const result = await processDailyEarnings(organisationId, body.data.date);
    if (result.type === 'holiday-has-assignments') return reply.code(409).send({ error: 'HOLIDAY_ASSIGNMENTS_EXIST', message: 'Deactivate scheduled shifts before processing this holiday.' });
    if (result.type === 'payment-rule-missing') return reply.code(409).send({ error: 'PAYMENT_RULE_MISSING', employeeId: result.employeeId });
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before processing daily earnings.' });
    if (result.type === 'future-date') return reply.code(400).send({ error: 'FUTURE_DATE', message: 'Daily earnings can only be processed through the current premises date.' });
    if (result.processed) publishOrganisationUpdate(organisationId, ['holidays', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return result;
  });
}
