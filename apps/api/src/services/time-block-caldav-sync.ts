/**
 * Export Open Sunsama time blocks to the user's writable CalDAV calendar.
 */
import {
  getDb,
  eq,
  and,
  asc,
  desc,
  or,
  isNull,
  isNotNull,
  gt,
  gte,
  inArray,
  timeBlocks,
  calendarAccounts,
  calendars,
  users,
  type TimeBlock,
} from '@open-sunsama/database';
import { fromZonedTime } from 'date-fns-tz';
import {
  getProvider,
  getAccessTokenForProvider,
} from './calendar-sync.js';
import {
  ProviderEventNotFoundError,
  type EventPatch,
} from './calendar-providers/index.js';
import { publishEvent } from '../lib/websocket/index.js';

/**
 * Find eligible Radicale/iCloud calendars. Prefer the block's existing
 * destination, otherwise prefer the calendar marked as default for events.
 */
async function findWritableCalDavCalendar(userId: string, preferredId?: string | null) {
  const db = getDb();

  const candidates = await db
    .select({
      calendarId: calendars.id,
      calendarExternalId: calendars.externalId,
      account: calendarAccounts,
      timezone: users.timezone,
      isDefault: calendars.isDefaultForEvents,
    })
    .from(calendars)
    .innerJoin(calendarAccounts, eq(calendars.accountId, calendarAccounts.id))
    .innerJoin(users, eq(users.id, calendarAccounts.userId))
    .where(
      and(
        eq(calendars.userId, userId),
        eq(calendarAccounts.userId, userId),
        eq(calendarAccounts.provider, 'icloud'),
        eq(calendarAccounts.isActive, true),
        eq(calendars.isEnabled, true),
        eq(calendars.isReadOnly, false)
      )
    )
    .orderBy(desc(calendars.isDefaultForEvents), asc(calendars.createdAt));

  if (preferredId) {
    const preferred = candidates.find((candidate) => candidate.calendarId === preferredId);
    if (preferred) return preferred;
  }

  return candidates[0] ?? null;
}

/**
 * Convert the stored wall-clock date and time using the user's IANA timezone.
 */
function blockDateTime(date: string, time: string, timezone: string): Date {
  return fromZonedTime(`${date}T${time}:00`, timezone);
}

/**
 * Export/update one time block. A stable UID means retries recover the same
 * remote object rather than creating duplicate events.
 */
export async function syncTimeBlockToCalDav(
  userId: string,
  blockId: string
): Promise<boolean> {
  const db = getDb();

  const [block] = await db
    .select()
    .from(timeBlocks)
    .where(and(eq(timeBlocks.id, blockId), eq(timeBlocks.userId, userId)))
    .limit(1);

  if (!block) return false;

  const target = await findWritableCalDavCalendar(userId, block.caldavCalendarId);
  // No CalDAV calendar connected: local-only blocks remain valid.
  if (!target) return false;

  try {
    const provider = getProvider(target.account.provider);
    if (!provider?.createEvent || !provider.updateEvent) {
      throw new Error('The connected CalDAV provider does not support event writes.');
    }

    const accessToken = await getAccessTokenForProvider(target.account, provider);
    const timezone = target.timezone || 'UTC';
    const uid = block.caldavEventUid ?? `time-block-${block.id}@open-sunsama`;

    const payload: EventPatch = {
      title: block.title,
      description: block.description,
      startTime: blockDateTime(block.date, block.startTime, timezone),
      endTime: blockDateTime(block.date, block.endTime, timezone),
      isAllDay: false,
      timezone,
      externalUid: uid,
    };

    let externalEvent;

    if (block.caldavEventUrl) {
      try {
        externalEvent = await provider.updateEvent(
          accessToken,
          target.calendarExternalId,
          uid,
          { ...payload, eventUrl: block.caldavEventUrl }
        );
      } catch (error) {
        // If the remote object was removed independently, recreate it
        // with the same UID. The provider checks for an existing UID first.
        if (!(error instanceof ProviderEventNotFoundError)) throw error;

        externalEvent = await provider.createEvent(
          accessToken,
          target.calendarExternalId,
          payload
        );
      }
    } else {
      externalEvent = await provider.createEvent(
        accessToken,
        target.calendarExternalId,
        payload
      );
    }

    await db
      .update(timeBlocks)
      .set({
        caldavCalendarId: target.calendarId,
        caldavEventUid: externalEvent.externalId,
        caldavEventUrl: externalEvent.htmlLink,
        caldavEventEtag: externalEvent.etag,
        caldavSyncedAt: new Date(),
        caldavSyncError: null,
        caldavDeletePending: false,
      })
      .where(and(eq(timeBlocks.id, block.id), eq(timeBlocks.userId, userId)));

    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown CalDAV export error';

    await db
      .update(timeBlocks)
      .set({ caldavSyncError: message })
      .where(and(eq(timeBlocks.id, block.id), eq(timeBlocks.userId, userId)));

    throw error;
  }
}

/**
 * Immediate, best-effort export used by the HTTP mutation routes.
 * The local block remains saved if CalDAV is temporarily unavailable;
 * the one-minute retry will attempt it again.
 */
