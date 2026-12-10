import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkHookTypeNotRotated,
  checkLinkedInPostLength,
  checkOpeningLineRepeatsRecently,
  checkRepostDistinctness,
  extractOpeningLine,
  isWithinLinkedInRepostGap,
} from "./repost-policy";

test("isWithinLinkedInRepostGap returns false when there's no prior post", () => {
  assert.equal(isWithinLinkedInRepostGap(null, new Date(), 60), false);
});

test("isWithinLinkedInRepostGap blocks a repost inside the gap (the Placement Ideas Oct 5/6 case)", () => {
  const previousPostAt = new Date("2026-10-05T12:00:00Z");
  const now = new Date("2026-10-06T09:00:00Z");
  assert.equal(isWithinLinkedInRepostGap(previousPostAt, now, 60), true);
});

test("isWithinLinkedInRepostGap allows a repost outside the gap", () => {
  const previousPostAt = new Date("2026-01-01T00:00:00Z");
  const now = new Date("2026-10-06T00:00:00Z");
  assert.equal(isWithinLinkedInRepostGap(previousPostAt, now, 60), false);
});

test("isWithinLinkedInRepostGap respects a configured gap, not just the 60-day default", () => {
  const previousPostAt = new Date("2026-09-01T00:00:00Z");
  const now = new Date("2026-10-01T00:00:00Z"); // 30 days later
  assert.equal(isWithinLinkedInRepostGap(previousPostAt, now, 60), true, "inside a 60-day gap");
  assert.equal(isWithinLinkedInRepostGap(previousPostAt, now, 14), false, "outside a 14-day gap");
});

test("extractOpeningLine takes the first sentence", () => {
  assert.equal(
    extractOpeningLine("Placement affects clearance. The rest of the post goes on from there."),
    "Placement affects clearance.",
  );
});

test("extractOpeningLine falls back to the first line when there's no sentence punctuation", () => {
  assert.equal(extractOpeningLine("No punctuation here\nsecond line"), "No punctuation here");
});

test("checkRepostDistinctness flags a forced repost that repeats the same angle and opening line", () => {
  const previous = { angle: "cost efficiency", openingLine: "Placement affects clearance." };
  const candidate = { angle: "Cost Efficiency", openingLine: "Placement affects clearance." };
  const reasons = checkRepostDistinctness(candidate, previous);
  assert.equal(reasons.length, 2);
});

test("checkRepostDistinctness passes a forced repost with a genuinely different angle and opening line", () => {
  const previous = { angle: "cost efficiency", openingLine: "Placement affects clearance." };
  const candidate = { angle: "installation timeline", openingLine: "Most remodels underestimate lead time." };
  assert.deepEqual(checkRepostDistinctness(candidate, previous), []);
});

// Spec P4 soft quality checks.

test("checkLinkedInPostLength flags a post shorter than the 600-900 target", () => {
  const reasons = checkLinkedInPostLength("Too short.");
  assert.equal(reasons.length, 1);
  assert.match(reasons[0]!, /outside the 600-900 target/);
});

test("checkLinkedInPostLength flags a post longer than the 600-900 target", () => {
  const reasons = checkLinkedInPostLength("x".repeat(901));
  assert.equal(reasons.length, 1);
});

test("checkLinkedInPostLength passes a post inside the 600-900 target", () => {
  assert.deepEqual(checkLinkedInPostLength("x".repeat(700)), []);
});

test("checkOpeningLineRepeatsRecently flags a case-insensitive repeat", () => {
  const reasons = checkOpeningLineRepeatsRecently("Placement affects clearance.", [
    "Something else.",
    "PLACEMENT AFFECTS CLEARANCE.",
  ]);
  assert.equal(reasons.length, 1);
});

test("checkOpeningLineRepeatsRecently passes a genuinely new opening", () => {
  assert.deepEqual(checkOpeningLineRepeatsRecently("A fresh opening line.", ["Something else."]), []);
});

test("checkHookTypeNotRotated flags repeating the most recent post's hook type", () => {
  const reasons = checkHookTypeNotRotated("question", "question");
  assert.equal(reasons.length, 1);
});

test("checkHookTypeNotRotated passes a rotated hook type, or when there's no prior post", () => {
  assert.deepEqual(checkHookTypeNotRotated("stat", "question"), []);
  assert.deepEqual(checkHookTypeNotRotated("question", null), []);
});
