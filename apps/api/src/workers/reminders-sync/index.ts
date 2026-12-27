import type PgBoss from "pg-boss";
import { getPgBoss, JOBS } from "../../lib/pgboss.js";
import { syncAllRadicaleTasks } from "../../services/reminders/task-sync.js";

export type RemindersSyncCheckPayload = Record<string, never>;

export async function registerRemindersSyncWorkers(): Promise<void> {
  // Explicit opt-in: don't start exporting tasks until enabled.
  if (process.env.REMINDERS_SYNC_ENABLED !== "true") {
    console.log(
      "[Reminders Sync Worker] Disabled; set REMINDERS_SYNC_ENABLED=true to enable"
    );
    return;
  }

  const boss = await getPgBoss();

  await boss.createQueue(JOBS.REMINDERS_SYNC_CHECK);

  await boss.schedule(
    JOBS.REMINDERS_SYNC_CHECK,
    "* * * * *",
    {},
    {
      tz: "UTC",
      singletonKey: "reminders-sync-schedule",
    }
  );

  await boss.work(
    JOBS.REMINDERS_SYNC_CHECK,
    { batchSize: 1 },
    async (jobs: PgBoss.Job<RemindersSyncCheckPayload>[]) => {
      for (const job of jobs) {
        console.log(
          `[Reminders Sync Worker] Starting check ${job.id}`
        );

        await syncAllRadicaleTasks();
      }
    }
  );

  const startupJobId = await boss.send(
    JOBS.REMINDERS_SYNC_CHECK,
    {},
    {
      singletonSeconds: 30,
      singletonKey: "reminders-sync-startup",
    }
  );

  console.log(
    startupJobId
      ? `[Reminders Sync Worker] Registered; startup job ${startupJobId} queued`
      : "[Reminders Sync Worker] Registered; startup job already queued"
  );
}
