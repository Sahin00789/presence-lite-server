-- Logged-device management: keep minimal per-session device metadata so users can
-- review and revoke sessions from other devices. IP and user agent are only shown
-- to the signed-in account that owns the sessions.
ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "user_agent" text;
ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "ip_address" varchar(64);
ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone DEFAULT now() NOT NULL;

DELETE FROM "auth_sessions" WHERE "expires_at" <= now();
