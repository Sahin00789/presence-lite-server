import { z } from 'zod';

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), 'Invalid date');
export const isoDateTime = z.string().datetime({ offset: true });
export const assignmentIdParamsSchema = z.object({ id: z.string().uuid() });
export const employeeIdParamsSchema = z.object({ id: z.string().uuid() });
export const assignmentRangeSchema = z.object({ from: isoDate.optional(), to: isoDate.optional() });
export const createAssignmentSchema = z.object({
  employeeId: z.string().uuid(),
  premisesShiftId: z.string().uuid(),
  workDate: isoDate,
  scheduledStart: isoDateTime,
  scheduledEnd: isoDateTime,
  presentPay: z.number().int().min(0),
  halfShiftPay: z.number().int().min(0),
  absentPay: z.number().int().min(0),
  leavePay: z.number().int().min(0),
});
export const updateAssignmentSchema = createAssignmentSchema.extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional() });

export const saveEmployeeShiftScheduleSchema = z.object({
  entries: z.array(z.object({
    premisesShiftId: z.string().uuid(),
    presentPay: z.number().int().min(0),
    halfShiftPay: z.number().int().min(0),
    absentPay: z.number().int().min(0),
    leavePay: z.number().int().min(0),
  })).max(50),
}).refine(value => new Set(value.entries.map(entry => entry.premisesShiftId)).size === value.entries.length, {
  message: 'Each shift can only appear once in the weekly schedule.',
  path: ['entries'],
});
