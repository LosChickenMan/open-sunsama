import { putVTodoSafely } from "./caldav-write.js";
import { syncInboundRadicaleReminders } from "./inbound-sync.js";
import { and, eq, getDb } from "@open-sunsama/database";
import {
  calendarAccounts,
  taskReminderSync,
  tasks,
} from "@open-sunsama/database/schema";
import { decrypt } from "../encryption.js";

const COLLECTION_NAME = "open-sunsama-reminders";

function normalizeHomeUrl(value: string): string {
  const url = new URL(value);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function collectionUrl(homeUrl: string): string {
  return new URL(
    `${COLLECTION_NAME}/`,
    normalizeHomeUrl(homeUrl)
  ).toString();
}

function escapeIcs(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function foldIcsLine(line: string): string {
  const output: string[] = [];
  let current = "";
  let bytes = 0;

  for (const character of line) {
    const size = Buffer.byteLength(character, "utf8");

    if (bytes + size > 75) {
      output.push(current);
      current = ` ${character}`;
      bytes = 1 + size;
    } else {
      current += character;
      bytes += size;
    }
  }

  output.push(current);
  return output.join("\r\n");
}

function formatIcsDateTime(value: Date): string {
  return value
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

function buildVTodo(
  task: typeof tasks.$inferSelect,
  uid = `open-sunsama-${task.id}@tasks.open-sunsama.local`
): string {
  const completed = task.completedAt !== null;

  const priorities: Record<string, number> = {
    P0: 1,
    P1: 3,
    P2: 5,
    P3: 9,
  };

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Open Sunsama//Reminders Integration//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VTODO",
    `UID:${escapeIcs(uid)}`,
    `DTSTAMP:${formatIcsDateTime(new Date())}`,
    `CREATED:${formatIcsDateTime(task.createdAt)}`,
    `LAST-MODIFIED:${formatIcsDateTime(task.updatedAt)}`,
    `SEQUENCE:${Math.floor(task.updatedAt.getTime() / 1000)}`,
    `SUMMARY:${escapeIcs(task.title)}`,
    ...(task.notes ? [
      `DESCRIPTION:${escapeIcs(task.notes)}`,
    ] : []),
    `PRIORITY:${priorities[task.priority] ?? 5}`,
    `STATUS:${completed ? "COMPLETED" : "NEEDS-ACTION"}`,
    `PERCENT-COMPLETE:${completed ? 100 : 0}`,
    ...(task.scheduledDate ? [
      `DUE;VALUE=DATE:${String(task.scheduledDate).slice(0, 10).replace(/-/g, "")}`,
    ] : []),
    ...(task.completedAt ? [
      `COMPLETED:${formatIcsDateTime(task.completedAt)}`,
    ] : []),
    "END:VTODO",
    "END:VCALENDAR",
  ];

  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}


export function patchExistingVTodo(
  icalData: string,
  uid: string,
  task: typeof tasks.$inferSelect
): string {
  const lines = icalData
    .replace(/\r\n[ \t]/g, "")
    .replace(/\n[ \t]/g, "")
    .split(/\r?\n/);

  const readProperty = (line: string) => {
    const colon = line.indexOf(":");
    if (colon < 0) return null;

    const rawKey = line.slice(0, colon);
    return {
      key: (rawKey.split(";", 1)[0] ?? rawKey)
        .split(".")
        .pop()
        ?.toUpperCase() ?? "",
      rawKey,
      value: line.slice(colon + 1),
    };
  };

  // Locate the VTODO with the requested UID, ignoring nested VALARM content.
  let inTodo = false;
  let depth = 0;
  let currentUid: string | null = null;
  let start = -1;
  let end = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const upper = line.toUpperCase();

    if (!inTodo) {
      if (upper === "BEGIN:VTODO") {
        inTodo = true;
        depth = 0;
        currentUid = null;
        start = i;
      }
      continue;
    }

    if (upper.startsWith("BEGIN:")) {
      depth++;
      continue;
    }

    if (upper.startsWith("END:")) {
      if (depth > 0) {
        depth--;
      } else if (upper === "END:VTODO") {
        if (currentUid === uid) {
          end = i;
          break;
        }
        inTodo = false;
      }
      continue;
    }

    if (depth === 0) {
      const property = readProperty(line);
      if (property?.key === "UID" && currentUid === null) {
        currentUid = property.value;
      }
    }
  }

  if (start < 0 || end < 0) {
    throw new Error(
      `VTODO UID "${uid}" not found; refusing unsafe CalDAV update`
    );
  }

  // Capture existing top-level properties and their parameters.
  const old = new Map<string, { rawKey: string; value: string }>();
  depth = 0;

  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const upper = line.toUpperCase();

    if (upper.startsWith("BEGIN:")) {
      depth++;
      continue;
    }
    if (upper.startsWith("END:")) {
      if (depth > 0) depth--;
      continue;
    }

    if (depth === 0) {
      const property = readProperty(line);
      if (property && !old.has(property.key)) {
        old.set(property.key, {
          rawKey: property.rawKey,
          value: property.value,
        });
      }
    }
  }

  const makeText = (key: string, value: string) => {
    const rawKey = old.get(key)?.rawKey ?? key;
    return `${rawKey}:${escapeIcs(value)}`;
  };

  const priorities: Record<string, number> = {
    P0: 1,
    P1: 3,
    P2: 5,
    P3: 9,
  };

  const completed = task.completedAt !== null;

  // Use whichever date property the existing VTODO uses. If both DUE
  // and DTSTART exist, update DUE and preserve DTSTART independently.
  const scheduleDateKey: "DUE" | "DTSTART" =
    old.has("DUE") ? "DUE" :
    old.has("DTSTART") ? "DTSTART" : "DUE";

  let scheduleDateLine: string | null = null;

  if (task.scheduledDate) {
    const dateValue = String(task.scheduledDate)
      .slice(0, 10)
      .replace(/-/g, "");

    if (!/^\d{8}$/.test(dateValue)) {
      throw new Error(
        `Invalid Sunsama scheduled date: ${task.scheduledDate}`
      );
    }

    const previous = old.get(scheduleDateKey);
    const params = previous?.rawKey.split(";").slice(1) ?? [];
    const keptParams = params.filter(
      (parameter) =>
        !/^VALUE=/i.test(parameter) &&
        !/^TZID=/i.test(parameter)
    );
    keptParams.push("VALUE=DATE");

    scheduleDateLine =
      `${scheduleDateKey};${keptParams.join(";")}:${dateValue}`;
  }

  const oldSequence = Number.parseInt(old.get("SEQUENCE")?.value ?? "0", 10);
  const nextSequence = Number.isFinite(oldSequence) ? oldSequence + 1 : 1;

  const replacements = new Map<string, string | null>([
    ["SUMMARY", makeText("SUMMARY", task.title)],
    ["DESCRIPTION", task.notes ? makeText("DESCRIPTION", task.notes) : null],
    ["PRIORITY", `PRIORITY:${priorities[task.priority] ?? 5}`],
    ["STATUS", `STATUS:${completed ? "COMPLETED" : "NEEDS-ACTION"}`],
    ["PERCENT-COMPLETE", `PERCENT-COMPLETE:${completed ? 100 : 0}`],
    [
      "COMPLETED",
      task.completedAt
        ? `COMPLETED:${formatIcsDateTime(task.completedAt)}`
        : null,
    ],
    ["DTSTAMP", `DTSTAMP:${formatIcsDateTime(new Date())}`],
    ["LAST-MODIFIED", `LAST-MODIFIED:${formatIcsDateTime(task.updatedAt)}`],
    ["SEQUENCE", `SEQUENCE:${nextSequence}`],
  ]);

  if (task.scheduledDate) {
    replacements.set(scheduleDateKey, scheduleDateLine);
  } else {
    replacements.set("DUE", null);
    replacements.set("DTSTART", null);
  }

  const written = new Set<string>();
  const body: string[] = [];
  depth = 0;

  for (const line of lines.slice(start + 1, end)) {
    const upper = line.toUpperCase();

    if (upper.startsWith("BEGIN:")) {
      depth++;
      body.push(line);
      continue;
    }

    if (upper.startsWith("END:")) {
      if (depth > 0) depth--;
      body.push(line);
      continue;
    }

    const property = depth === 0 ? readProperty(line) : null;

    if (property && replacements.has(property.key)) {
      if (!written.has(property.key)) {
        const replacement = replacements.get(property.key);
        if (replacement !== null && replacement !== undefined) {
          body.push(replacement);
        }
        written.add(property.key);
      }
      continue;
    }

    body.push(line);
  }

  // Add newly managed properties that weren't present in the original VTODO.
  for (const [key, value] of replacements) {
    if (!written.has(key) && value !== null) {
      body.push(value);
    }
  }

  const output = [
    ...lines.slice(0, start + 1),
    ...body,
    ...lines.slice(end),
  ];

  while (output.length && output[output.length - 1] === "") {
    output.pop();
  }

  return output.map(foldIcsLine).join("\r\n") + "\r\n";
}

