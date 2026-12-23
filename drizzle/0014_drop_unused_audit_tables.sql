-- Remove unused audit tables to reduce DB write load (android reference keeps verification inline on attendance rows).
ALTER TABLE "employee_attendance" DROP COLUMN IF EXISTS "arrival_verification_event_id";
ALTER TABLE "employee_attendance" DROP COLUMN IF EXISTS "departure_verification_event_id";

DROP TABLE IF EXISTS "attendance_verification_events";
DROP TABLE IF EXISTS "biometric_enrollment_events";

DROP TYPE IF EXISTS "public"."biometric_enrollment_event_type";
-- verification_status enum was only used by the removed audit tables.
DROP TYPE IF EXISTS "public"."verification_status";
