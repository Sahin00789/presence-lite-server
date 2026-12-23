import { z } from 'zod';

export const unworkPayParamsSchema = z.object({ id: z.string().uuid() });
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
export const unworkPaySchema = z.object({
  holidayPay: z.number().int().min(0),
  offDayPay: z.number().int().min(0),
  effectiveFrom: isoDate.optional(),
});
