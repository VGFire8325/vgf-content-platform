import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LINKEDIN_MAX_PER_WEEK,
  PINTEREST_SCHEDULE_START_HOUR_UTC,
  nextLinkedInPublishSlot,
  pickFacebookSlot,
  pickPinterestSlot,
  zonedTimeToUtc,
} from "./scheduling";

test("pickPinterestSlot uses the start date when nothing is scheduled yet", () => {
  const start = new Date("2026-08-06T00:00:00Z");
  const slot = pickPinterestSlot({}, start);
  assert.equal(slot.toISOString().slice(0, 10), "2026-08-06");
  assert.equal(slot.getUTCHours(), PINTEREST_SCHEDULE_START_HOUR_UTC);
});

test("pickPinterestSlot offsets same-day slots by the spacing hours", () => {
  const start = new Date("2026-08-06T00:00:00Z");
  const slot = pickPinterestSlot({ "2026-08-06": 1 }, start, 2);
  assert.equal(slot.toISOString().slice(0, 10), "2026-08-06");
  assert.equal(slot.getUTCHours(), PINTEREST_SCHEDULE_START_HOUR_UTC + 6);
});

test("pickPinterestSlot rolls over to the next day once the daily cap is hit", () => {
  const start = new Date("2026-08-06T00:00:00Z");
  const slot = pickPinterestSlot({ "2026-08-06": 2 }, start, 2);
  assert.equal(slot.toISOString().slice(0, 10), "2026-08-07");
});

test("pickPinterestSlot skips multiple full days", () => {
  const start = new Date("2026-08-06T00:00:00Z");
  const slot = pickPinterestSlot({ "2026-08-06": 2, "2026-08-07": 2, "2026-08-08": 2 }, start, 2);
  assert.equal(slot.toISOString().slice(0, 10), "2026-08-09");
});

test("pickPinterestSlot finds a slot well past the old 14-day cap (the real production case: 28 days fully booked)", () => {
  const start = new Date("2026-08-06T00:00:00Z");
  const existingCountsByDate: Record<string, number> = {};
  const day = new Date(start);
  for (let i = 0; i < 28; i++) {
    existingCountsByDate[day.toISOString().slice(0, 10)] = 2;
    day.setUTCDate(day.getUTCDate() + 1);
  }
  const slot = pickPinterestSlot(existingCountsByDate, start, 2);
  assert.equal(slot.toISOString().slice(0, 10), "2026-09-03"); // day 29
});

test("pickPinterestSlot still throws rather than looping forever on a pathological input", () => {
  const start = new Date("2026-08-06T00:00:00Z");
  assert.throws(() => pickPinterestSlot({}, start, 0), /Could not find a Pinterest schedule slot/);
});

test("pickFacebookSlot schedules ~1 hour out when nothing has posted yet", () => {
  const now = new Date("2026-08-06T12:00:00Z");
  const slot = pickFacebookSlot(null, now);
  assert.equal(slot.getTime(), now.getTime() + 60 * 60 * 1000);
});

test("pickFacebookSlot schedules 7 days after the last post", () => {
  const last = new Date("2026-08-01T12:00:00Z");
  const now = new Date("2026-08-02T00:00:00Z");
  const slot = pickFacebookSlot(last, now);
  assert.equal(slot.toISOString(), "2026-08-08T12:00:00.000Z");
});

test("pickFacebookSlot never lands in the past after a long gap", () => {
  const last = new Date("2026-01-01T12:00:00Z"); // months ago
  const now = new Date("2026-08-06T12:00:00Z");
  const slot = pickFacebookSlot(last, now);
  assert.ok(slot.getTime() > now.getTime());
  assert.equal(slot.getTime(), now.getTime() + 60 * 60 * 1000);
});

// LinkedIn publish window (Spec P1) — Tue/Wed/Thu, 8:30-10:30
// America/New_York, capped at 3/week, platform-wide across every
// pipeline. zonedTimeToUtc is exercised across both US DST regimes so a
// hardcoded UTC offset couldn't silently pass.

test("zonedTimeToUtc converts a summer (EDT, UTC-4) wall-clock time correctly", () => {
  const instant = zonedTimeToUtc(2026, 8, 6, 9, 0, "America/New_York");
  assert.equal(instant.toISOString(), "2026-08-06T13:00:00.000Z");
});

test("zonedTimeToUtc converts a winter (EST, UTC-5) wall-clock time correctly", () => {
  const instant = zonedTimeToUtc(2026, 1, 15, 9, 0, "America/New_York");
  assert.equal(instant.toISOString(), "2026-01-15T14:00:00.000Z");
});

test("nextLinkedInPublishSlot finds the next Tue/Wed/Thu at the fixed 9am ET slot", () => {
  // 2026-08-03 is a Monday; the next eligible day is Tuesday 2026-08-04.
  const after = zonedTimeToUtc(2026, 8, 3, 12, 0, "America/New_York");
  const slot = nextLinkedInPublishSlot(after, () => 0);
  assert.equal(slot.toISOString(), "2026-08-04T13:00:00.000Z");
});

test("nextLinkedInPublishSlot skips Wed/Thu once the week already has 3 posts", () => {
  // 2026-08-04/05/06 (Tue/Wed/Thu) fall in the week keyed "2026-08-03".
  const after = zonedTimeToUtc(2026, 8, 3, 12, 0, "America/New_York");
  const slot = nextLinkedInPublishSlot(after, (weekKey) => (weekKey === "2026-08-03" ? 3 : 0));
  // Next week's Monday is 2026-08-10, so the next open day is Tuesday 2026-08-11.
  assert.equal(slot.toISOString(), "2026-08-11T13:00:00.000Z");
});

test("nextLinkedInPublishSlot throws rather than looping forever if every week is full", () => {
  const after = zonedTimeToUtc(2026, 8, 3, 12, 0, "America/New_York");
  assert.throws(() => nextLinkedInPublishSlot(after, () => LINKEDIN_MAX_PER_WEEK), /Could not find a LinkedIn publish slot/);
});
