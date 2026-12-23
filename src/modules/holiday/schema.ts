import { z } from 'zod';

const isoDate = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(value => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  });

export const holidayParamsSchema = z.object({ id: z.string().uuid() });
export const holidayQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
}).refine(value => !value.from || !value.to || value.from <= value.to);
export const createHolidaySchema = z.object({
  date: isoDate,
  name: z.string().trim().min(2).max(120),
});
export const updateHolidaySchema = z.object({
  name: z.string().trim().min(2).max(120),
});
export const processDailyEarningsSchema = z.object({ date: isoDate });
