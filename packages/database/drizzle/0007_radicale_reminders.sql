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
ALTER TABLE "time_blocks" ADD COLUMN IF NOT EXISTS "caldav_calendar_id" uuid;--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN IF NOT EXISTS "caldav_event_uid" varchar(500);--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN IF NOT EXISTS "caldav_event_url" varchar(1000);--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN IF NOT EXISTS "caldav_event_etag" varchar(255);--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN IF NOT EXISTS "caldav_synced_at" timestamp;--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN IF NOT EXISTS "caldav_sync_error" text;--> statement-breakpoint
ALTER TABLE "time_blocks" ADD COLUMN IF NOT EXISTS "caldav_delete_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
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
CREATE INDEX IF NOT EXISTS "task_reminder_sync_status_updated_idx" ON "task_reminder_sync" USING btree ("sync_status","updated_at");--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "time_blocks" ADD CONSTRAINT "time_blocks_caldav_calendar_id_calendars_id_fk" FOREIGN KEY ("caldav_calendar_id") REFERENCES "public"."calendars"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "time_blocks_caldav_event_uid_idx" ON "time_blocks" USING btree ("caldav_event_uid");

-- UPSTREAM SCHEMA CATCH-UP: 0004_aspiring_scarecrow.sql
CREATE TABLE IF NOT EXISTS "passkey_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"challenge" text NOT NULL,
	"purpose" text NOT NULL,
	"user_id" uuid,
	"origin" text NOT NULL,
	"rp_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"public_key" text NOT NULL,
	"counter" bigint NOT NULL,
	"transports" text[] DEFAULT '{}' NOT NULL,
	"backed_up" boolean NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "passkey_challenges" ADD CONSTRAINT "passkey_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "passkeys" ADD CONSTRAINT "passkeys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "passkey_challenges_expires_at_idx" ON "passkey_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "passkeys_user_id_idx" ON "passkeys" USING btree ("user_id");

-- UPSTREAM SCHEMA CATCH-UP: 0005_work_sessions.sql
CREATE TABLE IF NOT EXISTS "work_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_sessions_user_started_idx" ON "work_sessions" USING btree ("user_id","started_at");

-- UPSTREAM SCHEMA CATCH-UP: 0006_projects.sql
CREATE TABLE IF NOT EXISTS "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"color" varchar(7) DEFAULT '#6366F1' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "task_series" ADD COLUMN IF NOT EXISTS "project_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "project_id" uuid;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "projects" ADD CONSTRAINT "projects_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "projects_user_position_idx" ON "projects" USING btree ("user_id","position");--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "task_series" ADD CONSTRAINT "task_series_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_project_idx" ON "tasks" USING btree ("project_id");