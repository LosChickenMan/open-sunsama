/**
 * iCloud Calendar (CalDAV) helper functions and types
 */
import type { DAVObject } from 'tsdav';
import type { ExternalEvent } from './index';

/**
 * Normalize a CalDAV `calendar-color` to `#RRGGBB` (uppercase).
 * iCloud sends `#RRGGBBAA`; `calendars.color` is varchar(7), so the alpha
 * is dropped. Anything that isn't a 6- or 8-digit hex color becomes null.
 */
export function normalizeCalDavColor(color: unknown): string | null {
  if (typeof color !== 'string') return null;
  const match = /^#([0-9A-Fa-f]{6})(?:[0-9A-Fa-f]{2})?$/.exec(color.trim());
  return match ? `#${match[1]!.toUpperCase()}` : null;
}

export interface VCalendarComponent {
  uid?: string;
  summary?: string;
  description?: string;
  location?: string;
  dtstart?: string;
  dtend?: string;
  // IANA zone names captured from the `TZID=` parameter on
  // DTSTART/DTEND lines. Required to correctly interpret a
  // floating-zone wall-clock (e.g. `DTSTART;TZID=America/New_York:
  // 20260503T140000` means 14:00 NYC, NOT 14:00 UTC). When TZID is
  // absent and the value has no `Z` suffix, the time is "floating"
  // per RFC 5545 §3.3.5 — interpreted in the user's local zone.
  // We don't currently surface that case; floating times are rare
  // in practice (iOS / Apple Calendar always emits TZID).
  dtstartTzid?: string;
  dtendTzid?: string;
  rrule?: string;
  status?: string;
  etag?: string;
  // Parsed from the existing VEVENT so we can bump it on the next
  // PUT — required for RFC 5546 update semantics. Kept as a number
  // so `+1` stays trivial; `parseVCalendar` defaults to undefined
  // when the existing VEVENT didn't have SEQUENCE.
  sequence?: number;
}

/**
 * Parse an iCalendar date-time string into a UTC `Date`.
 *
 * Handles three forms (RFC 5545 §3.3.4-§3.3.5):
 *   1. Date-only (`YYYYMMDD`) → all-day; treated as UTC midnight per
 *      the iCal convention used elsewhere.
 *   2. UTC date-time (`YYYYMMDDTHHmmssZ`) → absolute moment in UTC.
 *   3. Local-time date-time (`YYYYMMDDTHHmmss`):
 *        - if `tzid` (IANA zone) is supplied, the wall-clock is in
 *          that zone — convert to UTC via Intl.
 *        - otherwise it's a "floating" time. Floating times have no
 *          definitive zone per spec; we pick UTC as a deterministic
 *          fallback (matches prior behavior, avoids server-locale
 *          surprises).
 *
 * Critical for sync correctness: events created in iOS Calendar /
 * Apple Calendar with an explicit zone (the default UI behavior)
 * emit `DTSTART;TZID=America/New_York:20260503T140000`. If we ignore
 * TZID and treat 14:00 as UTC, the event renders 4 hours off. Before
 * this fix, every NYC user's iCloud event drifted by their UTC
 * offset every time it synced.
 */
export function parseICalDateTime(
  value: string,
  isAllDay: boolean,
  tzid?: string
): Date {
  if (isAllDay || value.length === 8) {
    const year = parseInt(value.slice(0, 4), 10);
    const month = parseInt(value.slice(4, 6), 10) - 1;
    const day = parseInt(value.slice(6, 8), 10);
    return new Date(Date.UTC(year, month, day));
  }

  const year = parseInt(value.slice(0, 4), 10);
  const month = parseInt(value.slice(4, 6), 10) - 1;
  const day = parseInt(value.slice(6, 8), 10);
  const hour = parseInt(value.slice(9, 11), 10);
  const minute = parseInt(value.slice(11, 13), 10);
  const second = parseInt(value.slice(13, 15), 10);

  if (value.endsWith('Z')) {
    return new Date(Date.UTC(year, month, day, hour, minute, second));
  }

  if (tzid) {
    return wallTimeInZoneToUtc(year, month, day, hour, minute, second, tzid);
  }

  // Floating time — no zone. Treat as UTC for determinism.
  return new Date(Date.UTC(year, month, day, hour, minute, second));
}

