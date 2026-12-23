import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { ownerOrganisation } from '../../core/tenant.js';
import { requireAuth } from '../auth/service.js';
import {
  createLeaveSchema,
  leaveIdParamsSchema,
  leaveQuerySchema,
  myLeaveQuerySchema,
  reviewLeaveSchema,
  upcomingLeaveQuerySchema,
} from './schema.js';
import {
  cancelLeaveRequest,
  createLeaveRequests,
  listMyLeave,
  listOrganisationLeave,
  listUpcomingShiftsForLeave,
  reviewLeaveRequest,
} from './service.js';

async function ownerGuard(request: FastifyRequest, reply: FastifyReply) {
  const organisationId = request.authUserId && await ownerOrganisation(request.authUserId);
  if (!organisationId) {
    await reply.code(403).send({ error: 'OWNER_ACCESS_REQUIRED', message: 'Owner access is required.' });
    return null;
  }
  return organisationId;
}

export async function registerLeaveRoutes(app: FastifyInstance) {
  app.get('/employee/leave/upcoming-shifts', { preHandler: requireAuth }, async (request, reply) => {
    const query = upcomingLeaveQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: query.error.flatten() });
    const shifts = await listUpcomingShiftsForLeave(request.authUserId!, query.data.organisationId, query.data.days);
    if (!shifts) return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    return shifts;
  });

  app.get('/employee/leave', { preHandler: requireAuth }, async (request, reply) => {
    const query = myLeaveQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: query.error.flatten() });
    const leave = await listMyLeave(
      request.authUserId!,
      query.data.organisationId,
      query.data.status,
      error => request.log.error({ err: error }, 'Leave pay settlement failed while listing employee leave'),
    );
    if (!leave) return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
    return leave;
  });

  app.post('/employee/leave', { preHandler: requireAuth }, async (request, reply) => {
    const body = createLeaveSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.error.flatten() });
    try {
      const result = await createLeaveRequests(request.authUserId!, body.data);
      if (result.type === 'employee-not-found') return reply.code(403).send({ error: 'EMPLOYEE_ACCESS_REQUIRED', message: 'An active employee profile is required.' });
      if (result.type === 'premises-required') return reply.code(409).send({ error: 'PREMISES_REQUIRED', message: 'Set up a premises before requesting leave.' });
      if (result.type === 'shift-not-found') return reply.code(404).send({ error: 'SHIFT_ASSIGNMENT_NOT_FOUND', message: 'One of the selected shifts is no longer available.' });
      if (result.type === 'past-work-date') return reply.code(409).send({ error: 'PAST_WORK_DATE', message: `Leave cannot be requested for ${result.workDate}; that shift has already passed.` });
      if (result.type === 'leave-overlap') return reply.code(409).send({ error: 'LEAVE_OVERLAP', message: `A pending or approved leave request already exists for ${result.workDate}.` });
      if (result.type === 'attendance-conflict') return reply.code(409).send({ error: 'ATTENDANCE_CONFLICT', message: `Attendance has already been recorded for ${result.workDate}.` });
      publishOrganisationUpdate(result.leaves[0].organisationId, ['leave', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
      return reply.code(201).send(result.leaves);
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
        return reply.code(409).send({ error: 'LEAVE_OVERLAP', message: 'A pending or approved leave request already exists for one of the selected shifts.' });
      }
      throw error;
    }
  });

  app.delete('/employee/leave/:id', { preHandler: requireAuth }, async (request, reply) => {
    const params = leaveIdParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const query = myLeaveQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST' });
    const result = await cancelLeaveRequest(request.authUserId!, query.data.organisationId, params.data.id);
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Leave request not found.' });
    if (result.type === 'not-cancellable') return reply.code(409).send({ error: 'LEAVE_NOT_CANCELLABLE', message: 'Only pending leave requests can be cancelled.' });
    publishOrganisationUpdate(result.organisationId, ['leave', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return { id: result.id, status: 'CANCELLED' };
  });

  app.get('/owner/leave', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const query = leaveQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: query.error.flatten() });
    return listOrganisationLeave(
      organisationId,
      query.data,
      error => request.log.error({ err: error }, 'Leave pay settlement failed while listing organisation leave'),
    );
  });

  app.post('/owner/leave/:id/review', { preHandler: requireAuth }, async (request, reply) => {
    const organisationId = await ownerGuard(request, reply);
    if (!organisationId) return;
    const params = leaveIdParamsSchema.safeParse(request.params);
    const body = reviewLeaveSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'INVALID_REQUEST', details: body.success ? undefined : body.error.flatten() });
    const result = await reviewLeaveRequest(
      organisationId,
      request.authUserId!,
      params.data.id,
      body.data,
      error => request.log.error({ err: error, leaveRequestId: params.data.id }, 'Leave pay settlement failed after approval'),
    );
    if (result.type === 'not-found') return reply.code(404).send({ error: 'NOT_FOUND', message: 'Leave request not found.' });
    if (result.type === 'already-reviewed') return reply.code(409).send({ error: 'LEAVE_ALREADY_REVIEWED', message: 'This leave request has already been reviewed.' });
    if (result.type === 'assignment-not-found') return reply.code(404).send({ error: 'SHIFT_ASSIGNMENT_NOT_FOUND', message: 'The shift assignment for this leave request no longer exists.' });
    if (result.type === 'attendance-conflict') return reply.code(409).send({ error: 'ATTENDANCE_CONFLICT', message: 'Attendance or clock-in already exists for this shift. Resolve that conflict before approving leave.' });
    publishOrganisationUpdate(organisationId, ['leave', 'attendance', 'earnings', 'employees'], request.headers['x-presence-client-id']);
    return result.leave;
  });
}
