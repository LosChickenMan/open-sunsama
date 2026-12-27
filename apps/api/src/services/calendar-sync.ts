import { formatInTimeZone } from 'date-fns-tz';
/**
 * Calendar sync service for Open Sunsama API
 * Handles token refresh, calling provider APIs, and upserting events
 */
import {
  getDb,
  eq,
  and,
  inArray,
  notInArray,
  lt,
  gt,
  calendarAccounts,
  calendars,
  calendarEvents,
  timeBlocks,
  users,
} from '@open-sunsama/database';
import { decrypt, encrypt } from './encryption.js';
import {
  GoogleCalendarProvider,
  OutlookCalendarProvider,
  ProviderAuthError,
  type CalendarProvider,
  type SyncOptions,
  type ExternalEvent,
} from './calendar-providers/index.js';
import {
  ICloudCalendarProvider,
  listCalDavEvents,
  listCalDavEventIds,
} from './calendar-providers/icloud.js';
import { publishEvent } from '../lib/websocket/index.js';

export function getProvider(providerName: string): CalendarProvider | null {
  switch (providerName) {
    case 'google':
      return new GoogleCalendarProvider();
    case 'outlook':
      return new OutlookCalendarProvider();
    case 'icloud':
      // iCloud's provider class accepts CalDAV credentials via the
      // `accessToken` parameter as a JSON string (its constructor's
      // optional credentials field is unused on this code path).
      // The route's `getAccessTokenForProvider` builds the JSON
      // payload from the account's caldav* columns.
      return new ICloudCalendarProvider();
    default:
      return null;
  }
}

/**
 * Resolve the per-provider auth payload for the upstream call.
 *
 * - OAuth providers (Google, Outlook): returns the live access token
 *   string after refreshing if expired.
 * - iCloud: returns a JSON-encoded `CalDavCredentials` object so the
 *   provider class can decode it inside `listEvents` etc.
 *
 * Throws `ProviderAuthError` when credentials are missing — the
 * route layer maps this to a clean 401 with a "Reconnect your
 * calendar" toast.
 */
export async function getAccessTokenForProvider(
  account: {
    id: string;
    provider: string;
    accessTokenEncrypted: string | null;
    refreshTokenEncrypted: string | null;
    tokenExpiresAt: Date | null;
    email: string;
    caldavPasswordEncrypted: string | null;
    caldavUrl: string | null;
  },
  provider: CalendarProvider
): Promise<string> {
  if (account.provider === 'icloud') {
    if (!account.caldavPasswordEncrypted) {
      throw new ProviderAuthError('icloud');
    }
    const password = decrypt(account.caldavPasswordEncrypted);
    return JSON.stringify({
      username: account.email,
      password,
      serverUrl: account.caldavUrl ?? undefined,
    });
  }
  return refreshTokensIfNeeded(account, provider);
}

/**
 * Refresh OAuth tokens if expired
 */
