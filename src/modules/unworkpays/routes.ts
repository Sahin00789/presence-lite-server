import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth/service.js';
import { ownerOrganisation } from '../../core/tenant.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { unworkPayParamsSchema, unworkPaySchema } from './schema.js';
import { listEmployeePaymentRules, updateEmployeeUnworkPay } from './service.js';

export async function registerUnworkPayRoutes(app: FastifyInstance) {
  app.get('/employees/:id/payment-rules', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
    if (!organisationId) return reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    const params = unworkPayParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const rules = await listEmployeePaymentRules(organisationId, params.data.id);
    if (!rules) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee not found.' });
    return rules;
  });

  app.patch('/employees/:id/unwork-pay', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
    if (!organisationId) return reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    const params = unworkPayParamsSchema.safeParse(request.params);
    const body = unworkPaySchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await updateEmployeeUnworkPay(organisationId, params.data.id, body.data.holidayPay, body.data.offDayPay, request.authUserId!, body.data.effectiveFrom);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Employee not found.' });
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before managing employee payment rules.' });
    if (result.type === 'past-effective-date') return reply.code(400).send({ error: 'INVALID_EFFECTIVE_DATE', message: 'Payment rules cannot be backdated.' });
    if (result.type === 'date-already-processed') return reply.code(409).send({ error: 'DATE_ALREADY_PROCESSED', message: 'Payment rules cannot change after daily earnings have been posted.' });
    publishOrganisationUpdate(organisationId, ['employees', 'attendance', 'earnings'], request.headers['x-presence-client-id']);
    return reply.code(204).send();
  });
}
