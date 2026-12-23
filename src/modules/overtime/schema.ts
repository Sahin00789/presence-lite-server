import { z } from 'zod';

const isoDate = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(value => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  });
const isoDateTime = z.string().datetime({ offset: true });

export const overtimeIdParamsSchema = z.object({ id: z.string().uuid() });
export const overtimeQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  employeeId: z.string().uuid().optional(),
}).refine(value => !value.from || !value.to || value.from <= value.to);
export const createOvertimeSchema = z.object({
  employeeId: z.string().uuid(),
  workDate: isoDate,
  scheduledStart: isoDateTime,
  scheduledEnd: isoDateTime,
  overtimePay: z.number().int().positive().max(100_000_000),
  notes: z.string().trim().max(500).optional(),
});
export const updateOvertimeSchema = z.object({
  scheduledStart: isoDateTime.optional(),
  scheduledEnd: isoDateTime.optional(),
  overtimePay: z.number().int().positive().max(100_000_000).optional(),
  notes: z.string().trim().max(500).nullable().optional(),
}).refine(value => Object.keys(value).length > 0);
export const cancelOvertimeSchema = z.object({ reason: z.string().trim().min(3).max(240) });
export const manualOvertimeCompletionSchema = z.object({
  actualStart: isoDateTime,
  actualEnd: isoDateTime,
}).refine(value => new Date(value.actualEnd) > new Date(value.actualStart), {
  message: 'Actual end must be after actual start.',
  path: ['actualEnd'],
});
