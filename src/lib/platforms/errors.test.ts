import { test } from "node:test";
import assert from "node:assert/strict";
import { LinkedInShareNotFoundError, PlatformAuthError, PlatformValidationError, classifyLinkedInError, classifyMetaError, classifyPinterestError } from "./errors";

test("Pinterest 401 classifies as an auth error", () => {
  const err = classifyPinterestError(401, { code: 40, message: "Invalid token" });
  assert.ok(err instanceof PlatformAuthError);
  assert.equal(err.message, "Invalid token");
});

test("Pinterest 403 classifies as an auth error", () => {
  const err = classifyPinterestError(403, { message: "Forbidden" });
  assert.ok(err instanceof PlatformAuthError);
});

test("Pinterest 400 classifies as a validation error, not auth", () => {
  const err = classifyPinterestError(400, { message: "board_id is required" });
  assert.ok(err instanceof PlatformValidationError);
});

test("Pinterest 500 classifies as a plain (retryable) error", () => {
  const err = classifyPinterestError(500, { message: "Internal error" });
  assert.ok(!(err instanceof PlatformAuthError));
  assert.ok(!(err instanceof PlatformValidationError));
});

test("Pinterest error with context prefixes the message with the failing call", () => {
  const err = classifyPinterestError(403, { code: 29, message: "You are not permitted to access that resource." }, "POST /boards");
  assert.equal(err.message, "POST /boards: You are not permitted to access that resource. [pinterest code 29]");
});

test("Pinterest error without context stays exactly as before (no code, no prefix)", () => {
  const err = classifyPinterestError(403, { code: 29, message: "You are not permitted to access that resource." });
  assert.equal(err.message, "You are not permitted to access that resource.");
});

test("Pinterest error with context attaches a structured pinterestCode property", () => {
  const err = classifyPinterestError(400, { code: 96, message: "Name should be less than 50 characters" }, "POST /boards");
  assert.equal(err.pinterestCode, 96);
  assert.ok(err instanceof PlatformValidationError);
});

test("Pinterest error without context leaves pinterestCode undefined", () => {
  const err = classifyPinterestError(400, { code: 96, message: "Name should be less than 50 characters" });
  assert.equal(err.pinterestCode, undefined);
});

test("Meta invalid-token error (HTTP 400, OAuthException) classifies as auth, not validation", () => {
  // This is the documented Graph API quirk: token errors come back as
  // HTTP 400, not 401 — status code alone would misclassify this as a
  // permanent validation failure instead of "needs reconnect."
  const err = classifyMetaError(400, {
    error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190 },
  });
  assert.ok(err instanceof PlatformAuthError, "OAuthException must classify as an auth error despite HTTP 400");
});

test("Meta HTTP 401 classifies as an auth error even without a recognized error code", () => {
  const err = classifyMetaError(401, { error: { message: "Unauthorized", type: "OAuthException" } });
  assert.ok(err instanceof PlatformAuthError);
});

test("Meta a genuine validation error (HTTP 400, not OAuthException) classifies as validation", () => {
  const err = classifyMetaError(400, {
    error: { message: "Missing required parameter: message", type: "GraphMethodException", code: 100 },
  });
  assert.ok(err instanceof PlatformValidationError);
  assert.ok(!(err instanceof PlatformAuthError));
});

test("Meta 500 classifies as a plain (retryable) error", () => {
  const err = classifyMetaError(500, { error: { message: "Internal error", type: "Exception" } });
  assert.ok(!(err instanceof PlatformAuthError));
  assert.ok(!(err instanceof PlatformValidationError));
});

test("LinkedIn 401 classifies as an auth error", () => {
  const err = classifyLinkedInError(401, { message: "Invalid access token" });
  assert.ok(err instanceof PlatformAuthError);
  assert.equal(err.message, "Invalid access token");
});

test("LinkedIn 403 classifies as an auth error", () => {
  const err = classifyLinkedInError(403, { message: "Not enough permissions" });
  assert.ok(err instanceof PlatformAuthError);
});

test("LinkedIn 400 classifies as a validation error, not auth", () => {
  const err = classifyLinkedInError(400, { message: "commentary is required" });
  assert.ok(err instanceof PlatformValidationError);
});

test("LinkedIn 500 classifies as a plain (retryable) error", () => {
  const err = classifyLinkedInError(500, { message: "Internal error" });
  assert.ok(!(err instanceof PlatformAuthError));
  assert.ok(!(err instanceof PlatformValidationError));
});

// Confirmed live (2026-12-10) against the 6 production posts whose
// shares LinkedIn can no longer find at all.
test("LinkedIn's 'Unable to get activityIds' 400 classifies as LinkedInShareNotFoundError, a permanent failure", () => {
  const err = classifyLinkedInError(400, {
    message:
      "Unable to get activityIds from any of the given shares. Either the shares/ugcPosts do not have corresponding activities or the organizational entity did not post them. request contained organizationalEntity: urn:li:organization:74542310, shareUrns: [urn:li:share:7500334108640706561] , ugcPostUrns: []",
    status: 400,
  });
  assert.ok(err instanceof LinkedInShareNotFoundError);
  assert.ok(err instanceof PlatformValidationError, "still IS-A validation error for any existing instanceof check");
});

test("a different LinkedIn 400 (a real request bug, not a gone share) stays a plain PlatformValidationError", () => {
  const err = classifyLinkedInError(400, { message: "commentary is required" });
  assert.ok(!(err instanceof LinkedInShareNotFoundError));
  assert.ok(err instanceof PlatformValidationError);
});

test("LinkedIn 403 for a share-related call never classifies as LinkedInShareNotFoundError even if the message happens to mention shares", () => {
  const err = classifyLinkedInError(403, { message: "Not enough permissions to view shares for this organization" });
  assert.ok(err instanceof PlatformAuthError);
  assert.ok(!(err instanceof LinkedInShareNotFoundError), "401/403 must keep retrying, never get classified as permanent");
});
