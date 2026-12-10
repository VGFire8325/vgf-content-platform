import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { db as DbClient } from "@/db/client";
import { contentItems, platformConnections, publishTargets } from "@/db/schema";

// Deliberately boring per docs/PHASE_0_PLAN.md §1/§4: "spread pins out
// over time" becomes a fixed daily cap and spacing, not a smart
// scheduler.
export const PINTEREST_MAX_PER_DAY = 1;
export const PINTEREST_SPACING_HOURS = 6;
export const PINTEREST_SCHEDULE_START_HOUR_UTC = 14; // ~10am US Eastern

// Pure: given how many Pinterest pins are already scheduled per date
// (YYYY-MM-DD keys, UTC) starting from `startDate`, finds the first day
// under the cap and returns a slot time offset by how many are already
// on that day, so same-day pins don't all land simultaneously.
// Hit in production (2026-10-08): approving a batch of pins while 28
// were already scheduled (14 days * 2/day, completely full) threw this
// out of an approve server action, crashing the Review page entirely
// and leaving two items stuck "approved" with no publish_targets row
// (nothing catches this partway through approveAllInReview's loop).
// 14 days' worth of capacity is nowhere near enough backlog headroom —
// raised to 180 (360 pins' worth at the current cap) so ordinary
// approval volume can't hit this again; still finite so a genuinely
// pathological input (e.g. maxPerDay <= 0) can't loop forever.
const MAX_DAYS_AHEAD = 180;

export function pickPinterestSlot(
  existingCountsByDate: Record<string, number>,
  startDate: Date,
  maxPerDay: number = PINTEREST_MAX_PER_DAY,
): Date {
  const day = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate()));
  for (let i = 0; i < MAX_DAYS_AHEAD; i++) {
    const dateKey = day.toISOString().slice(0, 10);
    const countSoFar = existingCountsByDate[dateKey] ?? 0;
    if (countSoFar < maxPerDay) {
      const slot = new Date(day);
      slot.setUTCHours(PINTEREST_SCHEDULE_START_HOUR_UTC + countSoFar * PINTEREST_SPACING_HOURS, 0, 0, 0);
      return slot;
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  throw new Error(`Could not find a Pinterest schedule slot within ${MAX_DAYS_AHEAD} days`);
}

export async function nextPinterestSlot(db: typeof DbClient): Promise<Date> {
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  tomorrow.setUTCHours(0, 0, 0, 0);

  const rows = await db
    .select({ scheduledAt: publishTargets.scheduledAt })
    .from(publishTargets)
    .innerJoin(platformConnections, eq(publishTargets.platformConnectionId, platformConnections.id))
    .where(and(eq(platformConnections.platform, "pinterest"), inArray(publishTargets.status, ["scheduled", "publishing"])));

  const countsByDate: Record<string, number> = {};
  for (const row of rows) {
    const key = row.scheduledAt.toISOString().slice(0, 10);
    countsByDate[key] = (countsByDate[key] ?? 0) + 1;
  }
  return pickPinterestSlot(countsByDate, tomorrow);
}

// Facebook's "roughly weekly, boring by design" cadence per the brief's
// light-touch scope. Pure: next slot is 7 days after the last scheduled
// post, or ~1 hour from now if there isn't one yet; never lands in the
// past if there's been a long gap since the last post.
function pickWeeklySlot(lastScheduledAt: Date | null, now: Date): Date {
  if (!lastScheduledAt) {
    return new Date(now.getTime() + 60 * 60 * 1000);
  }
  const weekLater = new Date(lastScheduledAt.getTime() + 7 * 24 * 60 * 60 * 1000);
  return weekLater.getTime() < now.getTime() ? new Date(now.getTime() + 60 * 60 * 1000) : weekLater;
}

// Excludes campaign-tagged content items (isNull(contentItems.campaign))
// so a one-off campaign's own dense schedule never counts as "the latest
// post" for Facebook's weekly cadence — the two are meant to run as
// independent streams, not push each other around.
async function nextWeeklySlot(db: typeof DbClient, platform: "facebook"): Promise<Date> {
  const [latest] = await db
    .select({ scheduledAt: publishTargets.scheduledAt })
    .from(publishTargets)
    .innerJoin(platformConnections, eq(publishTargets.platformConnectionId, platformConnections.id))
    .innerJoin(contentItems, eq(publishTargets.contentItemId, contentItems.id))
    .where(
      and(
        eq(platformConnections.platform, platform),
        isNull(contentItems.campaign),
        inArray(publishTargets.status, ["scheduled", "publishing", "published"]),
      ),
    )
    .orderBy(desc(publishTargets.scheduledAt))
    .limit(1);
  return pickWeeklySlot(latest?.scheduledAt ?? null, new Date());
}

export function pickFacebookSlot(lastScheduledAt: Date | null, now: Date): Date {
  return pickWeeklySlot(lastScheduledAt, now);
}

export function nextFacebookSlot(db: typeof DbClient): Promise<Date> {
  return nextWeeklySlot(db, "facebook");
}

// LinkedIn publish window (Spec P1, Dec 2026 social-performance review):
// Tue/Wed/Thu only, 8:30-10:30 America/New_York, capped at 3 posts/week
// (Monday-anchored, local). Replaces the old "+24h from the last post"
// cadence, whose clock-time silently drifted to whatever hour the very
// first item in a chain happened to be scheduled at — the review found
// every post since Oct 1 going out around 1:40-2:40 AM Eastern as a
// result, pure drift lock-in from day one, never a deliberate choice.
//
// No timezone library in this project (package.json has none) — these
// use the standard Intl.DateTimeFormat offset trick instead, which is
// DST-safe because it asks the real zone rules for the specific date in
// question, rather than hardcoding a fixed UTC offset.
//
// Deliberately one fixed slot inside the window, not a random pick
// within it — "boring by design" per docs/PHASE_0_PLAN.md §1/§4, same
// philosophy as Pinterest's fixed-hour-plus-spacing scheduler above.
//
// Applies platform-wide, across every pipeline (normal and any
// campaign/"blitz" stream alike) — Spec P2's "enforce on every path"
// principle: LinkedIn's own posting cadence and visibility rules
// shouldn't depend on which internal pipeline produced a post, so this
// deliberately does NOT scope by `campaign` the way the old per-stream
// cadence (and the repost-safety check in run-jobs/route.ts) used to.
export const LINKEDIN_TIMEZONE = "America/New_York";
export const LINKEDIN_PUBLISH_WEEKDAYS: ReadonlySet<string> = new Set(["Tue", "Wed", "Thu"]);
export const LINKEDIN_PUBLISH_HOUR = 9; // fixed slot inside the 8:30-10:30 ET window
export const LINKEDIN_PUBLISH_MINUTE = 0;
export const LINKEDIN_MAX_PER_WEEK = 3;

const WEEKDAY_OFFSET_FROM_MONDAY: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

// The IANA zone's offset from UTC, in minutes, at the given instant
// (negative west of UTC — e.g. -300 for EST, -240 for EDT).
function timeZoneOffsetMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return (asUtc - instant.getTime()) / 60000;
}