export async function refreshTokensIfNeeded(
  account: { 
    id: string;
    provider: string;
    accessTokenEncrypted: string | null;
    refreshTokenEncrypted: string | null;
    tokenExpiresAt: Date | null;
  },
  provider: CalendarProvider
): Promise<string> {
  const db = getDb();
  // Throw a typed auth error instead of crashing the decrypt path
  // with an unhelpful crypto stack trace. The route layer maps this
  // to a clean 401 with a "Reconnect your calendar" toast. The most
  // common cause is a partially-disconnected account whose token
  // column was nulled out without flipping isActive.
  if (!account.accessTokenEncrypted) {
    throw new ProviderAuthError(account.provider);
  }
  let accessToken = decrypt(account.accessTokenEncrypted);

  if (account.tokenExpiresAt && new Date(account.tokenExpiresAt) < new Date()) {
    if (!account.refreshTokenEncrypted) {
      throw new ProviderAuthError(account.provider);
    }

    const refreshToken = decrypt(account.refreshTokenEncrypted);
    const newTokens = await provider.refreshTokens(refreshToken);

    await db
      .update(calendarAccounts)
      .set({
        accessTokenEncrypted: encrypt(newTokens.accessToken),
        refreshTokenEncrypted: encrypt(newTokens.refreshToken),
        tokenExpiresAt: newTokens.expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(calendarAccounts.id, account.id));

    accessToken = newTokens.accessToken;
  }

  return accessToken;
}

/**
 * One calendar's slice of a sync result. We keep events grouped by the
 * Open-Sunsama calendar id so `upsertEvents` can attribute each event to
 * the calendar that actually owns it. Concatenating into a flat array (the
 * old behaviour) loses calendar identity and leads to every event being
 * misattributed to whichever calendar happens to be first in the list.
 */
export interface PerCalendarSyncResult {
  /** Open-Sunsama calendar id this slice belongs to */
  calendarId: string;
  events: ExternalEvent[];
  /** Provider-side external ids of events that were removed */
  deleted: string[];
  /** True when `events` is a full snapshot for the requested sync window */
  isFullSync?: boolean;
}

export interface AccountSyncResult {
  perCalendar: PerCalendarSyncResult[];
  /**
   * The sync token from the most recent calendar sync, surfaced so the
   * account-level status update can record it. Per-calendar sync tokens
   * are also written inside `syncOAuthAccount` directly.
   */
  nextSyncToken: string | null;
  /** Total event count across all calendars (for logging / WS payloads) */
  totalEvents: number;
  /** Total deleted count across all calendars */
  totalDeleted: number;
}

/**
 * Sync events for iCloud (CalDAV) account.
 * Keeps events grouped by calendarId so the upsert can attribute correctly.
 */
export async function syncICloudAccount(
  account: {
    email: string;
    caldavPasswordEncrypted: string | null;
    caldavUrl: string | null;
  },
  accountCalendars: Array<{ id: string; externalId: string }>,
  syncOptions: SyncOptions
): Promise<AccountSyncResult> {
  if (!account.caldavPasswordEncrypted) {
    throw new Error('CalDAV credentials missing');
  }

  const password = decrypt(account.caldavPasswordEncrypted);
  const credentials = {
    username: account.email,
    password,
    serverUrl: account.caldavUrl || undefined,
  };

  const db = getDb();
  const perCalendar: PerCalendarSyncResult[] = [];
  let totalEvents = 0;
  let totalDeleted = 0;

  for (const calendar of accountCalendars) {
    const result = await listCalDavEvents(
      credentials,
      calendar.externalId,
      syncOptions
    );

    // Compare known local IDs with a complete remote snapshot. This detects
    // deletions regardless of the rolling event time window, while avoiding
    // destructive inference if even one remote resource cannot be inspected.
    const localRows = await db
      .select({ externalId: calendarEvents.externalId })
      .from(calendarEvents)
      .where(eq(calendarEvents.calendarId, calendar.id));

    // Include exported local time blocks in the full-UID snapshot too. Without
    // this, Apple Calendar deletions are detected for calendar_events only.
    const localTimeBlockRows = await db
      .select({ externalId: timeBlocks.caldavEventUid })
      .from(timeBlocks)
      .where(eq(timeBlocks.caldavCalendarId, calendar.id));

    let deleted = result.deleted;
    if (localRows.length > 0 || localTimeBlockRows.length > 0) {
      const snapshot = await listCalDavEventIds(credentials, calendar.externalId);
      if (snapshot.complete) {
        const remoteIds = new Set(snapshot.ids);
        const inferredCalendarEvents = localRows
          .map((row) => row.externalId)
          .filter((externalId) => !remoteIds.has(externalId));
        const inferredTimeBlocks = localTimeBlockRows
          .map((row) => row.externalId)
          .filter((externalId): externalId is string =>
            !!externalId && !remoteIds.has(externalId)
          );
        deleted = [...new Set([
          ...deleted,
          ...inferredCalendarEvents,
          ...inferredTimeBlocks,
        ])];
      } else {
        console.warn(
          `[Calendar Sync] Skipping deletion reconciliation for calendar ${calendar.id}: CalDAV snapshot was incomplete`
        );
      }
    }

    perCalendar.push({
      calendarId: calendar.id,
      events: result.events,
      deleted,
    });
    totalEvents += result.events.length;
    totalDeleted += deleted.length;
  }

  return { perCalendar, nextSyncToken: null, totalEvents, totalDeleted };
}

/**
 * Sync events for an OAuth provider (Google/Outlook).
 * Returns one slice per calendar so the upsert can attribute events to
 * the calendar that actually owns them.
 */
export async function syncOAuthAccount(
  accessToken: string,
  provider: CalendarProvider,
  accountCalendars: Array<{ id: string; externalId: string; syncToken: string | null }>,
  syncOptions: SyncOptions
): Promise<AccountSyncResult> {
  const db = getDb();
  const perCalendar: PerCalendarSyncResult[] = [];
  let nextSyncToken: string | null = null;
  let totalEvents = 0;
  let totalDeleted = 0;

  for (const calendar of accountCalendars) {
    let result;
    let recoveredFromInvalidToken = false;
    try {
      const options: SyncOptions = {
        ...syncOptions,
        syncToken: calendar.syncToken || undefined,
      };

      result = await provider.listEvents(
        accessToken,
        calendar.externalId,
        options
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      if (message !== 'SYNC_TOKEN_INVALID') {
        throw err;
      }
      // Sync token expired — clear it and re-sync from scratch within
      // the time window.
      recoveredFromInvalidToken = true;
      await db
        .update(calendars)
        .set({ syncToken: null, updatedAt: new Date() })
        .where(eq(calendars.id, calendar.id));

      result = await provider.listEvents(
        accessToken,
        calendar.externalId,
        { timeMin: syncOptions.timeMin, timeMax: syncOptions.timeMax }
      );
    }

    const isFullSync = Boolean(result.isFullSync || recoveredFromInvalidToken);
    perCalendar.push({
      calendarId: calendar.id,
      events: result.events,
      deleted: result.deleted,
      isFullSync,
    });
    totalEvents += result.events.length;
    totalDeleted += result.deleted.length;

    if (result.nextSyncToken) {
      await db
        .update(calendars)
        .set({ syncToken: result.nextSyncToken, updatedAt: new Date() })
        .where(eq(calendars.id, calendar.id));
      nextSyncToken = result.nextSyncToken;
    } else if (isFullSync && calendar.syncToken) {
      // Drop any stale token when a full sync did not produce a replacement.
      await db
        .update(calendars)
        .set({ syncToken: null, updatedAt: new Date() })
        .where(eq(calendars.id, calendar.id));
    }
  }

  return { perCalendar, nextSyncToken, totalEvents, totalDeleted };
}

/**
 * Delete events that were removed from the calendar, and reconcile full-window
 * snapshots by pruning stored events in `[timeMin, timeMax]` that no longer
 * exist upstream.
 */
export async function deleteRemovedEvents(
  userId: string,
  perCalendar: PerCalendarSyncResult[],
  syncOptions?: Pick<SyncOptions, 'timeMin' | 'timeMax'>
): Promise<void> {
  const db = getDb();

  for (const slice of perCalendar) {
    if (slice.deleted.length > 0) {
      // Scope deletes to the calendar the deletion came from, so an event
      // sharing an externalId across calendars (rare with most providers
      // but legal with CalDAV) can't be wiped from a sibling calendar.
      await db
        .delete(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, userId),
            eq(calendarEvents.calendarId, slice.calendarId),
            inArray(calendarEvents.externalId, slice.deleted)
          )
        );

      // A removed CalDAV UID mapped to a local time block means it was
      // deleted remotely. Remove the local block without queuing another
      // remote deletion.
      const removedTimeBlocks = await db
        .select({ id: timeBlocks.id, date: timeBlocks.date })
        .from(timeBlocks)
        .where(and(
          eq(timeBlocks.userId, userId),
          eq(timeBlocks.caldavCalendarId, slice.calendarId),
          inArray(timeBlocks.caldavEventUid, slice.deleted)
        ));

      for (const block of removedTimeBlocks) {
        await db
          .delete(timeBlocks)
          .where(and(
            eq(timeBlocks.id, block.id),
            eq(timeBlocks.userId, userId)
          ));

        publishEvent(userId, 'timeblock:deleted', {
          timeBlockId: block.id,
          date: block.date,
        });
        console.log(
          `[Calendar Sync] Removed local time block ${block.id}: CalDAV event was deleted`
        );
      }
    }

    // When a full windowed sync ran (e.g. Outlook sliding window rolled
    // forward or an expired sync token forced a full resync), the provider
    // returns current events without deletion markers. Prune stored events
    // overlapping the synced window that are absent from the fresh snapshot.
    if (slice.isFullSync && syncOptions?.timeMin && syncOptions?.timeMax) {
      const presentExternalIds = slice.events.map((event) => event.externalId);
      const conditions = [
        eq(calendarEvents.userId, userId),
        eq(calendarEvents.calendarId, slice.calendarId),
        lt(calendarEvents.startTime, syncOptions.timeMax),
        gt(calendarEvents.endTime, syncOptions.timeMin),
      ];

      if (presentExternalIds.length > 0) {
        conditions.push(notInArray(calendarEvents.externalId, presentExternalIds));
      }
      await db.delete(calendarEvents).where(and(...conditions));
    }
  }
}

