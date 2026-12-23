CREATE TABLE "employee_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"amount_inr" integer NOT NULL,
	"payment_date" date NOT NULL,
	"method" varchar(24) NOT NULL,
	"note" text,
	"idempotency_key" varchar(200) NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_amount_positive" CHECK ("employee_payments"."amount_inr" > 0),
	CONSTRAINT "payment_method_allowed" CHECK ("employee_payments"."method" IN ('CASH', 'BANK_TRANSFER', 'UPI', 'OTHER'))
);
--> statement-breakpoint
ALTER TABLE "employee_payments" ADD CONSTRAINT "employee_payments_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_payments" ADD CONSTRAINT "employee_payments_employee_id_employee_profiles_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_payments" ADD CONSTRAINT "employee_payments_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_idempotency_uq" ON "employee_payments" USING btree ("organisation_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "payment_employee_date_idx" ON "employee_payments" USING btree ("organisation_id","employee_id","payment_date");--> statement-breakpoint
INSERT INTO "employee_payments" ("id", "organisation_id", "employee_id", "amount_inr", "payment_date", "method", "note", "idempotency_key", "created_at")
SELECT "id", "organisation_id", "employee_id", -"amount_inr", "earning_date",
	COALESCE(NULLIF("metadata"->>'paymentMethod', ''), 'OTHER'),
	"description", "idempotency_key", "created_at"
FROM "employee_earning_ledger"
WHERE "source_type" = 'PAYMENT' AND "amount_inr" < 0
ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "employee_earning_ledger" WHERE "source_type" = 'PAYMENT';