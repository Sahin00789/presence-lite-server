import { z } from 'zod';

export const emailOtpRequestSchema = z.object({
  email: z.string().trim().email().max(320),
});

export const emailOtpVerifySchema = z.object({
  email: z.string().trim().email().max(320),
  code: z.string().regex(/^\d{6}$/),
  name: z.string().trim().min(1).max(180).optional(),
  role: z.enum(['OWNER', 'EMPLOYEE']).optional(),
  intent: z.enum(['SIGN_IN', 'REGISTER_OWNER']).optional().default('SIGN_IN'),
});

export const googleExchangeSchema = z.object({
  idToken: z.string().min(20).max(8192),
  role: z.enum(['OWNER', 'EMPLOYEE']).optional(),
  intent: z.enum(['SIGN_IN', 'REGISTER_OWNER']).optional().default('SIGN_IN'),
});

export const updateProfileSchema = z.object({
  name: z.string().trim().min(1).max(160),
});

export const sessionParamsSchema = z.object({
  id: z.string().uuid(),
});

export const createOrganisationSchema = z.object({
  organisationName: z.string().trim().min(2).max(180),
  premisesName: z.string().trim().min(2).max(160),
  address: z.string().trim().min(3).max(1000),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  allowedRadiusMeters: z.number().int().min(5).max(10000).default(100),
  timezone: z.string().min(3).max(64).default('Asia/Kolkata'),
});
