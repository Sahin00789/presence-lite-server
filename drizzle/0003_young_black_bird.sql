CREATE TYPE "public"."face_enrollment_status" AS ENUM('NOT_ENROLLED', 'PENDING', 'ENROLLED', 'RE_ENROLLMENT_REQUIRED', 'DISABLED');--> statement-breakpoint
CREATE TABLE "biometric_verification_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"shift_assignment_id" uuid NOT NULL,
	"verification_type" "attendance_verification_type" NOT NULL,
	"nonce_hash" varchar(128) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "biometric_verification_challenges_nonce_hash_unique" UNIQUE("nonce_hash")
);
--> statement-breakpoint
ALTER TABLE "employee_face_profiles" ALTER COLUMN "enrollment_status" SET DEFAULT 'ENROLLED'::"public"."face_enrollment_status";--> statement-breakpoint
ALTER TABLE "employee_face_profiles" ALTER COLUMN "enrollment_status" SET DATA TYPE "public"."face_enrollment_status" USING "enrollment_status"::"public"."face_enrollment_status";--> statement-breakpoint
ALTER TABLE "biometric_verification_challenges" ADD CONSTRAINT "biometric_verification_challenges_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_verification_challenges" ADD CONSTRAINT "biometric_verification_challenges_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "biometric_verification_challenges" ADD CONSTRAINT "biometric_verification_challenges_shift_assignment_id_assign_shifts_id_fk" FOREIGN KEY ("shift_assignment_id") REFERENCES "public"."assign_shifts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "biometric_challenge_employee_expiry_idx" ON "biometric_verification_challenges" USING btree ("organisation_id","employee_id","expires_at");