CREATE TYPE "public"."leave_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "leave_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"premises_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"shift_assignment_id" uuid NOT NULL,
	"work_date" date NOT NULL,
	"status" "leave_status" DEFAULT 'PENDING' NOT NULL,
	"reason" varchar(1000) NOT NULL,
	"requested_by" uuid NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_remarks" varchar(1000),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_premises_id_premises_id_fk" FOREIGN KEY ("premises_id") REFERENCES "public"."premises"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_shift_assignment_id_assign_shifts_id_fk" FOREIGN KEY ("shift_assignment_id") REFERENCES "public"."assign_shifts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "leave_request_active_assignment_workdate_uq" ON "leave_requests" USING btree ("shift_assignment_id","work_date") WHERE "leave_requests"."status" IN ('PENDING', 'APPROVED');--> statement-breakpoint
CREATE INDEX "leave_request_org_premises_idx" ON "leave_requests" USING btree ("organisation_id","premises_id");--> statement-breakpoint
CREATE INDEX "leave_request_employee_workdate_idx" ON "leave_requests" USING btree ("employee_id","work_date");--> statement-breakpoint
CREATE INDEX "leave_request_org_status_idx" ON "leave_requests" USING btree ("organisation_id","status");