export async function exportTimeBlockToCalDavBestEffort(
  userId: string,
  blockId: string
): Promise<void> {
  try {
    await syncTimeBlockToCalDav(userId, blockId);
  } catch (error) {
    console.error(
      `[Time Block CalDAV] Export failed for block ${blockId}:`,
      error
    );
  }
}

/**
 * Delete the linked remote event before the local time block is removed.
 * If CalDAV deletion fails, the caller keeps the local block so the user
 * can retry instead of leaving an untracked remote event.
 */
export async function deleteTimeBlockFromCalDav(
  userId: string,
  block: TimeBlock
): Promise<void> {
  if (!block.caldavEventUid || !block.caldavCalendarId) return;

  const db = getDb();

  // Persist intent so the heartbeat can recover a deletion after a crash.
  await db
    .update(timeBlocks)
    .set({
      caldavDeletePending: true,
      caldavSyncError: null,
    })
    .where(and(eq(timeBlocks.id, block.id), eq(timeBlocks.userId, userId)));

  try {
    const [target] = await db
      .select({
        calendarExternalId: calendars.externalId,
        account: calendarAccounts,
      })
      .from(calendars)
      .innerJoin(calendarAccounts, eq(calendars.accountId, calendarAccounts.id))
      .where(
        and(
          eq(calendars.id, block.caldavCalendarId),
          eq(calendars.userId, userId),
          eq(calendarAccounts.userId, userId),
          eq(calendarAccounts.provider, 'icloud'),
          eq(calendarAccounts.isActive, true)
        )
      )
      .limit(1);

    // The linked account/calendar may already have been disconnected.
    // In that case there is no usable remote destination to contact.
    if (!target) {
      throw new Error('Linked CalDAV calendar unavailable; deletion will be retried.');
    }

    const provider = getProvider(target.account.provider);
    if (!provider?.deleteEvent) {
      throw new Error('The connected CalDAV provider does not support event deletion.');
    }

    const accessToken = await getAccessTokenForProvider(target.account, provider);

    await provider.deleteEvent(
      accessToken,
      target.calendarExternalId,
      block.caldavEventUid,
      {
        eventUrl: block.caldavEventUrl,
        etag: block.caldavEventEtag,
      }
    );
  } catch (error) {
    // Treat an event already removed in Apple Calendar/Radicale as success.
    if (error instanceof ProviderEventNotFoundError) return;

    const message = error instanceof Error ? error.message : 'Unknown CalDAV deletion error';

    await db
      .update(timeBlocks)
      .set({
        caldavSyncError: message,
        caldavDeletePending: true,
      })
      .where(and(eq(timeBlocks.id, block.id), eq(timeBlocks.userId, userId)));

    throw error;
  }
}

/**
 * Retry up to 50 pending/changed future blocks on every calendar-sync check.
 * Historical blocks are deliberately excluded from the initial export.
 */
export async function retryPendingTimeBlockExports(): Promise<void> {
  const db = getDb();

  try {
    const pendingDeletes = await db
      .select()
      .from(timeBlocks)
      .where(eq(timeBlocks.caldavDeletePending, true))
      .orderBy(asc(timeBlocks.date), asc(timeBlocks.startTime))
      .limit(50);

    for (const block of pendingDeletes) {
      try {
        await deleteTimeBlockFromCalDav(block.userId, block);

        await db
          .delete(timeBlocks)
          .where(and(
            eq(timeBlocks.id, block.id),
            eq(timeBlocks.userId, block.userId)
          ));

        publishEvent(block.userId, 'timeblock:deleted', {
          timeBlockId: block.id,
          date: block.date,
        });
      } catch (error) {
        console.error(
          `[Time Block CalDAV] Pending deletion failed for ${block.id}:`,
          error
        );
      }
    }

    const connectedRows = await db
      .select({ userId: calendarAccounts.userId })
      .from(calendarAccounts)
      .innerJoin(calendars, eq(calendars.accountId, calendarAccounts.id))
      .where(and(
        eq(calendarAccounts.provider, 'icloud'),
        eq(calendarAccounts.isActive, true),
        eq(calendars.isEnabled, true),
        eq(calendars.isReadOnly, false)
      ));

    const userIds = [...new Set(connectedRows.map((row) => row.userId))];
    if (userIds.length === 0) return;

    const cutoffDate = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const pending = await db
      .select({ id: timeBlocks.id, userId: timeBlocks.userId })
      .from(timeBlocks)
      .where(and(
        inArray(timeBlocks.userId, userIds),
        eq(timeBlocks.caldavDeletePending, false),
        gte(timeBlocks.date, cutoffDate),
        or(
          isNull(timeBlocks.caldavSyncedAt),
          gt(timeBlocks.updatedAt, timeBlocks.caldavSyncedAt),
          isNotNull(timeBlocks.caldavSyncError)
        )
      ))
      .orderBy(asc(timeBlocks.date), asc(timeBlocks.startTime))
      .limit(50);

    for (const block of pending) {
      await exportTimeBlockToCalDavBestEffort(block.userId, block.id);
    }

    if (pending.length > 0) {
      console.log(`[Time Block CalDAV] Checked ${pending.length} pending block exports`);
    }
  } catch (error) {
    console.error('[Time Block CalDAV] Pending export retry failed:', error);
  }
}