/**
 * Convert a wall-clock time + IANA zone to a UTC `Date`.
 *
 * No third-party tz library: we use Intl.DateTimeFormat to learn the
 * zone's offset at the candidate UTC moment, then correct. The
 * "candidate UTC" iteration handles DST: the offset at 02:30 local
 * on a spring-forward day is the post-jump offset, but we still
 * land on a real UTC instant after one correction step. Two passes
 * are sufficient for all current IANA zones (no double-transition
 * cases).
 *
 * Returns `Invalid Date` if the zone name isn't recognised.
 */
function wallTimeInZoneToUtc(
  year: number,
  monthZeroBased: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  tzid: string
): Date {
  // Treat the wall-clock as if it were UTC, then ask Intl what that
  // moment looks like in the target zone. The difference between
  // "what we want it to read" and "what it actually reads in the
  // zone" is the offset we need to subtract.
  const candidate = Date.UTC(year, monthZeroBased, day, hour, minute, second);
  const offsetMs = getZoneOffsetMs(candidate, tzid);
  if (Number.isNaN(offsetMs)) return new Date(NaN);
  // Re-check after applying the offset: DST transitions can shift
  // the offset by an hour around the candidate. One refinement pass
  // handles all single-transition cases correctly.
  const corrected = candidate - offsetMs;
  const refinedOffsetMs = getZoneOffsetMs(corrected, tzid);
  return new Date(candidate - refinedOffsetMs);
}

/**
 * The offset (in milliseconds) that needs to be added to UTC to
 * reach wall-clock in `tzid` at the given UTC instant. Positive for
 * zones east of UTC, negative for west.
 */
function getZoneOffsetMs(utcMs: number, tzid: string): number {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tzid,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = dtf.formatToParts(new Date(utcMs));
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10);
    const asUtc = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour'),
      get('minute'),
      get('second')
    );
    return asUtc - utcMs;
  } catch {
    return NaN;
  }
}

/**
 * Simple iCalendar parser - extracts VEVENT components
 * Note: This is a simplified parser. For production, consider a full iCal library.
 */
export function parseVCalendar(icalData: string): VCalendarComponent | null {
  const lines = icalData.replace(/\r\n /g, '').split(/\r?\n/);

  let inEvent = false;
  let nestedComponentDepth = 0;
  const event: VCalendarComponent = {};

  for (const line of lines) {
    const upperLine = line.toUpperCase();

    if (!inEvent) {
      if (upperLine === 'BEGIN:VEVENT') {
        inEvent = true;
      }
      continue;
    }

    // Ignore properties inside nested components such as VALARM.
    if (upperLine.startsWith('BEGIN:')) {
      nestedComponentDepth++;
      continue;
    }

    if (upperLine.startsWith('END:')) {
      if (nestedComponentDepth > 0) {
        nestedComponentDepth--;
        continue;
      }
      if (upperLine === 'END:VEVENT') break;
      continue;
    }

    if (nestedComponentDepth > 0) continue;

    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) continue;

    const rawKey = line.slice(0, colonIndex);
    const value = line.slice(colonIndex + 1);

    // The key may carry parameters (e.g. `DTSTART;TZID=America/New_York`)
    // — split them off so the switch matches on the bare property name,
    // but keep the parameter string around so DTSTART/DTEND can pull
    // out TZID below.
    const semicolonIndex = rawKey.indexOf(';');
    const key = semicolonIndex === -1 ? rawKey : rawKey.slice(0, semicolonIndex);
    const params = semicolonIndex === -1 ? '' : rawKey.slice(semicolonIndex + 1);

    switch (key.toUpperCase()) {
      case 'UID':
        event.uid = value;
        break;
      case 'SUMMARY':
        event.summary = value;
        break;
      case 'DESCRIPTION':
        event.description = value;
        break;
      case 'LOCATION':
        event.location = value;
        break;
      case 'DTSTART':
        event.dtstart = value;
        event.dtstartTzid = extractParam(params, 'TZID') ?? undefined;
        break;
      case 'DTEND':
        event.dtend = value;
        event.dtendTzid = extractParam(params, 'TZID') ?? undefined;
        break;
      case 'RRULE':
        event.rrule = value;
        break;
      case 'STATUS':
        event.status = value;
        break;
      case 'SEQUENCE': {
        const n = parseInt(value, 10);
        if (Number.isFinite(n) && n >= 0) {
          event.sequence = n;
        }
        break;
      }
    }
  }

  return event.uid ? event : null;
}

