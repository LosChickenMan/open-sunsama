CREATE TABLE IF NOT EXISTS "task_reminder_sync" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"calendar_account_id" uuid NOT NULL,
	"collection_url" text NOT NULL,
	"caldav_uid" varchar(255) NOT NULL,
	"resource_url" text,
	"etag" varchar(512),
	"sync_status" varchar(24) DEFAULT 'pending_create' NOT NULL,
	"last_synced_at" timestamp,
	"last_local_updated_at" timestamp,
	"local_deleted_at" timestamp,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "task_reminder_sync" ADD CONSTRAINT "task_reminder_sync_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "task_reminder_sync" ADD CONSTRAINT "task_reminder_sync_calendar_account_id_calendar_accounts_id_fk" FOREIGN KEY ("calendar_account_id") REFERENCES "public"."calendar_accounts"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_reminder_sync_user_task_unique" ON "task_reminder_sync" USING btree ("user_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_reminder_sync_remote_uid_unique" ON "task_reminder_sync" USING btree ("calendar_account_id","collection_url","caldav_uid");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_reminder_sync_user_status_idx" ON "task_reminder_sync" USING btree ("user_id","sync_status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_reminder_sync_status_updated_idx" ON "task_reminder_sync" USING btree ("sync_status","updated_at");