async function deleteRemoteReminder(
  mapping: typeof taskReminderSync.$inferSelect,
  canonicalCollectionUrl: string,
  transportCollectionUrl: string,
  authorization: string
): Promise<void> {
  if (!mapping.resourceUrl) return;

  if (!mapping.etag) {
    throw new Error(
      "Cannot safely delete remote reminder: mapping has no saved ETag"
    );
  }

  const collection = new URL(canonicalCollectionUrl);
  const mappedCollection = new URL(mapping.collectionUrl);
  const resource = new URL(mapping.resourceUrl);

  if (
    mappedCollection.origin !== collection.origin ||
    mappedCollection.pathname !== collection.pathname ||
    resource.origin !== collection.origin ||
    !resource.pathname.startsWith(collection.pathname)
  ) {
    throw new Error(
      "Cannot safely delete remote reminder: mapping is outside the configured collection"
    );
  }

  const filenamePath = resource.pathname.slice(collection.pathname.length);

  let filename: string;
  try {
    filename = decodeURIComponent(filenamePath);
  } catch {
    throw new Error(
      "Cannot safely delete remote reminder: invalid resource URL"
    );
  }

  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\")
  ) {
    throw new Error(
      "Cannot safely delete remote reminder: invalid resource filename"
    );
  }

  const targetUrl = new URL(
    encodeURIComponent(filename),
    transportCollectionUrl
  ).toString();

  const response = await fetch(targetUrl, {
    method: "DELETE",
    headers: {
      Authorization: authorization,
      "If-Match": mapping.etag,
    },
  });

  if (
    response.ok ||
    response.status === 404 ||
    response.status === 410
  ) {
    return;
  }

  const detail = await response.text();
  throw new Error(
    `Radicale DELETE returned HTTP ${response.status}: ${detail.slice(0, 250)}`
  );
}

