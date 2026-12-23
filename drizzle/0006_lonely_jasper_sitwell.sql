ALTER TABLE "organisations" ADD COLUMN "logo_public_id" text;--> statement-breakpoint
ALTER TABLE "organisations" ADD COLUMN "logo_version" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "profile_image_public_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "profile_image_version" integer;