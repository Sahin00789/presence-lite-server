import { z } from 'zod';

const timezoneSchema = z.string().trim().min(3).max(64).refine(value => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'Use a valid time zone.');

export const ownerPaymentSchema = z.object({
  employeeId: z.string().uuid(),
  amountInr: z.number().int().positive().max(100_000_000),
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  method: z.enum(['CASH', 'BANK_TRANSFER', 'UPI', 'OTHER']),
  note: z.string().trim().max(240).optional(),
  idempotencyKey: z.string().trim().min(16).max(200),
});

export const updateOrganisationSchema = z.object({
  name: z.string().trim().min(2).max(180),
});

export const updatePremisesSchema = z.object({
  name: z.string().trim().min(2).max(160),
  address: z.string().trim().min(3).max(1000),
  timezone: timezoneSchema,
  allowedRadiusMeters: z.number().int().min(5).max(10000),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
}).refine(value => (value.latitude === undefined) === (value.longitude === undefined), {
  path: ['longitude'],
  message: 'Latitude and longitude must be provided together.',
});
