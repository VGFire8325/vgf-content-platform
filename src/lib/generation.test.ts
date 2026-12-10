import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTENT_TYPE_BY_PLATFORM,
  POST_SCHEMA_BY_PLATFORM,
  POSTS_PER_PLATFORM,
  altTextResultSchema,
  buildLinkedInGuidance,
  capPostsToPlatformLimit,
  claimBearingText,
  normalizeGeneratedPostsInput,
} from "./generation";

test("every platform maps to exactly one content type", () => {
  assert.deepEqual(CONTENT_TYPE_BY_PLATFORM, {
    pinterest: "pinterest_pin",
    linkedin: "linkedin_post",
    facebook: "fb_post",
    instagram: "ig_carousel",
  });
});

test("every platform generates exactly one post per article", () => {
  assert.equal(POSTS_PER_PLATFORM.pinterest, 1);
  assert.equal(POSTS_PER_PLATFORM.linkedin, 1);
  assert.equal(POSTS_PER_PLATFORM.facebook, 1);
  assert.equal(POSTS_PER_PLATFORM.instagram, 1);
});

test("capPostsToPlatformLimit truncates linkedin to 1 even if the model returns more", () => {
  const posts = [{ postText: "a", angle: "1" }, { postText: "b", angle: "2" }, { postText: "c", angle: "3" }];
  assert.deepEqual(capPostsToPlatformLimit("linkedin", posts), [posts[0]]);
});

test("capPostsToPlatformLimit truncates pinterest to 1 even if the model returns more", () => {
  const posts = [{ title: "1" }, { title: "2" }, { title: "3" }];
  assert.deepEqual(capPostsToPlatformLimit("pinterest", posts), [posts[0]]);
});

test("capPostsToPlatformLimit doesn't pad a short result up to the limit", () => {
  const posts = [{ title: "1" }];
  assert.deepEqual(capPostsToPlatformLimit("pinterest", posts), posts);
});

test("pinterest schema accepts a well-formed pin", () => {
  const result = POST_SCHEMA_BY_PLATFORM.pinterest.safeParse({
    title: "How to Size a Linear Electric Fireplace",
    description: "A quick guide to matching BTU output to room size for linear electric fireplaces.",
    altText: "Linear electric fireplace built into a living room wall",
    suggestedBoard: "Electric Fireplace Ideas",
    imageConcept: "Wide shot of an approved linear fireplace install in a living room.",
  });
  assert.equal(result.success, true);
});

test("pinterest schema rejects a title over 100 characters", () => {
  const result = POST_SCHEMA_BY_PLATFORM.pinterest.safeParse({
    title: "x".repeat(101),
    description: "desc",
    altText: "alt",
    suggestedBoard: "board",
    imageConcept: "concept",
  });
  assert.equal(result.success, false);
});

test("pinterest schema rejects a suggestedBoard of 50+ characters (Pinterest error code 96)", () => {
  const result = POST_SCHEMA_BY_PLATFORM.pinterest.safeParse({
    title: "title",
    description: "desc",
    altText: "alt",
    suggestedBoard: "Fireplace Installation Tips for Builders & Contractors", // 56 chars
    imageConcept: "concept",
  });
  assert.equal(result.success, false);
});

test("pinterest schema accepts a suggestedBoard right at the 49-char limit", () => {
  const result = POST_SCHEMA_BY_PLATFORM.pinterest.safeParse({
    title: "title",
    description: "desc",
    altText: "alt",
    suggestedBoard: "x".repeat(49),
    imageConcept: "concept",
  });
  assert.equal(result.success, true);
});

test("instagram schema requires at least 2 slides", () => {
  const result = POST_SCHEMA_BY_PLATFORM.instagram.safeParse({
    caption: "caption",
    slides: ["only one"],
  });
  assert.equal(result.success, false);
});

test("linkedin schema rejects a post missing the angle", () => {
  const result = POST_SCHEMA_BY_PLATFORM.linkedin.safeParse({ postText: "text only" });
  assert.equal(result.success, false);
});

test("linkedin schema rejects a post missing the cta (Spec 1)", () => {
  const result = POST_SCHEMA_BY_PLATFORM.linkedin.safeParse({ postText: "text", angle: "cost efficiency" });
  assert.equal(result.success, false);
});

test("linkedin schema accepts a well-formed post with postText, angle, and cta", () => {
  const result = POST_SCHEMA_BY_PLATFORM.linkedin.safeParse({
    postText: "Placement affects clearance requirements more than most people expect.",
    angle: "installation planning",
    cta: "See which placement fits your room.",
  });
  assert.equal(result.success, true);
});

test("claimBearingText includes the cta for linkedin, so an invented claim in the CTA still gets grounded", () => {
  const text = claimBearingText("linkedin", {
    postText: "Placement affects clearance.",
    angle: "installation planning",
    cta: "See which placement fits your room.",
  });
  assert.equal(text, "Placement affects clearance.\nSee which placement fits your room.");
});

test("altTextResultSchema accepts real alt text", () => {
  const result = altTextResultSchema.safeParse({ altText: "A product photo of a Touchstone Fireplug Pro electric fireplace insert." });
  assert.equal(result.success, true);
});

test("altTextResultSchema rejects an empty altText", () => {
  const result = altTextResultSchema.safeParse({ altText: "" });
  assert.equal(result.success, false);
});