/**
 * Pull a single parameter value (e.g. `TZID`) out of a property's
 * raw parameter string (`TZID=America/New_York;VALUE=DATE-TIME`).
 * Returns `null` if the parameter isn't present. Names are matched
 * case-insensitively per RFC 5545 §3.2.
 *
 * RFC 5545 §3.2 allows DQUOTE-wrapped values for parameters whose
 * value contains `:`, `;`, or `,` (e.g. `TZID="GMT+05:00"`). We
 * strip the surrounding quotes here, but the upstream `parseVCalendar`
 * line splitter is naive (`indexOf(':')`) and would split inside a
 * quoted value — so quoted forms aren't fully supported end-to-end.
 * In practice iCloud and Apple Calendar always emit bare IANA names,
 * so this isn't a real-world gap; documenting it for future work.
 */
function extractParam(params: string, name: string): string | null {
  if (!params) return null;
  const upper = name.toUpperCase();
  for (const piece of params.split(';')) {
    const eq = piece.indexOf('=');
    if (eq === -1) continue;
    const k = piece.slice(0, eq).trim().toUpperCase();
    if (k !== upper) continue;
    let v = piece.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      v = v.slice(1, -1);
    }
    return v;
  }
  return null;
}

/**
 * Map CalDAV status to our status type
 */
export function mapCalDavStatus(status?: string): 'confirmed' | 'tentative' | 'cancelled' {
  switch (status?.toUpperCase()) {
    case 'TENTATIVE':
      return 'tentative';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'confirmed';
  }
}

/**
 * Parse a CalDAV event object into our ExternalEvent format.
 *
 * The update path needs access to the raw `VCalendarComponent` too
 * (for SEQUENCE — iCloud-specific, not a cross-provider concept) so
 * we expose `parseCalDavEventWithRaw`. `parseCalDavEvent` is the
 * thin wrapper used by the sync read path that doesn't care about
 * sequence.
 */
export function parseCalDavEventWithRaw(
  obj: DAVObject
): { event: ExternalEvent; raw: VCalendarComponent } | null {
  if (!obj.data) return null;

  const raw = parseVCalendar(obj.data);
  if (!raw?.uid || !raw.dtstart) return null;
  const event = buildExternalEventFromComponent(obj, raw);
  return event ? { event, raw } : null;
}

export function parseCalDavEvent(obj: DAVObject): ExternalEvent | null {
  return parseCalDavEventWithRaw(obj)?.event ?? null;
}

function buildExternalEventFromComponent(
  obj: DAVObject,
  event: VCalendarComponent
): ExternalEvent | null {
  if (!event.uid || !event.dtstart) return null;

  const isAllDay = event.dtstart.length === 8;
  const startTime = parseICalDateTime(
    event.dtstart,
    isAllDay,
    event.dtstartTzid
  );

  let endTime: Date;
  if (event.dtend) {
    // Fall back to the start zone if DTEND has no TZID — iCal
    // events normally carry the same zone on both ends.
    endTime = parseICalDateTime(
      event.dtend,
      isAllDay,
      event.dtendTzid ?? event.dtstartTzid
    );
  } else {
    endTime = new Date(startTime.getTime() + (isAllDay ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000));
  }

  const etag = obj.etag ?? null;

  return {
    externalId: event.uid,
    title: event.summary || '(No title)',
    description: event.description ?? null,
    location: event.location ?? null,
    startTime,
    endTime,
    isAllDay,
    // Pass through the source zone so the UI can show "10:00 PM EDT"
    // instead of guessing from the user's browser zone. Also lets
    // the update path round-trip the original zone if we ever add
    // zone-preserving writes.
    timezone: event.dtstartTzid ?? null,
    recurrenceRule: event.rrule ?? null,
    recurringEventId: null,
    status: mapCalDavStatus(event.status),
    responseStatus: null,
    // CalDAV addresses events by URL (the .ics object's full HREF),
    // not just by UID. Stash it in `htmlLink` so write-back can
    // reach the right object via tsdav's update/delete methods.
    // For Google/Outlook, htmlLink is the user-facing web URL; for
    // iCloud, we repurpose the column as the addressable resource
    // URL. Existing rows synced before this change will have null
    // here — write-back returns a clear 410 telling the user to run
    // "Reset & re-sync" to repopulate.
    htmlLink: obj.url ?? null,
    etag,
    // CalDAV ATTENDEE lines aren't parsed yet.
    attendees: null,
    conferenceUrl: null,
  };
}