/**
 * Upsert events to the database, attributing each one to the calendar
 * it actually came from.
 *
 * This used to take a flat `events: ExternalEvent[]` plus an
 * `accountCalendars` list and try to "match" each event back to its
 * calendar — but the matcher was broken (the predicate ignored its
 * argument), so every event got assigned to whichever calendar appeared
 * first in the list. With multiple calendars per account that meant
 * either silent data loss (events attributed to a disabled calendar) or
 * cross-contamination (events from "Personal" showing up under "Work").
 *
 * Take the per-calendar grouping directly so the source of truth is
 * preserved end-to-end.
 */
export async function upsertEvents(
  userId: string,
  perCalendar: PerCalendarSyncResult[]
): Promise<void> {
  const db = getDb();

  for (const slice of perCalendar) {
    for (const event of slice.events) {
      // A CalDAV event with a mapped local UID belongs to time_blocks. Apply
      // Apple-originated edits to that row rather than importing a duplicate.
      const [exportedTimeBlock] = await db
        .select({
          id: timeBlocks.id,
          title: timeBlocks.title,
          description: timeBlocks.description,
          date: timeBlocks.date,
          startTime: timeBlocks.startTime,
          endTime: timeBlocks.endTime,
          durationMins: timeBlocks.durationMins,
        })
        .from(timeBlocks)
        .where(and(
          eq(timeBlocks.userId, userId),
          eq(timeBlocks.caldavCalendarId, slice.calendarId),
          eq(timeBlocks.caldavEventUid, event.externalId)
        ))
        .limit(1);

      if (exportedTimeBlock) {
        // Local time blocks are timed, same-day records. Do not silently
        // corrupt one if Apple changes it to an all-day or cross-midnight event.
        if (event.isAllDay) {
          console.warn(`[Calendar Sync] Skipping all-day edit for mapped time block ${exportedTimeBlock.id}`);
          continue;
        }

        const [user] = await db
          .select({ timezone: users.timezone })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        const timezone = user?.timezone || event.timezone || 'UTC';

        try {
          const startDate = formatInTimeZone(event.startTime, timezone, 'yyyy-MM-dd');
          const endDate = formatInTimeZone(event.endTime, timezone, 'yyyy-MM-dd');
          if (startDate !== endDate) {
            console.warn(`[Calendar Sync] Skipping cross-midnight edit for mapped time block ${exportedTimeBlock.id}`);
            continue;
          }

          const startTime = formatInTimeZone(event.startTime, timezone, 'HH:mm');
          const endTime = formatInTimeZone(event.endTime, timezone, 'HH:mm');
          const durationMins = Math.round(
            (event.endTime.getTime() - event.startTime.getTime()) / 60000
          );
          if (durationMins <= 0 || endTime <= startTime) {
            console.warn(`[Calendar Sync] Skipping invalid time range for mapped time block ${exportedTimeBlock.id}`);
            continue;
          }

          const changed =
            exportedTimeBlock.title !== event.title ||
            exportedTimeBlock.description !== event.description ||
            exportedTimeBlock.date !== startDate ||
            exportedTimeBlock.startTime !== startTime ||
            exportedTimeBlock.endTime !== endTime ||
            exportedTimeBlock.durationMins !== durationMins;
          const syncedAt = new Date();
          await db
            .update(timeBlocks)
            .set({
              title: event.title.slice(0, 255),
              description: event.description?.slice(0, 1000) ?? null,
              date: startDate,
              startTime,
              endTime,
              durationMins,
              caldavEventUrl: event.htmlLink,
              caldavEventEtag: event.etag,
              caldavSyncedAt: syncedAt,
              caldavSyncError: null,
              caldavDeletePending: false,
              updatedAt: syncedAt,
            })
            .where(and(
              eq(timeBlocks.id, exportedTimeBlock.id),
              eq(timeBlocks.userId, userId)
            ));

          if (changed) {
            publishEvent(userId, 'timeblock:updated', {
              timeBlockId: exportedTimeBlock.id,
              date: startDate,
            });
            console.log(`[Calendar Sync] Applied Apple edit to local time block ${exportedTimeBlock.id}`);
          }
        } catch (error) {
          console.error(
            `[Calendar Sync] Could not apply Apple edit to time block ${exportedTimeBlock.id}:`,
            error
          );
        }
        continue;
      }
      // Look up first in this slice's own calendar (the normal case
      // for an incremental update on a steady-state account).
      const [existingInSlice] = await db
        .select({ id: calendarEvents.id })
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.calendarId, slice.calendarId),
            eq(calendarEvents.externalId, event.externalId)
          )
        )
        .limit(1);

      if (existingInSlice) {
        await db
          .update(calendarEvents)
          .set({
            title: event.title,
            description: event.description,
            location: event.location,
            startTime: event.startTime,
            endTime: event.endTime,
            isAllDay: event.isAllDay,
            timezone: event.timezone,
            recurrenceRule: event.recurrenceRule,
            recurringEventId: event.recurringEventId,
            status: event.status,
            responseStatus: event.responseStatus,
            htmlLink: event.htmlLink,
            etag: event.etag,
            attendees: event.attendees,
            conferenceUrl: event.conferenceUrl,
            updatedAt: new Date(),
          })
          .where(eq(calendarEvents.id, existingInSlice.id));
        continue;
      }

      // Fallback: the event might already exist in our DB but
      // attributed to a DIFFERENT calendar than the one it just
      // arrived on. This happens when a row was misattributed by
      // the legacy flat-array sync (see the PerCalendarSyncResult
      // doc comment above) — the upstream calendar didn't change,
      // we just stored it in the wrong bucket. Re-home rather than
      // insert a duplicate. Scoped to this user — provider event ids
      // are user-globally unique for Google/Outlook, and for iCloud
      // a UID could in theory collide across calendars on the same
      // account, but in practice doesn't (each VEVENT object has a
      // unique UID per RFC 5545).
      const [misattributed] = await db
        .select({ id: calendarEvents.id, calendarId: calendarEvents.calendarId })
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.userId, userId),
            eq(calendarEvents.externalId, event.externalId)
          )
        )
        .limit(1);

      if (misattributed) {
        await db
          .update(calendarEvents)
          .set({
            calendarId: slice.calendarId,
            title: event.title,
            description: event.description,
            location: event.location,
            startTime: event.startTime,
            endTime: event.endTime,
            isAllDay: event.isAllDay,
            timezone: event.timezone,
            recurrenceRule: event.recurrenceRule,
            recurringEventId: event.recurringEventId,
            status: event.status,
            responseStatus: event.responseStatus,
            htmlLink: event.htmlLink,
            etag: event.etag,
            attendees: event.attendees,
            conferenceUrl: event.conferenceUrl,
            updatedAt: new Date(),
          })
          .where(eq(calendarEvents.id, misattributed.id));
        continue;
      }

      await db.insert(calendarEvents).values({
        calendarId: slice.calendarId,
        userId,
        externalId: event.externalId,
        title: event.title,
        description: event.description,
        location: event.location,
        startTime: event.startTime,
        endTime: event.endTime,
        isAllDay: event.isAllDay,
        timezone: event.timezone,
        recurrenceRule: event.recurrenceRule,
        recurringEventId: event.recurringEventId,
        status: event.status,
        responseStatus: event.responseStatus,
        htmlLink: event.htmlLink,
        etag: event.etag,
        attendees: event.attendees,
        conferenceUrl: event.conferenceUrl,
      });
    }
  }
}