test("claimBearingText combines title and description for pinterest", () => {
  const text = claimBearingText("pinterest", {
    title: "Title",
    description: "Description",
    altText: "Alt text",
    suggestedBoard: "Board",
    imageConcept: "Concept",
  });
  assert.equal(text, "Title\nDescription");
});

test("claimBearingText combines caption and slides for instagram", () => {
  const text = claimBearingText("instagram", {
    caption: "Caption",
    slides: ["Slide one", "Slide two"],
  });
  assert.equal(text, "Caption\nSlide one\nSlide two");
});

// normalizeGeneratedPostsInput — the bug observed in production
// (2026-12-05, LinkedIn generate_content jobs): the model sometimes
// returns `posts` as something other than a real JSON array despite
// the tool's declared schema. Each case below is one of the shapes
// seen or anticipated.
const SAMPLE_LINKEDIN_POST = { postText: "Body text.", angle: "angle", cta: "Call to action" };

test("normalizeGeneratedPostsInput leaves an already-correct array untouched", () => {
  const input = { posts: [SAMPLE_LINKEDIN_POST] };
  assert.deepEqual(normalizeGeneratedPostsInput(input), input);
});

test("normalizeGeneratedPostsInput parses a JSON-array-serialized-as-a-string posts field", () => {
  const input = { posts: JSON.stringify([SAMPLE_LINKEDIN_POST]) };
  const normalized = normalizeGeneratedPostsInput(input) as { posts: unknown };
  assert.deepEqual(normalized.posts, [SAMPLE_LINKEDIN_POST]);
});

test("normalizeGeneratedPostsInput strips markdown code fences before parsing", () => {
  const input = { posts: "```json\n" + JSON.stringify([SAMPLE_LINKEDIN_POST]) + "\n```" };
  const normalized = normalizeGeneratedPostsInput(input) as { posts: unknown };
  assert.deepEqual(normalized.posts, [SAMPLE_LINKEDIN_POST]);
});

test("normalizeGeneratedPostsInput strips a plain (unlabeled) code fence too", () => {
  const input = { posts: "```\n" + JSON.stringify([SAMPLE_LINKEDIN_POST]) + "\n```" };
  const normalized = normalizeGeneratedPostsInput(input) as { posts: unknown };
  assert.deepEqual(normalized.posts, [SAMPLE_LINKEDIN_POST]);
});

test("normalizeGeneratedPostsInput wraps a single post object returned as a JSON string", () => {
  const input = { posts: JSON.stringify(SAMPLE_LINKEDIN_POST) };
  const normalized = normalizeGeneratedPostsInput(input) as { posts: unknown };
  assert.deepEqual(normalized.posts, [SAMPLE_LINKEDIN_POST]);
});

test("normalizeGeneratedPostsInput wraps a single post object returned directly (not a string)", () => {
  const input = { posts: SAMPLE_LINKEDIN_POST };
  const normalized = normalizeGeneratedPostsInput(input) as { posts: unknown };
  assert.deepEqual(normalized.posts, [SAMPLE_LINKEDIN_POST]);
});

test("normalizeGeneratedPostsInput leaves garbage (non-JSON) posts string untouched for zod to reject", () => {
  const input = { posts: "this is not JSON at all {{{" };
  const normalized = normalizeGeneratedPostsInput(input) as { posts: unknown };
  assert.equal(normalized.posts, "this is not JSON at all {{{");
});

test("normalizeGeneratedPostsInput leaves a non-object input untouched", () => {
  assert.equal(normalizeGeneratedPostsInput("plain string" as unknown), "plain string");
  assert.equal(normalizeGeneratedPostsInput(null), null);
});

test("normalizeGeneratedPostsInput leaves posts as-is when the string parses to a non-object scalar", () => {
  const input = { posts: JSON.stringify("just a string value") };
  const normalized = normalizeGeneratedPostsInput(input) as { posts: unknown };
  // JSON.parse("\"just a string value\"") => "just a string value", a
  // plain string, not an object — nothing sensible to wrap, so this is
  // left for the schema to reject with a clear error.
  assert.equal(normalized.posts, input.posts);
});

// Spec P4/P5 LinkedIn generation-context guidance.

test("buildLinkedInGuidance returns nothing with no context", () => {
  assert.equal(buildLinkedInGuidance(undefined), "");
});

test("buildLinkedInGuidance tells the model to rotate away from the most recent hook type", () => {
  const guidance = buildLinkedInGuidance({ lastHookType: "question" });
  assert.match(guidance, /"question"-style hook/);
});

test("buildLinkedInGuidance lists recent opening lines to avoid", () => {
  const guidance = buildLinkedInGuidance({ recentOpeningLines: ["How much does it cost?", "Most remodels stall here."] });
  assert.match(guidance, /How much does it cost\?/);
  assert.match(guidance, /Most remodels stall here\./);
});

test("buildLinkedInGuidance adds homeowner framing only when the article's audience tag is homeowner", () => {
  assert.match(buildLinkedInGuidance({ audienceTag: "homeowner" }), /primary audience is homeowners/);
  assert.doesNotMatch(buildLinkedInGuidance({ audienceTag: "trade" }), /primary audience is homeowners/);
});
