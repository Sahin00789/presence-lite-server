CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TYPE "public"."biometric_consent_type" AS ENUM('ENROLLMENT', 'ATTENDANCE_VERIFICATION');--> statement-breakpoint
CREATE TYPE "public"."biometric_enrollment_event_type" AS ENUM('INITIAL_ENROLLMENT', 'RE_ENROLLMENT', 'DISABLED', 'DELETION');--> statement-breakpoint
CREATE TYPE "public"."verification_status" AS ENUM('PASSED', 'FAILED', 'REVIEW');--> statement-breakpoint
CREATE TYPE "public"."attendance_verification_type" AS ENUM('ARRIVAL', 'DEPARTURE');--> statement-breakpoint
CREATE TABLE "attendance_verification_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"attendance_id" uuid,
	"shift_assignment_id" uuid NOT NULL,
	"face_profile_id" uuid,
	"verification_type" "attendance_verification_type" NOT NULL,
	"model_version" varchar(120),
	"face_match_score" numeric(8, 6),
	"liveness_result" "verification_status" NOT NULL,
	"gps_latitude" numeric(10, 7),
	"gps_longitude" numeric(10, 7),
	"gps_accuracy_meters" numeric(8, 2),
	"distance_from_premises_meters" integer,
	"workplace_status" varchar(24),
	"verification_status" "verification_status" NOT NULL,
	"failure_reason" varchar(300),
	"challenge_nonce_hash" varchar(128),
	"verified_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "biometric_consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"consent_type" "biometric_consent_type" NOT NULL,
	"consent_version" varchar(40) NOT NULL,
	"consent_text_hash" varchar(128) NOT NULL,
	"consented_at" timestamp with time zone NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"recorded_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "biometric_enrollment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"owner_user_id" uuid,
	"face_profile_id" uuid,
	"event_type" "biometric_enrollment_event_type" NOT NULL,
	"model_version" varchar(120),
	"result" "verification_status" NOT NULL,
	"failure_reason" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "employee_face_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"face_vector" vector NOT NULL,
	"model_version" varchar(120) NOT NULL,
	"embedding_version" varchar(80) NOT NULL,
	"enrollment_status" varchar(32) DEFAULT 'ENROLLED' NOT NULL,
	"consent_record_id" uuid NOT NULL,
	"enrolled_by" uuid,
	"enrolled_at" timestamp with time zone NOT NULL,
	"last_verified_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_face_profile_dimension_check" CHECK (vector_dims("employee_face_profiles"."face_vector") BETWEEN 1 AND 2000)
);
--> statement-breakpoint
ALTER TABLE "employee_attendance" ADD COLUMN "scheduled_end_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "employee_attendance" ADD COLUMN "arrival_verification_event_id" uuid;--> statement-breakpoint
ALTER TABLE "employee_attendance" ADD COLUMN "departure_verification_event_id" uuid;--> statement-breakpoint
ALTER TABLE "employee_attendance" ADD COLUMN "departure_location_status" varchar(24);--> statement-breakpoint
ALTER TABLE "employee_attendance" ADD COLUMN "review_status" varchar(24) DEFAULT 'NOT_STARTED' NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance_verification_events" ADD CONSTRAINT "attendance_verification_events_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_verification_events" ADD CONSTRAINT "attendance_verification_events_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_verification_events" ADD CONSTRAINT "attendance_verification_events_attendance_id_employee_attendance_id_fk" FOREIGN KEY ("attendance_id") REFERENCES "public"."employee_attendance"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_verification_events" ADD CONSTRAINT "attendance_verification_events_shift_assignment_id_assign_shifts_id_fk" FOREIGN KEY ("shift_assignment_id") REFERENCES "public"."assign_shifts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_verification_events" ADD CONSTRAINT "attendance_verification_events_face_profile_id_employee_face_profiles_id_fk" FOREIGN KEY ("face_profile_id") REFERENCES "public"."employee_face_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_consents" ADD CONSTRAINT "biometric_consents_recorded_by_user_id_users_id_fk" FOREIGN KEY ("recorded_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_enrollment_events" ADD CONSTRAINT "biometric_enrollment_events_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_enrollment_events" ADD CONSTRAINT "biometric_enrollment_events_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_enrollment_events" ADD CONSTRAINT "biometric_enrollment_events_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_enrollment_events" ADD CONSTRAINT "biometric_enrollment_events_face_profile_id_employee_face_profiles_id_fk" FOREIGN KEY ("face_profile_id") REFERENCES "public"."employee_face_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_face_profiles" ADD CONSTRAINT "employee_face_profiles_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_face_profiles" ADD CONSTRAINT "employee_face_profiles_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_face_profiles" ADD CONSTRAINT "employee_face_profiles_consent_record_id_biometric_consents_id_fk" FOREIGN KEY ("consent_record_id") REFERENCES "public"."biometric_consents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_face_profiles" ADD CONSTRAINT "employee_face_profiles_enrolled_by_users_id_fk" FOREIGN KEY ("enrolled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_verification_assignment_type_uq" ON "attendance_verification_events" USING btree ("shift_assignment_id","verification_type") WHERE "attendance_verification_events"."verification_status" = 'PASSED';--> statement-breakpoint
CREATE INDEX "attendance_verification_org_status_idx" ON "attendance_verification_events" USING btree ("organisation_id","verification_status","received_at");--> statement-breakpoint
CREATE INDEX "attendance_verification_employee_idx" ON "attendance_verification_events" USING btree ("organisation_id","employee_id","received_at");--> statement-breakpoint
CREATE INDEX "biometric_consent_employee_idx" ON "biometric_consents" USING btree ("organisation_id","employee_id","consent_type","consented_at");--> statement-breakpoint
CREATE INDEX "biometric_enrollment_event_employee_idx" ON "biometric_enrollment_events" USING btree ("organisation_id","employee_id","created_at");--> statement-breakpoint
CREATE INDEX "employee_face_profile_org_employee_idx" ON "employee_face_profiles" USING btree ("organisation_id","employee_id","is_active");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_face_profile_one_active_uq" ON "employee_face_profiles" USING btree ("employee_id") WHERE "employee_face_profiles"."is_active" = true;
