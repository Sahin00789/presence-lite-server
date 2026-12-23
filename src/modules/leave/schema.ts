import { z } from 'zod';

const isoDate = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(value => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  });

export const leaveStatusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);

export const leaveIdParamsSchema = z.object({ id: z.string().uuid() });

export const upcomingLeaveQuerySchema = z.object({
  organisationId: z.string().uuid().optional(),
  days: z.coerce.number().int().min(1).max(60).optional().default(14),
});

export const leaveQuerySchema = z.object({
  status: leaveStatusSchema.optional(),
  employeeId: z.string().uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
}).refine(value => !value.from || !value.to || value.from <= value.to);

export const myLeaveQuerySchema = z.object({
  organisationId: z.string().uuid().optional(),
  status: leaveStatusSchema.optional(),
});

export const createLeaveSchema = z.object({
  organisationId: z.string().uuid().optional(),
  shiftAssignmentIds: z.array(z.string().uuid()).min(1, 'Select at least one shift').max(31),
  reason: z.string().trim().min(2, 'Reason must be at least 2 characters').max(1000),
});

export const reviewLeaveSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(1000).optional(),
});

export type CreateLeaveInput = z.infer<typeof createLeaveSchema>;
export type ReviewLeaveInput = z.infer<typeof reviewLeaveSchema>;