/**
 * Update account sync status after sync completes
 */
export async function updateSyncStatus(
  accountId: string,
  status: 'idle' | 'error',
  syncToken: string | null,
  errorMessage?: string
): Promise<void> {
  const db = getDb();
  await db
    .update(calendarAccounts)
    .set({
      syncStatus: status,
      syncToken: status === 'idle' ? syncToken : undefined,
      lastSyncedAt: status === 'idle' ? new Date() : undefined,
      syncError: status === 'error' ? errorMessage : null,
      updatedAt: new Date(),
    })
    .where(eq(calendarAccounts.id, accountId));
}

/**
 * Publish calendar synced event via WebSocket
 */
export function publishSyncEvent(
  userId: string,
  accountId: string,
  eventsCount: number,
  deletedCount: number
): void {
  publishEvent(userId, 'calendar:synced', {
    accountId,
    eventsCount,
    deletedCount,
  });
}

/**
 * Opportunistically register Google `events.watch` push channels
 * for an account's enabled calendars that don't already have an
 * active watch. Idempotent — calendars with a non-expired watch are
 * skipped. Failures are swallowed (push notifications are an upgrade
 * over the 5-min poll, not a hard requirement).
 *
 * Called after every successful manual or worker sync, so a freshly-
 * connected account picks up its watches on the first sync, and
 * accounts that were synced before this code shipped pick them up on
 * their next sync without any manual action.
 */
