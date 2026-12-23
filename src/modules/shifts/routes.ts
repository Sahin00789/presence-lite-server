import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth } from '../auth/service.js';
import { ownerOrganisation } from '../../core/tenant.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { createShiftSchema, shiftIdParamsSchema, updateShiftSchema } from './schema.js';
import { createShift, deleteShift, listShifts, updateShift } from './service.js';

async function ownerGuard(request: FastifyRequest, reply: FastifyReply) {
  const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
  if (!organisationId) {
    await reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    return null;
  }
  return organisationId;
}

export async function registerShiftRoutes(app: FastifyInstance) {
  app.get('/shifts', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    return listShifts(organisationId);
  });

  app.post('/shifts', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const parsed = createShiftSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: parsed.error.flatten() });
    const result = await createShift(organisationId, parsed.data);
    if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before creating shifts.' });
    if (result.type === 'invalid-time-range') return reply.code(400).send({ error: 'INVALID_SHIFT_TIME_RANGE', message: 'End time must be after start time. Shifts must start and end on the same day.' });
    if (result.type === 'invalid-thresholds') return reply.code(400).send({ error: 'INVALID_SHIFT_THRESHOLDS', message: 'Half shift minutes cannot exceed the full shift duration.' });
    if (result.type === 'overlap') return reply.code(409).send({ error: 'SHIFT_OVERLAP', message: 'An active shift already overlaps this weekday and time range.' });
    if (result.type !== 'ok') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Shift not found.' });
    publishOrganisationUpdate(organisationId, ['shifts', 'assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return reply.code(201).send(result.shift);
  });

  app.patch('/shifts/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = shiftIdParamsSchema.safeParse(request.params);
    const parsed = updateShiftSchema.safeParse(request.body);
    if (!params.success || !parsed.success || Object.keys(parsed.data).length === 0) {
      return reply.code(400).send({ error: 'INVALID_REQUEST', details: parsed.success ? undefined : parsed.error.flatten() });
    }
    const result = await updateShift(organisationId, params.data.id, parsed.data);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Shift not found.' });
    if (result.type === 'invalid-time-range') return reply.code(400).send({ error: 'INVALID_SHIFT_TIME_RANGE', message: 'End time must be after start time. Shifts must start and end on the same day.' });
    if (result.type === 'invalid-thresholds') return reply.code(400).send({ error: 'INVALID_SHIFT_THRESHOLDS', message: 'Half shift minutes cannot exceed the full shift duration.' });
    if (result.type === 'overlap') return reply.code(409).send({ error: 'SHIFT_OVERLAP', message: 'An active shift already overlaps this weekday and time range.' });
    if (result.type !== 'ok') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before creating shifts.' });
    publishOrganisationUpdate(organisationId, ['shifts', 'assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return result.shift;
  });

  app.delete('/shifts/:id', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = shiftIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await deleteShift(organisationId, params.data.id);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Shift not found.' });
    if (result.type === 'in-use') return reply.code(409).send({ error: 'SHIFT_IN_USE', message: 'This shift has dated assignments. Pause it instead so attendance and earnings stay intact.' });
    publishOrganisationUpdate(organisationId, ['shifts', 'assignments', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return reply.code(204).send();
  });
}
