-- Auth/OTP storage minimization: drop unused columns and avoid dead-row buildup.
ALTER TABLE "auth_sessions" DROP COLUMN IF EXISTS "device_label";
ALTER TABLE "auth_sessions" DROP COLUMN IF EXISTS "user_agent";
ALTER TABLE "auth_sessions" DROP COLUMN IF EXISTS "ip_address";
ALTER TABLE "auth_sessions" DROP COLUMN IF EXISTS "revoked_at";
ALTER TABLE "auth_sessions" DROP COLUMN IF EXISTS "last_used_at";
DROP INDEX IF EXISTS "auth_session_user_idx";
CREATE INDEX IF NOT EXISTS "auth_session_user_idx" ON "auth_sessions" ("user_id");

ALTER TABLE "otp_challenges" DROP COLUMN IF EXISTS "verified_at";
DROP INDEX IF EXISTS "otp_challenge_email_idx";
CREATE INDEX IF NOT EXISTS "otp_challenge_email_idx" ON "otp_challenges" ("email");

-- Remove stale rows left behind by the old revoke/accumulate behavior.
DELETE FROM "auth_sessions" WHERE "expires_at" <= now();
DELETE FROM "otp_challenges" WHERE "expires_at" <= now();
