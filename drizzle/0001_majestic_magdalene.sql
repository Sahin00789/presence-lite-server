ALTER TABLE "employee_attendance" ALTER COLUMN "arrival_latitude" SET DATA TYPE numeric(10, 7) USING "arrival_latitude"::numeric(10, 7);--> statement-breakpoint
ALTER TABLE "employee_attendance" ALTER COLUMN "arrival_longitude" SET DATA TYPE numeric(10, 7) USING "arrival_longitude"::numeric(10, 7);--> statement-breakpoint
ALTER TABLE "employee_attendance" ALTER COLUMN "departure_latitude" SET DATA TYPE numeric(10, 7) USING "departure_latitude"::numeric(10, 7);--> statement-breakpoint
ALTER TABLE "employee_attendance" ALTER COLUMN "departure_longitude" SET DATA TYPE numeric(10, 7) USING "departure_longitude"::numeric(10, 7);--> statement-breakpoint
ALTER TABLE "premises" ALTER COLUMN "latitude" SET DATA TYPE numeric(10, 7) USING "latitude"::numeric(10, 7);--> statement-breakpoint
ALTER TABLE "premises" ALTER COLUMN "longitude" SET DATA TYPE numeric(10, 7) USING "longitude"::numeric(10, 7);
