import {
  and,
  eq,
  getDb,
  isNull,
  sql,
} from "@open-sunsama/database";
import {
  calendarAccounts,
  taskReminderSync,
  tasks,
} from "@open-sunsama/database/schema";
import { decrypt } from "../encryption.js";
import { publishEvent } from "../../lib/websocket/index.js";
import { moveBlocksWithTasks } from "../task-blocks.js";

type Account = typeof calendarAccounts.$inferSelect;
type Priority = "P0" | "P1" | "P2" | "P3";

interface RemoteReminder {
  uid: string;
  title: string;
  notes: string | null;
  scheduledDate: string | null;
  priority: Priority | null;
  completedAt: Date | null;
  lastModifiedAt: Date | null;
  resourceUrl: string;
  etag: string | null;
}

function normalizeUrl(value: string): string {
  const url = new URL(value);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function xmlDecode(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) =>
      String.fromCodePoint(parseInt(n, 16))
    )
    .replace(/&amp;/g, "&");
}

function readXmlElement(xml: string, name: string): string | null {
  const tag = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = xml.match(
    new RegExp(
      `<(?:(?:[\\w.-]+):)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${tag}\\s*>`,
      "i"
    )
  );

  return match ? xmlDecode(match[1] ?? "").trim() : null;
}

function unfoldIcs(value: string): string[] {
  return value
    .replace(/\r\n[ \t]/g, "")
    .replace(/\n[ \t]/g, "")
    .split(/\r?\n/);
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\[nN]/g, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

function parseUtcDateTime(value: string | undefined): Date | null {
  if (!value) return null;

  const match = value.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:Z)?$/
  );

  if (!match) return null;

  return new Date(Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6])
  ));
}

function parseIcsDate(value: string | undefined): string | null {
  if (!value) return null;

  const match = value.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!match) return null;

  return `${match[1]}-${match[2]}-${match[3]}`;
}

function parseVTodo(ics: string): Omit<
  RemoteReminder,
  "resourceUrl" | "etag"
> {
  const properties = new Map<string, {
    rawName: string;
    value: string;
  }>();

  let inside = false;

  for (const line of unfoldIcs(ics)) {
    const upper = line.toUpperCase();

    if (upper === "BEGIN:VTODO") {
      inside = true;
      continue;
    }

    if (upper === "END:VTODO") break;
    if (!inside) continue;

    const colon = line.indexOf(":");
    if (colon < 0) continue;

    const rawName = line.slice(0, colon);
    const key = rawName
      .split(";")[0]
      ?.split(".")
      .pop()
      ?.toUpperCase();

    if (key) {
      properties.set(key, {
        rawName,
        value: line.slice(colon + 1),
      });
    }
  }

  const get = (key: string) => properties.get(key)?.value;

  const uid = get("UID");
  const rawTitle = get("SUMMARY");

  if (!uid || rawTitle === undefined) {
    throw new Error("VTODO missing UID or SUMMARY");
  }

  const rawStatus = (get("STATUS") ?? "").toUpperCase();
  if (rawStatus === "CANCELLED") {
    throw new Error("Cancelled VTODO");
  }

  const percent = Number(get("PERCENT-COMPLETE") ?? "0");
  const completed =
    rawStatus === "COMPLETED" || percent >= 100;

  const completedAt = completed
    ? parseUtcDateTime(get("COMPLETED")) ?? new Date()
    : null;

  const rawPriority = get("PRIORITY");
  const priorityNumber = rawPriority === undefined
    ? null
    : Number(rawPriority);

  let priority: Priority | null = null;

  if (priorityNumber !== null && Number.isFinite(priorityNumber)) {
    priority =
      priorityNumber <= 2 ? "P0" :
      priorityNumber <= 4 ? "P1" :
      priorityNumber <= 6 ? "P2" : "P3";
  }

  const dueValue = get("DUE") ?? get("DTSTART");

  return {
    uid,
    title: unescapeIcsText(rawTitle).trim(),
    notes: get("DESCRIPTION") === undefined
      ? null
      : unescapeIcsText(get("DESCRIPTION")!),
    scheduledDate: parseIcsDate(dueValue),
    priority,
    completedAt,
    lastModifiedAt:
      parseUtcDateTime(get("LAST-MODIFIED")) ??
      parseUtcDateTime(get("DTSTAMP")),
  };
}