/**
 * Update one VEVENT in an existing VCALENDAR without rebuilding the resource.
 * Preserves VALARM, VTIMEZONE, other VEVENTs and unrelated properties.
 */
export function patchExistingVCalendar(input: {
  icalData: string;
  uid: string;
  title: string;
  description?: string | null;
  location?: string | null;
  startTime: Date;
  endTime: Date;
  isAllDay: boolean;
  timezone?: string | null;
  sequence: number;
}): string {
  const lines = input.icalData
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .split(/\r?\n/);

  const readProperty = (line: string) => {
    const colon = line.indexOf(':');
    if (colon < 0) return null;

    const rawKey = line.slice(0, colon);
    return {
      key: (rawKey.split(';', 1)[0] ?? rawKey).toUpperCase(),
      rawKey,
      value: line.slice(colon + 1),
    };
  };

  // Find the VEVENT with the requested UID, ignoring nested VALARM UIDs.
  let inEvent = false;
  let depth = 0;
  let currentUid: string | null = null;
  let start = -1;
  let end = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const upper = line.toUpperCase();

    if (!inEvent) {
      if (upper === 'BEGIN:VEVENT') {
        inEvent = true;
        depth = 0;
        currentUid = null;
        start = i;
      }
      continue;
    }

    if (upper.startsWith('BEGIN:')) {
      depth++;
      continue;
    }

    if (upper.startsWith('END:')) {
      if (depth > 0) {
        depth--;
      } else if (upper === 'END:VEVENT') {
        if (currentUid === input.uid) {
          end = i;
          break;
        }
        inEvent = false;
      }
      continue;
    }

    if (depth === 0) {
      const prop = readProperty(line);
      if (prop?.key === 'UID' && currentUid === null) {
        currentUid = prop.value;
      }
    }
  }

  if (start < 0 || end < 0) {
    throw new Error(
      `VEVENT UID "${input.uid}" not found; refusing unsafe CalDAV update`
    );
  }

  // Capture existing top-level property parameters.
  const old = new Map<string, { rawKey: string; value: string }>();
  depth = 0;

  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const upper = line.toUpperCase();

    if (upper.startsWith('BEGIN:')) {
      depth++;
      continue;
    }
    if (upper.startsWith('END:')) {
      if (depth > 0) depth--;
      continue;
    }

    if (depth === 0) {
      const prop = readProperty(line);
      if (prop && !old.has(prop.key)) {
        old.set(prop.key, { rawKey: prop.rawKey, value: prop.value });
      }
    }
  }

  const makeText = (key: string, value: string) => {
    const previous = old.get(key);
    const rawKey = previous?.rawKey ?? key;
    return `${rawKey}:${escapeICS(value)}`;
  };

  const makeDate = (key: string, date: Date) => {
    const previous = old.get(key);
    const params = previous?.rawKey.split(';').slice(1) ?? [];

    if (input.isAllDay) {
      const kept = params.filter(
        p => !/^TZID=/i.test(p) && !/^VALUE=/i.test(p)
      );
      kept.push('VALUE=DATE');
      return `${key};${kept.join(';')}:${formatICalDate(date)}`;
    }

    const kept = params.filter(p => !/^VALUE=DATE$/i.test(p));
    const tzParam = kept.find(p => /^TZID=/i.test(p));
    const tzid = tzParam
      ? tzParam.slice(tzParam.indexOf('=') + 1).replace(/^"|"$/g, '')
      : input.timezone ?? null;

    let value: string;

    if (tzid) {
      if (!tzParam) kept.push(`TZID=${tzid}`);

      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tzid,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date);

      const get = (name: string) =>
        parts.find(part => part.type === name)?.value ?? '00';

      value = `${get('year')}${get('month')}${get('day')}T${get('hour')}${get('minute')}${get('second')}`;
    } else if (!previous || previous.value.endsWith('Z')) {
      value = formatICalUtc(date);
    } else {
      value = formatICalUtc(date).replace(/Z$/, '');
    }

    return `${key}${kept.length ? ';' + kept.join(';') : ''}:${value}`;
  };

  const replacements = new Map<string, string | null>([
    ['SUMMARY', makeText('SUMMARY', input.title)],
    ['DESCRIPTION', input.description
      ? makeText('DESCRIPTION', input.description) : null],
    ['LOCATION', input.location
      ? makeText('LOCATION', input.location) : null],
    ['DTSTART', makeDate('DTSTART', input.startTime)],
    ['DTEND', makeDate('DTEND', input.endTime)],
    ['DTSTAMP', `DTSTAMP:${formatICalUtc(new Date())}`],
    ['SEQUENCE', `SEQUENCE:${input.sequence}`],
  ]);

  const written = new Set<string>();
  const body: string[] = [];
  depth = 0;

  for (const line of lines.slice(start + 1, end)) {
    const upper = line.toUpperCase();

    if (upper.startsWith('BEGIN:')) {
      depth++;
      body.push(line);
      continue;
    }

    if (upper.startsWith('END:')) {
      if (depth > 0) depth--;
      body.push(line);
      continue;
    }

    const prop = depth === 0 ? readProperty(line) : null;

    if (prop && replacements.has(prop.key)) {
      if (!written.has(prop.key)) {
        const replacement = replacements.get(prop.key);
        if (replacement !== null && replacement !== undefined) {
          body.push(replacement);
        }
        written.add(prop.key);
      }
      continue;
    }

    body.push(line);
  }

  // Insert properties that did not previously exist.
  for (const [key, value] of replacements) {
    if (!written.has(key) && value !== null) {
      body.push(value);
    }
  }

  return [
    ...lines.slice(0, start + 1),
    ...body,
    ...lines.slice(end),
  ].join('\r\n');
}

