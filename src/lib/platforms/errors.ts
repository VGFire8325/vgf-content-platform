// Error classification for the retry/auth-renewal policy in
// docs/PHASE_0_PLAN.md §5. Pinterest's v5 API returns the auth-relevant
// HTTP status (401/403) directly. Meta's Graph API does not: most
// errors — including invalid/expired tokens — come back as HTTP 400
// with an `error.type`/`error.code` in the body, so status code alone
// is not a reliable signal there. This has not been verified against a
// live call in this environment (the outbound proxy blocks
// api.pinterest.com and graph.facebook.com by policy); the shapes below
// follow each platform's stable, documented error contract, and the
// classification is unit-tested against realistic fixtures instead.

export class PlatformAuthError extends Error {}
export class PlatformValidationError extends Error {}

// `context` (method + path, e.g. "POST /boards") is optional and purely
// cosmetic — added so a stored job/publish-target error actually says
// which call failed instead of just Pinterest's generic message (the
// real gap hit diagnosing the first live pin attempt on Standard
// access: "You are not permitted to access that resource" alone didn't
// say whether that was listing boards, creating one, or creating the
// pin). Omit it and behavior is identical to before.
// Pinterest's numeric error code (e.g. 96 = board name too long), when
// known, is attached to the thrown Error as `pinterestCode` so a caller
// that needs to branch on a specific code (findOrCreateBoard's code-96
// retry) can check a property instead of parsing the `[pinterest code
// N]` suffix out of the message string.
export type PinterestClassifiedError = Error & { pinterestCode?: number };

export function classifyPinterestError(status: number, body: unknown, context?: string): PinterestClassifiedError {
  const base = extractMessage(body) ?? `Pinterest API error (HTTP ${status})`;
  // Pinterest's own numeric error code (e.g. 29 = "not permitted") is
  // only surfaced alongside `context` — bare classifyPinterestError
  // calls (unit tests, any caller not passing context) keep the exact
  // message text they always have.
  const code = context ? extractCode(body) : undefined;
  const withCode = code !== undefined ? `${base} [pinterest code ${code}]` : base;
  const message = context ? `${context}: ${withCode}` : base;
  const err: PinterestClassifiedError =
    status === 401 || status === 403
      ? new PlatformAuthError(message)
      : status === 400 || status === 422
        ? new PlatformValidationError(message)
        : new Error(message); // 5xx/429/network — retryable per §5
  if (code !== undefined) {
    err.pinterestCode = code;
  }
  return err;
}

// Meta Graph API OAuth error codes worth treating as "needs reconnect"
// rather than "bad request." 190 = invalid/expired access token; 102 =
// session key issue; 200s = permission-related.
const META_OAUTH_ERROR_CODES = new Set([190, 102]);

export function classifyMetaError(status: number, body: unknown): Error {
  const error = (body as { error?: { message?: string; type?: string; code?: number } } | null)?.error;
  const message = error?.message ?? `Meta Graph API error (HTTP ${status})`;

  if (status === 401 || status === 403) {
    return new PlatformAuthError(message);
  }
  if (error?.type === "OAuthException" || (error?.code !== undefined && META_OAUTH_ERROR_CODES.has(error.code))) {
    return new PlatformAuthError(message);
  }
  if (status === 400 || status === 422) {
    return new PlatformValidationError(message);
  }
  return new Error(message); // 5xx/429/network — retryable per §5
}

// LinkedIn's REST API returns the auth-relevant HTTP status (401/403)
// directly, same as Pinterest — no Meta-style buried-in-400 quirk here.
// Confirmed live (2026-12-07, diagnosing every LinkedIn post-stats
// capture failing): a 400 body looks like
// { message: "Invalid param...", errorDetails: { inputErrors: [{
// input: { inputPath: { fieldPath: "shares[0]" } }, code:
// "QUERY_PARAM_NOT_ALLOWED" }] }, status: 400 } — `message` alone
// ("Invalid param. Please see errorDetails for more information.") is
// useless on its own; errorDetails is where the actual field/reason
// lives, so it's attached to the thrown error (same pattern as
// Pinterest's `pinterestCode` above) for a caller that wants to log or
// inspect it, never swallowed.
export type LinkedInClassifiedError = Error & { errorDetails?: unknown };

function extractErrorDetails(body: unknown): unknown {
  if (body && typeof body === "object" && "errorDetails" in body) {
    return (body as { errorDetails: unknown }).errorDetails;
  }
  return undefined;
}

export function classifyLinkedInError(status: number, body: unknown): LinkedInClassifiedError {
  const message = extractMessage(body) ?? `LinkedIn API error (HTTP ${status})`;
  const errorDetails = extractErrorDetails(body);
  const err: LinkedInClassifiedError =
    status === 401 || status === 403
      ? new PlatformAuthError(message)
      : status === 400 || status === 422
        ? new PlatformValidationError(message)
        : new Error(message); // 5xx/429/network — retryable per §5
  if (errorDetails !== undefined) {
    err.errorDetails = errorDetails;
  }
  return err;
}

function extractMessage(body: unknown): string | undefined {
  if (body && typeof body === "object" && "message" in body && typeof (body as { message: unknown }).message === "string") {
    return (body as { message: string }).message;
  }
  return undefined;
}

function extractCode(body: unknown): number | undefined {
  if (body && typeof body === "object" && "code" in body && typeof (body as { code: unknown }).code === "number") {
    return (body as { code: number }).code;
  }
  return undefined;
}
