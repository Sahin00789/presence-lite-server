CREATE TABLE "employee_shift_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"premises_shift_id" uuid NOT NULL,
	"present_pay" integer NOT NULL,
	"halfday_pay" integer NOT NULL,
	"absent_pay" integer NOT NULL,
	"leave_pay" integer NOT NULL,
	"effective_from" date NOT NULL,
	"status" "record_status" DEFAULT 'ACTIVE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_shift_schedule_pay_nonnegative" CHECK ("employee_shift_schedules"."present_pay" >= 0 AND "employee_shift_schedules"."halfday_pay" >= 0 AND "employee_shift_schedules"."absent_pay" >= 0 AND "employee_shift_schedules"."leave_pay" >= 0)
);
--> statement-breakpoint
DROP INDEX "employee_day_record_employee_date_uq";--> statement-breakpoint
ALTER TABLE "assign_shifts" ADD COLUMN "employee_shift_schedule_id" uuid;--> statement-breakpoint
ALTER TABLE "employee_day_records" ADD COLUMN "shift_assignment_id" uuid;--> statement-breakpoint
UPDATE "employee_day_records" AS d
SET "shift_assignment_id" = l."shift_assignment_id"
FROM "leave_requests" AS l
WHERE d."day_type" = 'LEAVE'
	AND d."shift_assignment_id" IS NULL
	AND l."organisation_id" = d."organisation_id"
	AND l."employee_id" = d."employee_id"
	AND l."work_date" = d."record_date"
	AND l."status" = 'APPROVED';--> statement-breakpoint
ALTER TABLE "employee_shift_schedules" ADD CONSTRAINT "employee_shift_schedules_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_shift_schedules" ADD CONSTRAINT "employee_shift_schedules_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_shift_schedules" ADD CONSTRAINT "employee_shift_schedules_premises_shift_id_premises_shifts_id_fk" FOREIGN KEY ("premises_shift_id") REFERENCES "public"."premises_shifts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_shift_schedule_uq" ON "employee_shift_schedules" USING btree ("organisation_id","employee_id","premises_shift_id");--> statement-breakpoint
CREATE INDEX "employee_shift_schedule_employee_idx" ON "employee_shift_schedules" USING btree ("organisation_id","employee_id","status");--> statement-breakpoint
ALTER TABLE "assign_shifts" ADD CONSTRAINT "assign_shifts_employee_shift_schedule_id_employee_shift_schedules_id_fk" FOREIGN KEY ("employee_shift_schedule_id") REFERENCES "public"."employee_shift_schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_day_records" ADD CONSTRAINT "employee_day_records_shift_assignment_id_assign_shifts_id_fk" FOREIGN KEY ("shift_assignment_id") REFERENCES "public"."assign_shifts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_day_record_full_day_uq" ON "employee_day_records" USING btree ("organisation_id","employee_id","record_date") WHERE "employee_day_records"."shift_assignment_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_day_record_shift_uq" ON "employee_day_records" USING btree ("organisation_id","employee_id","record_date","shift_assignment_id") WHERE "employee_day_records"."shift_assignment_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "employee_day_record_shift_idx" ON "employee_day_records" USING btree ("shift_assignment_id");