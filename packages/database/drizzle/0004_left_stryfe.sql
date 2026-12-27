ALTER TABLE "time_blocks" ADD COLUMN "caldav_calendar_id" uuid;--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN "caldav_event_uid" varchar(500);--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN "caldav_event_url" varchar(1000);--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN "caldav_event_etag" varchar(255);--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN "caldav_synced_at" timestamp;--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN "caldav_sync_error" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "time_blocks" ADD CONSTRAINT "time_blocks_caldav_calendar_id_calendars_id_fk" FOREIGN KEY ("caldav_calendar_id") REFERENCES "public"."calendars"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "time_blocks_caldav_event_uid_idx" ON "time_blocks" USING btree ("caldav_event_uid");