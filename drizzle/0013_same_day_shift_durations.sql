-- Recompute full shift durations as same-day spans. Shifts with end <= start
-- are no longer valid; deactivate them and zero their thresholds.
UPDATE "premises_shifts"
SET "full_shift_threshold_minutes" = (
  (EXTRACT(HOUR FROM "end_time") * 60 + EXTRACT(MINUTE FROM "end_time"))
  - (EXTRACT(HOUR FROM "start_time") * 60 + EXTRACT(MINUTE FROM "start_time"))
)::int,
    "updated_at" = now()
WHERE (
  (EXTRACT(HOUR FROM "end_time") * 60 + EXTRACT(MINUTE FROM "end_time"))
  - (EXTRACT(HOUR FROM "start_time") * 60 + EXTRACT(MINUTE FROM "start_time"))
) > 0;--> statement-breakpoint
UPDATE "premises_shifts"
SET "half_shift_threshold_minutes" = "full_shift_threshold_minutes",
    "updated_at" = now()
WHERE "half_shift_threshold_minutes" > "full_shift_threshold_minutes";--> statement-breakpoint
UPDATE "premises_shifts"
SET "full_shift_threshold_minutes" = 0,
    "half_shift_threshold_minutes" = 0,
    "is_active" = false,
    "updated_at" = now()
WHERE (
  (EXTRACT(HOUR FROM "end_time") * 60 + EXTRACT(MINUTE FROM "end_time"))
  - (EXTRACT(HOUR FROM "start_time") * 60 + EXTRACT(MINUTE FROM "start_time"))
) <= 0;
