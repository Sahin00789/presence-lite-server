-- Biometric consent is not stored (static UI text is enough); remove unused table/column.
ALTER TABLE "employee_face_profiles" DROP COLUMN IF EXISTS "consent_record_id";
DROP TABLE IF EXISTS "biometric_consents";
DROP TYPE IF EXISTS "public"."biometric_consent_type";