/**
 * Build a minimal vCalendar VEVENT string for CalDAV PUT operations.
 * This is enough for create/update — iCloud accepts a full VCALENDAR
 * envelope around a single VEVENT. We don't write timezone components
 * (VTIMEZONE) because iCloud accepts UTC dateTimes via the Z suffix.
 *
 * IMPORTANT — RRULE preservation: CalDAV PUT replaces the entire
 * calendar object (RFC 4791 §5.3.2). Any property the existing
 * VEVENT had but we omit on PUT is treated as deleted. Callers
 * updating a recurring event MUST pass `rrule` (the raw RRULE value
 * read back from `parseVCalendar`) so the series isn't silently
 * destroyed. Same goes for `sequence` — RFC 5546 §3.1.4 says
 * downstream clients can ignore an update whose SEQUENCE didn't
 * increment, so iOS Calendar / shared participants may stay stale
 * unless we bump it.
 */
export function buildVCalendar(input: {
  uid: string;
  title: string;
  description?: string | null;
  location?: string | null;
  startTime: Date;
  endTime: Date;
  isAllDay: boolean;
  rrule?: string | null;
  sequence?: number | null;
}): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Open Sunsama//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${escapeICS(input.uid)}`,
    `DTSTAMP:${formatICalUtc(new Date())}`,
    `SUMMARY:${escapeICS(input.title)}`,
  ];
  if (input.description) {
    lines.push(`DESCRIPTION:${escapeICS(input.description)}`);
  }
  if (input.location) {
    lines.push(`LOCATION:${escapeICS(input.location)}`);
  }
  if (input.isAllDay) {
    lines.push(`DTSTART;VALUE=DATE:${formatICalDate(input.startTime)}`);
    lines.push(`DTEND;VALUE=DATE:${formatICalDate(input.endTime)}`);
  } else {
    lines.push(`DTSTART:${formatICalUtc(input.startTime)}`);
    lines.push(`DTEND:${formatICalUtc(input.endTime)}`);
  }
  // RRULE values are technically structured (FREQ=...;BYDAY=...) but
  // we treat them opaquely — the server gave them to us, we hand
  // them back unchanged. No escaping: RRULE values use literal `;`
  // and `=` as syntax, not text content.
  if (input.rrule) {
    lines.push(`RRULE:${input.rrule}`);
  }
  if (typeof input.sequence === 'number') {
    lines.push(`SEQUENCE:${input.sequence}`);
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');
  // CRLF line endings per RFC 5545.
  return lines.join('\r\n');
}

/** YYYYMMDD for VALUE=DATE all-day events. Reads UTC components per the iCal convention. */
function formatICalDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${dd}`;
}

/** YYYYMMDDTHHMMSSZ — iCal UTC dateTime. */
function formatICalUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const M = String(d.getUTCMonth() + 1).padStart(2, '0');
  const D = String(d.getUTCDate()).padStart(2, '0');
  const h = String(d.getUTCHours()).padStart(2, '0');
  const m = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');
  return `${y}${M}${D}T${h}${m}${s}Z`;
}

/** Escape commas, semicolons, backslashes, newlines per RFC 5545. */
function escapeICS(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}