// The given wall-clock date/time *in timeZone*, as a real UTC Date.
// Pure and exported so it's unit-testable without mocking the system
// clock across a DST boundary.
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const localAsUtcMillis = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offsetMinutes = timeZoneOffsetMinutes(new Date(localAsUtcMillis), timeZone);
  return new Date(localAsUtcMillis - offsetMinutes * 60000);
}

interface LocalDateParts {
  weekday: string;
  year: number;
  month: number;
  day: number;
}

function localDateParts(instant: Date, timeZone: string): LocalDateParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { weekday: get("weekday"), year: Number(get("year")), month: Number(get("month")), day: Number(get("day")) };
}

// Monday-anchored local week key (the week's Monday date, YYYY-MM-DD)
// for the weekly cap — plain calendar-date arithmetic on the already-
// resolved local date, no further timezone conversion needed.
function mondayWeekKey(parts: LocalDateParts): string {
  const offset = WEEKDAY_OFFSET_FROM_MONDAY[parts.weekday] ?? 0;
  const monday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  monday.setUTCDate(monday.getUTCDate() - offset);
  return monday.toISOString().slice(0, 10);
}

const MAX_DAYS_AHEAD_LINKEDIN = 60;

// Pure: walks forward from `after` to the next Tue/Wed/Thu America/
// New_York day with room left in its week (per countInWeek, keyed by
// that week's Monday date), and returns the fixed 9:00 AM ET slot on
// that day. `countInWeek` is injected so this stays testable without a
// database.
export function nextLinkedInPublishSlot(after: Date, countInWeek: (weekKey: string) => number): Date {
  let cursor = new Date(after.getTime());
  for (let i = 0; i < MAX_DAYS_AHEAD_LINKEDIN; i++) {
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
    const parts = localDateParts(cursor, LINKEDIN_TIMEZONE);
    if (!LINKEDIN_PUBLISH_WEEKDAYS.has(parts.weekday)) continue;
    const slot = zonedTimeToUtc(parts.year, parts.month, parts.day, LINKEDIN_PUBLISH_HOUR, LINKEDIN_PUBLISH_MINUTE, LINKEDIN_TIMEZONE);
    if (slot.getTime() <= after.getTime()) continue;
    const weekKey = mondayWeekKey(parts);
    if (countInWeek(weekKey) >= LINKEDIN_MAX_PER_WEEK) continue;
    return slot;
  }
  throw new Error(`Could not find a LinkedIn publish slot within ${MAX_DAYS_AHEAD_LINKEDIN} days`);
}

// Counts every scheduled/publishing/published LinkedIn publish_target
// (across every pipeline — normal and campaign/"blitz" alike, per Spec
// P2's "every path" principle) to build the weekly counts
// nextLinkedInPublishSlot needs, then picks the next open slot after now.
export async function nextLinkedInSlot(db: typeof DbClient): Promise<Date> {
  const rows = await db
    .select({ scheduledAt: publishTargets.scheduledAt })
    .from(publishTargets)
    .innerJoin(platformConnections, eq(publishTargets.platformConnectionId, platformConnections.id))
    .where(
      and(eq(platformConnections.platform, "linkedin"), inArray(publishTargets.status, ["scheduled", "publishing", "published"])),
    );

  const countsByWeek: Record<string, number> = {};
  for (const row of rows) {
    const weekKey = mondayWeekKey(localDateParts(row.scheduledAt, LINKEDIN_TIMEZONE));
    countsByWeek[weekKey] = (countsByWeek[weekKey] ?? 0) + 1;
  }
  return nextLinkedInPublishSlot(new Date(), (weekKey) => countsByWeek[weekKey] ?? 0);
}