async function syncAccountTasks(
  account: typeof calendarAccounts.$inferSelect
): Promise<void> {
  if (!account.caldavUrl || !account.caldavPasswordEncrypted) {
    return;
  }

  const db = getDb();

  const canonicalCollectionUrl = collectionUrl(account.caldavUrl);

  // The override is used only by the one-time host-side test.
  // The permanent worker uses the Docker-internal URL from caldavUrl.
  const transportHome =
    process.env.REMINDERS_CALDAV_TRANSPORT_BASE_URL ||
    account.caldavUrl;

  const transportCollectionUrl = collectionUrl(transportHome);
  const password = decrypt(account.caldavPasswordEncrypted);

  const authorization = "Basic " +
    Buffer.from(`${account.email}:${password}`).toString("base64");

  const taskRows = await db
    .select()
    .from(tasks)
    .where(eq(tasks.userId, account.userId));

  const mappings = await db
    .select()
    .from(taskReminderSync)
    .where(eq(taskReminderSync.calendarAccountId, account.id));

  const mappingByTaskId = new Map(
    mappings.map((mapping) => [mapping.taskId, mapping])
  );

  const existingTaskIds = new Set(taskRows.map((task) => task.id));

  // Delete remote VTODOs for tasks removed from Sunsama. Keep the mapping
  // as a tombstone so a failed remote deletion can be retried safely.
  for (const mapping of mappings) {
    if (existingTaskIds.has(mapping.taskId)) continue;

    const deletedAt = mapping.localDeletedAt ?? new Date();

    if (
      mapping.syncStatus !== "local_deleted" ||
      !mapping.localDeletedAt
    ) {
      await db
        .update(taskReminderSync)
        .set({
          syncStatus: "local_deleted",
          localDeletedAt: deletedAt,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(taskReminderSync.id, mapping.id));
    }

    // Already deleted remotely; retain the tombstone without another request.
    if (!mapping.resourceUrl) continue;

    try {
      await deleteRemoteReminder(
        mapping,
        canonicalCollectionUrl,
        transportCollectionUrl,
        authorization
      );

      await db
        .update(taskReminderSync)
        .set({
          syncStatus: "local_deleted",
          localDeletedAt: deletedAt,
          resourceUrl: null,
          etag: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(taskReminderSync.id, mapping.id));

      console.log(
        `[Reminders Sync] Deleted remote reminder for Sunsama task ${mapping.taskId}`
      );
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : "Unknown remote deletion error";

      await db
        .update(taskReminderSync)
        .set({
          lastError: message,
          updatedAt: new Date(),
        })
        .where(eq(taskReminderSync.id, mapping.id));

      console.error(
        `[Reminders Sync] Could not delete remote reminder for task ${mapping.taskId}: ${message}`
      );
    }
  }

  for (const task of taskRows) {
    let mapping = mappingByTaskId.get(task.id);

    // Do not import old, already-completed tasks. A task completed after
    // it has been synced will still be updated to COMPLETED.
    if (!mapping && task.completedAt) {
      continue;
    }

    // Preserve the remote UID and filename for tasks imported from Apple.
    // New Sunsama-originated tasks receive our deterministic UID and filename.
    const fallbackUid = `open-sunsama-${task.id}@tasks.open-sunsama.local`;

    const mappedFilename = (() => {
      if (!mapping?.resourceUrl) return null;
      try {
        return new URL(mapping.resourceUrl).pathname
          .split("/")
          .filter(Boolean)
          .pop() ?? null;
      } catch {
        return null;
      }
    })();

    const uid = mapping?.caldavUid || fallbackUid;
    const filename = mappedFilename || `task-${task.id}.ics`;

    const canonicalResourceUrl = new URL(
      filename,
      canonicalCollectionUrl
    ).toString();

    const transportResourceUrl = new URL(
      filename,
      transportCollectionUrl
    ).toString();

    try {
      if (!mapping) {
        await db
          .insert(taskReminderSync)
          .values({
            userId: account.userId,
            taskId: task.id,
            calendarAccountId: account.id,
            collectionUrl: canonicalCollectionUrl,
            caldavUid: uid,
            resourceUrl: canonicalResourceUrl,
            syncStatus: "pending_create",
          })
          .onConflictDoNothing();

        const [created] = await db
          .select()
          .from(taskReminderSync)
          .where(
            and(
              eq(taskReminderSync.userId, account.userId),
              eq(taskReminderSync.taskId, task.id)
            )
          )
          .limit(1);

        if (!created) {
          throw new Error("Could not create or retrieve task mapping");
        }

        mapping = created;
        mappingByTaskId.set(task.id, mapping);
      }

      if (mapping.calendarAccountId !== account.id) {
        throw new Error("Task is mapped to a different CalDAV account");
      }

      // Capture the stable ID so it remains available in the error handler.
      const mappingId = mapping.id;

      const localStateUnchanged =
        mapping.syncStatus === "synced" &&
        mapping.lastLocalUpdatedAt?.getTime() === task.updatedAt.getTime();

      // Migrate any mapping created by the earlier HTTPS test to the
      // canonical Docker-internal URLs without changing its UID or ETag.
      if (
        mapping.collectionUrl !== canonicalCollectionUrl ||
        mapping.resourceUrl !== canonicalResourceUrl
      ) {
        await db
          .update(taskReminderSync)
          .set({
            collectionUrl: canonicalCollectionUrl,
            resourceUrl: canonicalResourceUrl,
            updatedAt: new Date(),
          })
          .where(eq(taskReminderSync.id, mapping.id));

        mapping = {
          ...mapping,
          collectionUrl: canonicalCollectionUrl,
          resourceUrl: canonicalResourceUrl,
        };
      }

      if (localStateUnchanged) {
        continue;
      }

      // Give Apple Reminders time to upload an edit before Sunsama writes
      // its own newer version to the same CalDAV resource.
      // New reminders and recreations have no ETag and are not delayed.
      if (mapping.etag && mapping.lastLocalUpdatedAt) {
        const localTaskChanged =
          task.updatedAt.getTime() >
          mapping.lastLocalUpdatedAt.getTime();

        const localEditAgeMs =
          Date.now() - task.updatedAt.getTime();

        if (localTaskChanged && localEditAgeMs < 120_000) {
          console.log(
            `[Reminders Sync] Deferring recent Sunsama edit for up to 120 seconds: ${task.title}`
          );
          continue;
        }
      }

      const writeResult = await putVTodoSafely({
        url: transportResourceUrl,
        authorization,
        expectedEtag: mapping.etag,
        createBody: buildVTodo(task, uid),
        patchExisting: (remoteIcs) =>
          patchExistingVTodo(remoteIcs, uid, task),
      });

      if (writeResult.kind === "conflict") {
        // Keep the old mapping baseline. The next inbound pass will
        // inspect and reconcile the current remote version.
        console.log(
          `[Reminders Sync] CalDAV version changed during update; deferring to inbound reconciliation: ${task.title}`
        );
        continue;
      }

      const syncedEtag = writeResult.etag;

      await db
        .update(taskReminderSync)
        .set({
          collectionUrl: canonicalCollectionUrl,
          resourceUrl: canonicalResourceUrl,
          etag: syncedEtag,
          syncStatus: "synced",
          lastSyncedAt: new Date(),
          lastLocalUpdatedAt: task.updatedAt,
          localDeletedAt: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(taskReminderSync.id, mapping.id));

      console.log(`[Reminders Sync] Synced: ${task.title}`);
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : "Unknown sync error";

      if (mapping) {
        await db
          .update(taskReminderSync)
          .set({
            syncStatus: "error",
            lastError: message,
            updatedAt: new Date(),
          })
          .where(eq(taskReminderSync.id, mapping.id));
      }

      console.error(
        `[Reminders Sync] Failed task ${task.id}: ${message}`
      );
    }
  }
}

export async function syncAllRadicaleTasks(): Promise<void> {
  const db = getDb();

  const accounts = await db
    .select()
    .from(calendarAccounts)
    .where(
      and(
        eq(calendarAccounts.provider, "icloud"),
        eq(calendarAccounts.isActive, true)
      )
    );

  let matchingAccounts = 0;

  for (const account of accounts) {
    if (
      !account.caldavUrl ||
      !account.caldavPasswordEncrypted
    ) {
      continue;
    }

    // Restrict this worker to the Radicale account, not other iCloud accounts.
    const hostname = new URL(account.caldavUrl).hostname;

    if (hostname !== "radicale") {
      continue;
    }

    matchingAccounts++;

    try {
      // Always read remote changes before pushing local changes.
      await syncInboundRadicaleReminders(account);
      await syncAccountTasks(account);
    } catch (error) {
      console.error(
        `[Reminders Sync] Account ${account.id} failed:`,
        error
      );
    }
  }

  if (matchingAccounts === 0) {
    console.log("[Reminders Sync] No active Radicale accounts found");
  }
}