async function fetchRemoteReminders(
  account: Account,
  transportCollectionUrl: string,
  canonicalCollectionUrl: string
): Promise<RemoteReminder[]> {
  if (!account.caldavPasswordEncrypted) {
    throw new Error("CalDAV password is missing");
  }

  const authorization = "Basic " + Buffer.from(
    `${account.email}:${decrypt(account.caldavPasswordEncrypted)}`
  ).toString("base64");

  const report = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:"
                  xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VTODO"/>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const response = await fetch(transportCollectionUrl, {
    method: "REPORT",
    headers: {
      Authorization: authorization,
      Depth: "1",
      "Content-Type": "application/xml; charset=utf-8",
    },
    body: report,
  });

  if (response.status !== 207) {
    throw new Error(`CalDAV REPORT returned HTTP ${response.status}`);
  }

  const body = await response.text();

  // Never infer deletions from a truncated or malformed REPORT response.
  if (
    !/<(?:[\w.-]+:)?multistatus\b[^>]*>/i.test(body) ||
    !/<\/(?:[\w.-]+:)?multistatus\s*>/i.test(body)
  ) {
    throw new Error(
      "CalDAV REPORT did not return a complete multistatus document"
    );
  }

  const responseBlocks = [
    ...body.matchAll(
      /<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response>/gi
    ),
  ];

  const responseTagCount = [
    ...body.matchAll(/<(?:[\w.-]+:)?response\b/gi),
  ].length;

  if (responseTagCount !== responseBlocks.length) {
    throw new Error(
      "CalDAV REPORT contained an incomplete response element"
    );
  }

  const reminders: RemoteReminder[] = [];

  for (const match of responseBlocks) {
    const block = match[1] ?? "";
    const calendarData = readXmlElement(block, "calendar-data");
    const href = readXmlElement(block, "href");
    const etag = readXmlElement(block, "getetag");

    const statuses = [
      ...block.matchAll(
        /<(?:[\w.-]+:)?status\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?status\s*>/gi
      ),
    ].map((statusMatch) => xmlDecode(statusMatch[1] ?? "").trim());

    if (
      !calendarData ||
      !href ||
      !etag ||
      statuses.length === 0 ||
      statuses.some((status) => !/\s2\d{2}\s/.test(status))
    ) {
      throw new Error(
        "CalDAV REPORT contained a resource without successful calendar data, href, or ETag"
      );
    }

    let parsed: ReturnType<typeof parseVTodo>;

    try {
      parsed = parseVTodo(calendarData);
    } catch (error) {
      throw new Error(
        `CalDAV REPORT contained an unreadable VTODO: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const remoteResource = new URL(href, transportCollectionUrl);
    const remoteCollection = new URL(transportCollectionUrl);

    if (
      remoteResource.origin !== remoteCollection.origin ||
      !remoteResource.pathname.startsWith(remoteCollection.pathname)
    ) {
      throw new Error(
        `CalDAV REPORT returned a resource outside the reminders collection: ${href}`
      );
    }

    const relativePath = remoteResource.pathname.slice(
      remoteCollection.pathname.length
    );

    let filename: string;
    try {
      filename = decodeURIComponent(relativePath);
    } catch {
      throw new Error(
        `CalDAV REPORT returned an invalid resource href: ${href}`
      );
    }

    if (
      !filename ||
      filename.includes("/") ||
      filename.includes("\\")
    ) {
      throw new Error(
        `CalDAV REPORT returned an invalid resource href: ${href}`
      );
    }

    reminders.push({
      ...parsed,
      resourceUrl: new URL(
        encodeURIComponent(filename),
        canonicalCollectionUrl
      ).toString(),
      etag,
    });
  }

  const seenUids = new Set<string>();

  for (const reminder of reminders) {
    if (seenUids.has(reminder.uid)) {
      throw new Error(
        `CalDAV REPORT contained duplicate VTODO UID ${reminder.uid}; deletion scan aborted`
      );
    }
    seenUids.add(reminder.uid);
  }

  return reminders;
}

async function importNewReminder(
  account: Account,
  collectionUrl: string,
  reminder: RemoteReminder
): Promise<void> {
  const db = getDb();

  // These UIDs belong to objects created by our outbound integration.
  // Do not import them as new tasks if a mapping is unexpectedly missing.
  if (reminder.uid.startsWith("open-sunsama-")) return;

  const existing = await db
    .select()
    .from(taskReminderSync)
    .where(
      and(
        eq(taskReminderSync.calendarAccountId, account.id),
        eq(taskReminderSync.caldavUid, reminder.uid)
      )
    )
    .limit(1);

  if (existing.length > 0) return;

  const imported = await db.transaction(async (tx) => {
    // Recheck inside the transaction to avoid duplicate imports.
    const duplicate = await tx
      .select()
      .from(taskReminderSync)
      .where(
        and(
          eq(taskReminderSync.calendarAccountId, account.id),
          eq(taskReminderSync.caldavUid, reminder.uid)
        )
      )
      .limit(1);

    if (duplicate.length > 0) return null;

    const dateCondition = reminder.scheduledDate
      ? eq(tasks.scheduledDate, reminder.scheduledDate)
      : isNull(tasks.scheduledDate);

    const [positionRow] = await tx
      .select({
        max: sql<number>`COALESCE(MAX(${tasks.position}), -1)`,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, account.userId),
          dateCondition
        )
      );

    const [task] = await tx
      .insert(tasks)
      .values({
        userId: account.userId,
        title: reminder.title,
        notes: reminder.notes,
        scheduledDate: reminder.scheduledDate,
        priority: reminder.priority ?? "P2",
        completedAt: reminder.completedAt,
        position: (positionRow?.max ?? -1) + 1,
      })
      .returning();

    if (!task) throw new Error("Could not create imported task");

    await tx.insert(taskReminderSync).values({
      userId: account.userId,
      taskId: task.id,
      calendarAccountId: account.id,
      collectionUrl,
      caldavUid: reminder.uid,
      resourceUrl: reminder.resourceUrl,
      etag: reminder.etag,
      syncStatus: "synced",
      lastSyncedAt: new Date(),
      lastLocalUpdatedAt: task.updatedAt,
    });

    return task;
  });

  if (imported) {
    publishEvent(account.userId, "task:created", {
      taskId: imported.id,
      scheduledDate: imported.scheduledDate,
    });

    console.log(
      `[Reminders Inbound] Imported iPhone reminder: ${reminder.title}`
    );
  }
}

async function updateExistingReminder(
  account: Account,
  collectionUrl: string,
  reminder: RemoteReminder,
  mapping: typeof taskReminderSync.$inferSelect
): Promise<void> {
  const db = getDb();

  if (mapping.localDeletedAt || mapping.syncStatus === "local_deleted") {
    return;
  }

  const [task] = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, mapping.taskId),
        eq(tasks.userId, account.userId)
      )
    )
    .limit(1);

  if (!task) {
    await db
      .update(taskReminderSync)
      .set({
        syncStatus: "local_deleted",
        localDeletedAt: new Date(),
        lastError: "Local task no longer exists; remote deletion is disabled",
        updatedAt: new Date(),
      })
      .where(eq(taskReminderSync.id, mapping.id));

    return;
  }

  const remoteChanged = mapping.etag !== reminder.etag;
  const resourceMoved = mapping.resourceUrl !== reminder.resourceUrl;

  if (!remoteChanged && !resourceMoved) return;

  // If Sunsama also changed since the last successful sync, use the
  // remote LAST-MODIFIED timestamp to resolve the conflict.
  const localChanged =
    mapping.lastLocalUpdatedAt !== null &&
    task.updatedAt.getTime() > mapping.lastLocalUpdatedAt.getTime();

  const remoteWins =
    localChanged &&
    reminder.lastModifiedAt !== null &&
    reminder.lastModifiedAt.getTime() > task.updatedAt.getTime();

  if (localChanged && !remoteWins) {
    // Keep Sunsama's version. Save the current remote ETag first so the
    // outbound pass can safely PUT the local version with If-Match.
    await db
      .update(taskReminderSync)
      .set({
        collectionUrl,
        resourceUrl: reminder.resourceUrl,
        etag: reminder.etag,
        lastSyncedAt: new Date(),
        syncStatus: "synced",
        lastError: "Concurrent edit: Sunsama version retained",
        updatedAt: new Date(),
      })
      .where(eq(taskReminderSync.id, mapping.id));

    console.log(
      `[Reminders Inbound] Concurrent edit; retained Sunsama version: ${task.title}`
    );
    return;
  }

  if (!remoteChanged) {
    await db
      .update(taskReminderSync)
      .set({
        collectionUrl,
        resourceUrl: reminder.resourceUrl,
        updatedAt: new Date(),
      })
      .where(eq(taskReminderSync.id, mapping.id));

    return;
  }

  const previousDate = task.scheduledDate;

  const [updatedTask] = await db
    .update(tasks)
    .set({
      title: reminder.title,
      notes: reminder.notes,
      scheduledDate: reminder.scheduledDate,
      priority: reminder.priority ?? task.priority,
      completedAt: reminder.completedAt,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.userId, account.userId)
      )
    )
    .returning();

  if (!updatedTask) {
    throw new Error(`Could not update imported task ${task.id}`);
  }

  if (updatedTask.scheduledDate !== previousDate) {
    await moveBlocksWithTasks(
      account.userId,
      [{ taskId: task.id, from: previousDate }],
      updatedTask.scheduledDate,
      db
    );
  }

  const eventType =
    updatedTask.completedAt && !task.completedAt
      ? "task:completed"
      : "task:updated";

  publishEvent(account.userId, eventType, {
    taskId: updatedTask.id,
    scheduledDate: updatedTask.scheduledDate,
  });

  await db
    .update(taskReminderSync)
    .set({
      collectionUrl,
      resourceUrl: reminder.resourceUrl,
      etag: reminder.etag,
      syncStatus: "synced",
      lastSyncedAt: new Date(),
      lastLocalUpdatedAt: updatedTask.updatedAt,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(eq(taskReminderSync.id, mapping.id));

  console.log(
    `[Reminders Inbound] Updated Sunsama task from iPhone: ${updatedTask.title}`
  );
}

export async function syncInboundRadicaleReminders(
  account: Account
): Promise<void> {
  if (!account.caldavUrl || !account.caldavPasswordEncrypted) {
    return;
  }

  const canonicalHome = normalizeUrl(account.caldavUrl);
  const canonicalCollectionUrl = new URL(
    "open-sunsama-reminders/",
    canonicalHome
  ).toString();

  const transportHome =
    process.env.REMINDERS_CALDAV_TRANSPORT_BASE_URL ||
    account.caldavUrl;

  const transportCollectionUrl = new URL(
    "open-sunsama-reminders/",
    normalizeUrl(transportHome)
  ).toString();

  const reminders = await fetchRemoteReminders(
    account,
    transportCollectionUrl,
    canonicalCollectionUrl
  );

  const db = getDb();

  const mappings = await db
    .select()
    .from(taskReminderSync)
    .where(
      and(
        eq(taskReminderSync.calendarAccountId, account.id),
        eq(taskReminderSync.collectionUrl, canonicalCollectionUrl)
      )
    );

  const mappingsByUid = new Map(
    mappings.map((mapping) => [mapping.caldavUid, mapping])
  );

  console.log(
    `[Reminders Inbound] Read ${reminders.length} VTODO items`
  );

  for (const reminder of reminders) {
    const mapping = mappingsByUid.get(reminder.uid);

    try {
      if (mapping) {
        await updateExistingReminder(
          account,
          canonicalCollectionUrl,
          reminder,
          mapping
        );
      } else {
        await importNewReminder(
          account,
          canonicalCollectionUrl,
          reminder
        );
      }
    } catch (error) {
      console.error(
        `[Reminders Inbound] Failed UID ${reminder.uid}:`,
        error instanceof Error ? error.message : error
      );
    }
  }

  // The REPORT has now completed and every returned VTODO has been validated.
  // Only previously synced mappings absent from this snapshot can be considered
  // deleted on the iPhone.
  const remoteUids = new Set(reminders.map((reminder) => reminder.uid));

  for (const mapping of mappings) {
    if (remoteUids.has(mapping.caldavUid)) continue;
    if (mapping.localDeletedAt || mapping.syncStatus === "local_deleted") {
      continue;
    }

    // Unfinished or unsynced mappings are not evidence of remote deletion.
    if (!mapping.etag || !mapping.lastSyncedAt || !mapping.resourceUrl) {
      continue;
    }

    // Without a baseline local timestamp, we cannot safely resolve a deletion.
    if (!mapping.lastLocalUpdatedAt) {
      console.warn(
        `[Reminders Inbound] Skipping deletion for ${mapping.taskId}: no local sync baseline`
      );
      continue;
    }

    // Lock the task row while deciding whether its remote deletion should
    // also delete the Sunsama task. This avoids comparing a JS millisecond
    // timestamp back to PostgreSQL's more precise timestamp value.
    const deletionOutcome = await db.transaction(async (tx) => {
      const [lockedTask] = await tx
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.id, mapping.taskId),
            eq(tasks.userId, account.userId)
          )
        )
        .limit(1)
        .for("update");

      if (!lockedTask) {
        await tx
          .update(taskReminderSync)
          .set({
            syncStatus: "local_deleted",
            localDeletedAt: new Date(),
            resourceUrl: null,
            etag: null,
            lastError: null,
            updatedAt: new Date(),
          })
          .where(eq(taskReminderSync.id, mapping.id));

        return { status: "already_missing" as const };
      }

      const localChanged =
        lockedTask.updatedAt.getTime() >
        mapping.lastLocalUpdatedAt!.getTime();

      if (localChanged) {
        await tx
          .update(taskReminderSync)
          .set({
            syncStatus: "pending_create",
            localDeletedAt: null,
            etag: null,
            lastError:
              "iPhone reminder was deleted after the Sunsama task changed; preserving Sunsama task and recreating reminder",
            updatedAt: new Date(),
          })
          .where(eq(taskReminderSync.id, mapping.id));

        return {
          status: "preserved" as const,
          title: lockedTask.title,
        };
      }

      const [deletedTask] = await tx
        .delete(tasks)
        .where(
          and(
            eq(tasks.id, lockedTask.id),
            eq(tasks.userId, account.userId)
          )
        )
        .returning({
          id: tasks.id,
          scheduledDate: tasks.scheduledDate,
        });

      if (!deletedTask) {
        return { status: "not_deleted" as const };
      }

      await tx
        .update(taskReminderSync)
        .set({
          syncStatus: "local_deleted",
          localDeletedAt: new Date(),
          resourceUrl: null,
          etag: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(taskReminderSync.id, mapping.id));

      return {
        status: "deleted" as const,
        deletedTask,
        title: lockedTask.title,
      };
    });

    if (deletionOutcome.status === "already_missing") {
      continue;
    }

    if (deletionOutcome.status === "preserved") {
      console.log(
        `[Reminders Inbound] Preserving newer Sunsama task after remote deletion: ${deletionOutcome.title}`
      );
      continue;
    }

    if (deletionOutcome.status === "not_deleted") {
      console.log(
        `[Reminders Inbound] Task was not deleted during remote deletion handling: ${mapping.taskId}`
      );
      continue;
    }

    publishEvent(account.userId, "task:deleted", {
      taskId: deletionOutcome.deletedTask.id,
      scheduledDate: deletionOutcome.deletedTask.scheduledDate,
    });

    console.log(
      `[Reminders Inbound] Deleted Sunsama task after iPhone reminder deletion: ${deletionOutcome.title}`
    );
  }
}
