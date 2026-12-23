UPDATE "premises_shifts"
SET "full_shift_threshold_minutes" = CASE
  WHEN (
    (EXTRACT(HOUR FROM "end_time") * 60 + EXTRACT(MINUTE FROM "end_time"))
    - (EXTRACT(HOUR FROM "start_time") * 60 + EXTRACT(MINUTE FROM "start_time"))
  ) > 0
  THEN (
    (EXTRACT(HOUR FROM "end_time") * 60 + EXTRACT(MINUTE FROM "end_time"))
    - (EXTRACT(HOUR FROM "start_time") * 60 + EXTRACT(MINUTE FROM "start_time"))
  )::int
  ELSE (
    (EXTRACT(HOUR FROM "end_time") * 60 + EXTRACT(MINUTE FROM "end_time"))
    - (EXTRACT(HOUR FROM "start_time") * 60 + EXTRACT(MINUTE FROM "start_time"))
  )::int + 1440
END;--> statement-breakpoint
UPDATE "premises_shifts"
SET "half_shift_threshold_minutes" = "full_shift_threshold_minutes"
WHERE "half_shift_threshold_minutes" > "full_shift_threshold_minutes";
