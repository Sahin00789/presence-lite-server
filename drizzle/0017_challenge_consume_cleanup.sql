-- Challenges are deleted on consume; no need to keep consumed rows/column.
DELETE FROM "biometric_verification_challenges" WHERE "consumed_at" IS NOT NULL OR "expires_at" <= now();
ALTER TABLE "biometric_verification_challenges" DROP COLUMN IF EXISTS "consumed_at";
