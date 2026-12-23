CREATE TYPE "public"."employee_day_type" AS ENUM('HOLIDAY', 'OFF_DAY', 'LEAVE');--> statement-breakpoint
CREATE TYPE "public"."overtime_assignment_status" AS ENUM('SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "employee_day_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"record_date" date NOT NULL,
	"day_type" "employee_day_type" NOT NULL,
	"reason" varchar(32),
	"holiday_id" uuid,
	"payment_rule_id" uuid,
	"amount_inr" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_day_record_amount_nonnegative" CHECK ("employee_day_records"."amount_inr" >= 0)
);
--> statement-breakpoint
CREATE TABLE "employee_general_payment_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"holiday_pay" integer NOT NULL,
	"off_day_pay" integer NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_general_payment_rule_nonnegative" CHECK ("employee_general_payment_rules"."holiday_pay" >= 0 AND "employee_general_payment_rules"."off_day_pay" >= 0)
);
--> statement-breakpoint
CREATE TABLE "holidays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"holiday_date" date NOT NULL,
	"name" varchar(120) NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "overtime_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"work_date" date NOT NULL,
	"scheduled_start" timestamp with time zone NOT NULL,
	"scheduled_end" timestamp with time zone NOT NULL,
	"actual_start" timestamp with time zone,
	"actual_end" timestamp with time zone,
	"overtime_pay" integer NOT NULL,
	"status" "overtime_assignment_status" DEFAULT 'SCHEDULED' NOT NULL,
	"notes" varchar(500),
	"cancellation_reason" varchar(240),
	"created_by_user_id" uuid,
	"completed_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "overtime_assignment_pay_nonnegative" CHECK ("overtime_assignments"."overtime_pay" >= 0),
	CONSTRAINT "overtime_assignment_interval_positive" CHECK ("overtime_assignments"."scheduled_end" > "overtime_assignments"."scheduled_start"),
	CONSTRAINT "overtime_actual_interval_positive" CHECK ("overtime_assignments"."actual_start" IS NULL OR "overtime_assignments"."actual_end" IS NULL OR "overtime_assignments"."actual_end" > "overtime_assignments"."actual_start")
);
--> statement-breakpoint
ALTER TABLE "employee_day_records" ADD CONSTRAINT "employee_day_records_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_day_records" ADD CONSTRAINT "employee_day_records_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_day_records" ADD CONSTRAINT "employee_day_records_holiday_id_holidays_id_fk" FOREIGN KEY ("holiday_id") REFERENCES "public"."holidays"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_day_records" ADD CONSTRAINT "employee_day_records_payment_rule_id_employee_general_payment_rules_id_fk" FOREIGN KEY ("payment_rule_id") REFERENCES "public"."employee_general_payment_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_general_payment_rules" ADD CONSTRAINT "employee_general_payment_rules_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_general_payment_rules" ADD CONSTRAINT "employee_general_payment_rules_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_general_payment_rules" ADD CONSTRAINT "employee_general_payment_rules_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overtime_assignments" ADD CONSTRAINT "overtime_assignments_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overtime_assignments" ADD CONSTRAINT "overtime_assignments_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overtime_assignments" ADD CONSTRAINT "overtime_assignments_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overtime_assignments" ADD CONSTRAINT "overtime_assignments_completed_by_user_id_users_id_fk" FOREIGN KEY ("completed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_day_record_employee_date_uq" ON "employee_day_records" USING btree ("organisation_id","employee_id","record_date");--> statement-breakpoint
CREATE INDEX "employee_day_record_organisation_date_idx" ON "employee_day_records" USING btree ("organisation_id","record_date");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_general_payment_rule_effective_uq" ON "employee_general_payment_rules" USING btree ("employee_id","effective_from");--> statement-breakpoint
CREATE INDEX "employee_general_payment_rule_lookup_idx" ON "employee_general_payment_rules" USING btree ("organisation_id","employee_id","effective_from");--> statement-breakpoint
CREATE UNIQUE INDEX "holiday_organisation_date_uq" ON "holidays" USING btree ("organisation_id","holiday_date");--> statement-breakpoint
CREATE INDEX "holiday_organisation_date_idx" ON "holidays" USING btree ("organisation_id","holiday_date");--> statement-breakpoint
CREATE INDEX "overtime_assignment_organisation_date_idx" ON "overtime_assignments" USING btree ("organisation_id","work_date");--> statement-breakpoint
CREATE INDEX "overtime_assignment_employee_date_idx" ON "overtime_assignments" USING btree ("employee_id","work_date");
--> statement-breakpoint
INSERT INTO "employee_general_payment_rules" ("organisation_id", "employee_id", "effective_from", "holiday_pay", "off_day_pay")
SELECT "organisation_id", "id", DATE '0001-01-01', "holiday_pay", "off_day_pay"
FROM "employee_profiles"
ON CONFLICT ("employee_id", "effective_from") DO NOTHING;