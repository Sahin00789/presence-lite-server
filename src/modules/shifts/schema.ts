import { z } from 'zod';

const weekday = z.enum(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

const shiftFieldsSchema = z.object({
  shiftName: z.string().trim().min(2).max(100),
  dayName: weekday,
  startTime: time,
  endTime: time,
  halfShiftThresholdMinutes: z.number().int().min(0).max(1440),
});

export const shiftIdParamsSchema = z.object({ id: z.string().uuid() });
export const createShiftSchema = shiftFieldsSchema;
export const updateShiftSchema = shiftFieldsSchema.partial().extend({ isActive: z.boolean().optional() });
