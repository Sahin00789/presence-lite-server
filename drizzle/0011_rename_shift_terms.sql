ALTER TABLE "premises_shifts" RENAME COLUMN "full_day_threshold_minutes" TO "full_shift_threshold_minutes";--> statement-breakpoint
ALTER TABLE "premises_shifts" RENAME COLUMN "halfday_threshold_minutes" TO "half_shift_threshold_minutes";--> statement-breakpoint
ALTER TABLE "assign_shifts" RENAME COLUMN "halfday_pay" TO "half_shift_pay";--> statement-breakpoint
ALTER TABLE "employee_shift_schedules" RENAME COLUMN "halfday_pay" TO "half_shift_pay";--> statement-breakpoint
ALTER TYPE "attendance_status" RENAME VALUE 'HALF_DAY' TO 'HALF_SHIFT';
