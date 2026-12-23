-- Every finalized earning event must remain visible in the append-only ledger,
-- including zero-value day and shift entries, so shift activity reconciles with
-- the employee ledger.

INSERT INTO "employee_earning_ledger" (
  "organisation_id",
  "employee_id",
  "entry_type",
  "amount_inr",
  "earning_date",
  "source_type",
  "source_id",
  "idempotency_key",
  "description"
)
SELECT
  d."organisation_id",
  d."employee_id",
  'CREDIT',
  d."amount_inr",
  d."record_date",
  d."day_type",
  d."id",
  'day:' || d."id"::text,
  CASE
    WHEN d."day_type" = 'HOLIDAY' THEN 'Holiday pay'
    WHEN d."day_type" = 'LEAVE' THEN 'Leave pay'
    WHEN d."reason" = 'PREMISES_OFFDAY' THEN 'Premises off-day pay'
    WHEN d."reason" = 'EMPLOYEE_OFFDAY' THEN 'Employee off-day pay'
    ELSE 'Off-day pay'
  END
FROM "employee_day_records" d
WHERE NOT EXISTS (
  SELECT 1
  FROM "employee_earning_ledger" l
  WHERE l."organisation_id" = d."organisation_id"
    AND l."idempotency_key" = 'day:' || d."id"::text
)
ON CONFLICT ("organisation_id", "idempotency_key") DO NOTHING;--> statement-breakpoint

INSERT INTO "employee_earning_ledger" (
  "organisation_id",
  "employee_id",
  "entry_type",
  "amount_inr",
  "earning_date",
  "source_type",
  "source_id",
  "idempotency_key",
  "description"
)
SELECT
  a."organisation_id",
  s."employee_id",
  'CREDIT',
  COALESCE(a."earning_amount_inr", 0),
  s."work_date",
  'ATTENDANCE',
  a."id",
  'attendance:' || a."id"::text || ':final',
  CASE a."status"
    WHEN 'PRESENT' THEN 'Present pay'
    WHEN 'HALF_SHIFT' THEN 'Half shift pay'
    WHEN 'ABSENT' THEN 'Absent pay'
    ELSE 'Attendance pay'
  END
FROM "employee_attendance" a
INNER JOIN "assign_shifts" s ON s."id" = a."shift_assignment_id"
WHERE a."finalized_at" IS NOT NULL
  AND a."status" IN ('PRESENT', 'HALF_SHIFT', 'ABSENT')
  AND NOT EXISTS (
    SELECT 1
    FROM "employee_earning_ledger" l
    WHERE l."organisation_id" = a."organisation_id"
      AND l."idempotency_key" = 'attendance:' || a."id"::text || ':final'
  )
ON CONFLICT ("organisation_id", "idempotency_key") DO NOTHING;--> statement-breakpoint

INSERT INTO "employee_earning_ledger" (
  "organisation_id",
  "employee_id",
  "entry_type",
  "amount_inr",
  "earning_date",
  "source_type",
  "source_id",
  "idempotency_key",
  "description"
)
SELECT
  o."organisation_id",
  o."employee_id",
  'CREDIT',
  o."overtime_pay",
  o."work_date",
  'OVERTIME',
  o."id",
  'overtime:' || o."id"::text || ':finalized',
  'Overtime pay'
FROM "overtime_assignments" o
WHERE o."status" = 'COMPLETED'
  AND NOT EXISTS (
    SELECT 1
    FROM "employee_earning_ledger" l
    WHERE l."organisation_id" = o."organisation_id"
      AND l."idempotency_key" = 'overtime:' || o."id"::text || ':finalized'
  )
ON CONFLICT ("organisation_id", "idempotency_key") DO NOTHING;
