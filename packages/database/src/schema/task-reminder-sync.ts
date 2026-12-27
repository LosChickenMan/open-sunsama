import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./users";
import { calendarAccounts } from "./calendar-accounts";

export const taskReminderSync = pgTable(
  "task_reminder_sync",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),

    // Intentionally has no FK to tasks.
    // We retain this ID after local deletion so remote deletion can be retried.
    taskId: uuid("task_id").notNull(),

    // Prevent deleting the CalDAV account while sync mappings still exist.
    calendarAccountId: uuid("calendar_account_id")
      .notNull()
      .references(() => calendarAccounts.id, { onDelete: "restrict" }),

    collectionUrl: text("collection_url").notNull(),
    caldavUid: varchar("caldav_uid", { length: 255 }).notNull(),
    resourceUrl: text("resource_url"),
    etag: varchar("etag", { length: 512 }),

    syncStatus: varchar("sync_status", { length: 24 })
      .notNull()
      .default("pending_create"),

    lastSyncedAt: timestamp("last_synced_at"),
    lastLocalUpdatedAt: timestamp("last_local_updated_at"),
    localDeletedAt: timestamp("local_deleted_at"),

    lastError: text("last_error"),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("task_reminder_sync_user_task_unique")
      .on(table.userId, table.taskId),

    uniqueIndex("task_reminder_sync_remote_uid_unique")
      .on(table.calendarAccountId, table.collectionUrl, table.caldavUid),

    index("task_reminder_sync_user_status_idx")
      .on(table.userId, table.syncStatus),

    index("task_reminder_sync_status_updated_idx")
      .on(table.syncStatus, table.updatedAt),
  ]
);

export type TaskReminderSync = typeof taskReminderSync.$inferSelect;
export type NewTaskReminderSync = typeof taskReminderSync.$inferInsert;
