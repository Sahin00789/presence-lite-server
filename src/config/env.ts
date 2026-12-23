import 'dotenv/config';
import { z } from 'zod';

const optionalValue = z.string().optional().transform(value => value?.trim() || undefined);

const webOrigins = z.string()
  .default('http://localhost:5173')
  .transform(value => value
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean))
  .pipe(z.array(z.string().url()).min(1));

export const env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  WEB_ORIGIN: webOrigins,
  DATABASE_URL: z.string().min(1),
  GOOGLE_CLIENT_ID: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  OTP_DEV_MODE: z.enum(['true', 'false']).default('false'),
  // Brevo transactional email over SMTP. Preferred when all three credentials are set.
  SMTP_HOST: optionalValue,
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  SMTP_USER: optionalValue,
  SMTP_PASS: optionalValue,
  SMTP_FROM: z.string().trim().default('Presence <noreply@presence.app>'),
  // Optional fallback when SMTP is not configured.
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  CLOUDINARY_CLOUD_NAME: optionalValue,
  CLOUDINARY_API_KEY: optionalValue,
  CLOUDINARY_API_SECRET: optionalValue,
  // Cloudinary asset folders are kept separate from the Android app uploads.
  CLOUDINARY_FOLDER: z.string().optional().transform(value => value?.trim().replace(/^\/+|\/+$/g, '') || 'presence-web'),
  SCHEDULER_ENABLED: z.enum(['true', 'false']).default('true'),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().positive().default(300_000),
}).superRefine((value, context) => {
  const configured = [value.CLOUDINARY_CLOUD_NAME, value.CLOUDINARY_API_KEY, value.CLOUDINARY_API_SECRET];
  if (configured.some(Boolean) && configured.some(value => !value)) {
    context.addIssue({
      code: 'custom',
      path: ['CLOUDINARY_API_SECRET'],
      message: 'Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET together.',
    });
  }
}).parse(process.env);