export async function ensureGoogleWatches(
  accountId: string,
  accessToken: string
): Promise<void> {
  // Lazy import keeps the watch service out of the hot sync path
  // when nothing needs registering — the dynamic import is cached
  // after the first call.
  const { registerWatch } = await import('./google-calendar-watch.js');
  const db = getDb();
  // Refresh window: re-register anything expiring within the next 24h
  // so we don't drop coverage between sync runs. Renewal happens
  // here instead of in a separate cron until the dedicated renewal
  // worker lands in a follow-up PR.
  const refreshThreshold = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const targets = await db
    .select({
      id: calendars.id,
      externalId: calendars.externalId,
      watchChannelId: calendars.watchChannelId,
      watchExpiresAt: calendars.watchExpiresAt,
    })
    .from(calendars)
    .where(
      and(eq(calendars.accountId, accountId), eq(calendars.isEnabled, true))
    );
  for (const cal of targets) {
    const hasActive =
      cal.watchChannelId &&
      cal.watchExpiresAt &&
      cal.watchExpiresAt > refreshThreshold;
    if (hasActive) continue;
    try {
      const watch = await registerWatch({
        accessToken,
        externalCalendarId: cal.externalId,
      });
      if (!watch) continue; // calendar doesn't accept watches (read-only, etc.)
      await db
        .update(calendars)
        .set({
          watchChannelId: watch.channelId,
          watchResourceId: watch.resourceId,
          watchExpiresAt: watch.expiresAt,
          updatedAt: new Date(),
        })
        .where(eq(calendars.id, cal.id));
    } catch (err) {
      // Push channels are best-effort. Log and move on so a single
      // bad calendar doesn't block the rest of the account's sync.
      console.warn(
        `[Google Watch] register failed for calendar ${cal.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}
