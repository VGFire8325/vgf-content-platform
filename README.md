# VGF Content Distribution Platform

Turns Very Good Fireplaces' Shopify blog articles into reviewed,
platform-specific posts for Pinterest, Facebook, and Instagram (LinkedIn
copy is generated but published manually — see plan for why).

Full architecture, schema rationale, retry/cost/security decisions:
[`docs/PHASE_0_PLAN.md`](./docs/PHASE_0_PLAN.md).

## Status

Phase 1, milestones 1–8 done — Pinterest, Facebook, Instagram, and (as
of this milestone) LinkedIn are all publish-capable end to end. Meta
(Facebook + Instagram) is currently paused by choice, not broken — no
code changes needed to resume it whenever that's revisited. Pinterest
generation is also paused (2026-09-17): it's on Trial API access, which
403s every real pin-creation call, so generated pins were piling up in
Review unpublishable. LinkedIn is the sole active focus until Pinterest
gets Standard/production access. Both pauses are the single
`GENERATION_ENABLED_PLATFORMS` array in `runExtractArticle`
(`app/api/cron/run-jobs/route.ts`) — add a platform back to resume it,
no other code path gates generation.

1. Schema in place (all 11 tables from the plan plus `shopify_connection`, migrations generated and verified).
2. Shopify ingestion + extraction pipeline: a daily poll (`/api/cron/poll-shopify-articles`, `src/lib/platforms/shopify-articles.ts`) rather than a webhook — Shopify has no webhook topic for blog articles on any API surface, see below — with the same content-hash dedup, job queue (`jobs` table with `SKIP LOCKED` claiming), a Vercel Cron runner (`/api/cron/run-jobs`) implementing the §5 retry/backoff policy, and the `extract_article` job (Claude call → structured extraction → `article_extractions`). Shopify's own connection (`/api/oauth/shopify/*`) uses the OAuth authorization code grant, not a static token — Shopify stopped issuing those for Dev Dashboard apps on Jan 1, 2026.
3. Per-platform content generation (`generate_content` job) for all four platforms, plus the discrete claim-grounding pass from §3 that flags any generated claim not backed by the article.
4. Review Queue UI (`/review`) and server actions: approve / approve-all / reject, inline copy edit, free-text instruction box, and per-field "regenerate" buttons — all going through the same in-place-edit rule from §4 (editing an approved/scheduled item reverts it to `in_review` and cancels its pending publish). `/review` is strictly the to-do list — `REVIEW_QUEUE_STATUSES` (`src/lib/review.ts`) is just `in_review`, so an item disappears from it the moment it's approved, not when it publishes. Approved/scheduled items move to a separate `/scheduled` screen (`SCHEDULED_VIEW_STATUSES`) showing what's queued and when, or "waiting for platform connection" for an approved item with nowhere to schedule yet. Published/rejected/failed items don't get a screen at all — `publish_log` is already the history, so `contentItems.status` now actually flips to `published`/`failed` on a terminal publish outcome (a real gap fixed alongside this: `runPublishPost` used to only ever update `publishTargets.status`, so a successfully-published item would have sat in `scheduled` forever).
5. Image compositor: two fixed Pinterest pin templates plus a square Instagram slide template (`src/lib/templates/`) rendered server-side with Satori → resvg (`src/lib/render.ts`), a `render_image` job wired to run automatically after Pinterest/Instagram copy generation, approved-image selection (`src/lib/assets.ts`) that still explicitly refuses to guess — nothing reasonable means the item is flagged `needs_asset` rather than silently picking an unrelated photo or falling back to an AI-generated visual. Selection tries exact tag overlap first (free, instant), then falls back to a Claude call that judges topical/visual fit from the article's title, extraction, and each candidate's tags/notes. That fallback is the common path, not a rare one — Shopify's article tags are a generic content taxonomy (e.g. `"Room & Space"`) that was never going to share a string space with the asset library's vendor/product-type tags, discovered when the first real bulk-imported Pinterest post still came back `needs_asset` despite the library having 108 tagged photos. Owner rule (added with the image-tagging work): only photos tagged `setting = 'installed'` (a fireplace installed in a real room) are ever candidates for Pinterest, Instagram, LinkedIn or blog images; product shots, renders, details, diagrams, `other` and untagged rows never are. There is no last-resort pick either: when no installed photo matches, the item is flagged `needs_asset`. A LinkedIn post then publishes as a plain link card, and a Pinterest pin or Instagram carousel is failed once with a clear reason instead of being published.
6. **Publishing**: OAuth connect flows for Pinterest (`/api/oauth/pinterest/*`), Meta (`/api/oauth/meta/*`, one flow produces both the `facebook` and `instagram` connections since they share a Page token), and LinkedIn (`/api/oauth/linkedin/*`, resolves the connecting account's administered organization the same way Meta resolves its Page), token storage via Supabase Vault (`src/lib/vault.ts`, per §3's decision), Pinterest/Facebook/Instagram/LinkedIn API clients (`src/lib/platforms/`) — Instagram's is the full three-step Graph API container/publish flow for carousels, LinkedIn's targets the Community Management API's Posts endpoint (`POST /rest/posts`, organization-authored) — fixed-schedule spacing (`src/lib/scheduling.ts` — Pinterest capped at 2/day spread 6h apart, Facebook and LinkedIn both ~weekly, all "boring by design" per §1/§4), and the `publish_post` job implementing §5's retry + one-shot auth-renewal policy exactly: one refresh attempt, one retry with the new token, and on failure the connection is marked `expired` and every other pending publish for that platform is paused rather than left to fail one at a time. A `publish_target` still unpublished 24h past its scheduled time stops auto-retrying too, per the same section. Approving a Pinterest, Facebook, LinkedIn, or Instagram item now auto-schedules it if that platform is connected; otherwise it stays `approved` until Brendan connects it. LinkedIn was deferred out of V1's publish path in the original plan (§2/§8 — Community Management API access requires a registered-entity application with no approval guarantee) purely because that approval was pending, not for a technical reason; the client and OAuth flow are now built and ready the moment that approval comes through.
7. **Approve is idempotent**: `approveContentItem`'s status update is gated on the item currently being `in_review` in the same statement, so a double-click or duplicate form submit can't schedule the same item to publish twice — found as a real duplicate Pinterest `publish_target` in production and fixed at the root (see `app/review/actions.ts`).
8. **Auth**: Supabase magic-link sign-in (`/login`, `/auth/callback`), allow-listed to a single `ADMIN_EMAIL`, gating every route via `middleware.ts` except the `/api/cron/*` routes, which authenticate themselves via Vercel Cron's `CRON_SECRET` bearer token instead.
9. **Asset Library** (`/assets`): the library was empty until now, which meant every Pinterest/Instagram item was landing in Review flagged `needs_asset` with nothing to render. Unblocked two ways — a one-time bulk import of all 108 active, in-stock Shopify products with a product photo (`source: 'shopify_product'`, tagged by vendor + product type + a keyword scan of installation style/finish so the existing tag-overlap matching in `src/lib/assets.ts` has something real to match against), and a permanent upload/tag screen (`app/assets/*`) for photos that aren't product shots — installation, lifestyle, etc. Uploads go to the same `content-assets` Storage bucket as rendered images, under a `library/` prefix (`uploadLibraryAsset` in `src/lib/storage.ts`); tags are editable in place per asset, and assets can be deleted. Excluded from the bulk import: archived products, the two non-fireplace vendors (protection plans, shipping insurance), and any product with no featured image.
10. **Ingestion triggers on the publish transition, not the save**: `articles.shopify_published_at` now tracks Shopify's own live/scheduled/draft state (`isArticleLive`/`decideSyncAction` in `src/lib/platforms/shopify-articles.ts`), separate from the content-hash diff. A brand-new article isn't stored at all until it's actually live — it naturally resurfaces on its own once it is, since Shopify bumps `updated_at` the moment an article actually goes live (confirmed directly: a republished article's `updatedAt` and `publishedAt` landed on the same timestamp). An already-known article going from not-live to live now enqueues extraction unconditionally, even with an unchanged body — the real bug this fixes: an article drafted and hash-stored well before its scheduled publish date was silently skipped as "unchanged" the day it actually went live, since content-hash diffing alone can't see a publish-date change. The reverse direction matters too — an already-live article that gets unpublished/rescheduled stops triggering entirely while offline, so `fetchAllArticles` now explicitly requests `published_status=any` rather than trusting Shopify's default, or the "went offline" half of that cycle would go undetected and the eventual republish would look unchanged all over again. **Each article gets its posts once (2026-12-28)**: an edit to an article that already has posts, or taking it offline and back, now only refreshes the stored copy; it no longer pays for a new extraction and new posts (`shouldQueueExtraction`). An article with no posts yet is still picked up by its next edit. To redo one on purpose, `POST /api/articles/[id]/resync`.
11. **Connections & Policy screen** (`/connections`): per-platform connection status with an expiry warning inside 7 days, and a Manual/Trusted/Autonomous toggle backed by `brand_policies` (upserted per platform on save). Only Manual is actually enforced — nothing in the publish pipeline reads `brand_policies.mode` yet, so this stages a policy decision rather than acting on one; the page says so.
12. **LinkedIn, exercised live against production** (first real end-to-end test of any platform integration in this project, not just against docs/fixtures): OAuth handshake, org resolution, and a real organization post all confirmed working against VGF's actual Page — see "LinkedIn Development Tier: corrected assumptions" below for what that run disproved about the docs. Two fixes came out of that test: the `LinkedIn-Version` header had aged out of LinkedIn's support window (`src/lib/platforms/linkedin.ts`, bumped `202506` → `202606` — LinkedIn only supports a rolling ~12 months, this needs periodic attention), and posts had no thumbnail image (LinkedIn's Posts API doesn't scrape the link for one, unlike the old share API) — `createOrganizationPost` now uploads an approved photo through LinkedIn's Images API and sets it as the article's `thumbnail`, using the same asset-library selection as Pinterest/Instagram (`selectLinkedInImageItem` in `app/api/cron/run-jobs/route.ts`) but without any template compositing, since a LinkedIn thumbnail is just the photo itself. Unlike Pinterest/Instagram, a missing or failed image doesn't block the publish — a LinkedIn post is still complete as a plain link card without one.

### LinkedIn Development Tier: corrected assumptions

A live test publish on 2026-08-31 (`/connections`'s "Very Good Fireplaces"
org, real production data, not this dev environment — see below)
disproved two assumptions this codebase had been carrying about
LinkedIn's Community Management API:

- **Development Tier does not block posting to a real (non-test)
  organization Page.** LinkedIn's own docs say Development Tier is for
  building against test pages, with Standard Tier required for
  production use on real Pages. In practice, the OAuth org lookup
  (`listAdministeredOrganizations`) returned VGF's actual Page, and
  `createOrganizationPost` published to it successfully — all still on
  Development Tier (confirmed directly against the Developer Portal's
  product tier badge immediately before the test). Take this as "worked
  for this app today," not as a guarantee the restriction never applies
  — it may be enforced more selectively than the docs suggest, or apply
  to something this test didn't exercise.
- **A refresh_token isn't gated on Standard Tier approval either** — the
  live connection received one while still on Development Tier. See the
  comments in `app/api/oauth/linkedin/callback/route.ts` and
  `app/api/cron/run-jobs/route.ts`'s `attemptRefresh`.

Given that, applying for Standard Tier is less urgent than §8 of the
plan assumed — but this was one successful post at low volume, not a
load test. Development Tier's documented 500-requests/day (app) and
100/day (member) caps, and any other throttling or visibility
limitation LinkedIn applies underneath the write path, haven't been
hit yet and are worth watching for as posting frequency increases.

Not yet built: the Article detail and Publish Log screens.

Verified in four tiers, in order of how real they are:
- No live credentials needed: `npm run typecheck`, `npx next build`, and `npm test` (60 unit tests) all pass.
- **Against a real local Postgres** (`scripts/integration-check.ts`): confirmed the Shopify article sync dedup logic, the cron auth check, the approve → auto-schedule → edit → cancel-pending-publish chain (including that a canceled target's already-enqueued job no-ops cleanly instead of trying to publish), and both `render_image` paths end to end. This caught a real bug earlier (raw-SQL snake_case vs. camelCase in `claimDueJobs`) and this round confirmed the *new* scheduling logic picks the exact right slot (`2026-08-06T14:00:00Z` for the first Pinterest pin approved with nothing else scheduled — matches the spacing rule precisely).
- **Rendering itself** (`scripts/render-sample.ts`, no DB): produces real PNGs from both templates, verified by magic bytes/size and by looking at the output — caught a `ReferenceError: React is not defined` outside Next's JSX runtime and a webpack build failure on `@resvg/resvg-js`'s native binary (fixed via `serverExternalPackages`).
- **What could not be verified here, and why**: the outbound proxy in this environment explicitly blocks `api.pinterest.com`, `graph.facebook.com`, `*.myshopify.com`, and `linkedin.com`/`api.linkedin.com` (confirmed directly — `curl` to any of them fails the CONNECT tunnel with a 403), so none of the actual Pinterest/Meta/Shopify HTTP calls have been made from this environment, and neither had LinkedIn's until production did it directly — the OAuth handshake, org resolution, and a real post all succeeded against VGF's live Page from the deployed app (see "LinkedIn Development Tier: corrected assumptions" above), which is also how the stale `LinkedIn-Version` bug and the missing-thumbnail gap were actually caught. Pinterest/Meta/Shopify's clients remain built against each platform's stable, documented contract only, and the error-classification logic (`src/lib/platforms/errors.ts`) is unit-tested against realistic fixtures instead of a live response for those three. Supabase Vault is a Supabase-platform extension unavailable in a plain local Postgres, so `src/lib/vault.ts` is typecheck-verified only. Supabase Auth (magic-link) likewise needs a real Supabase project — `middleware.ts` and the login/callback routes are typecheck- and build-verified only. All of the above need Brendan's real Pinterest/Meta/Shopify apps and Supabase project to exercise for real — flagging this plainly rather than overstating what a green test suite proves here.

### Re-running the integration check

```bash
# once, in any environment with apt/postgres available:
apt-get install -y postgresql && service postgresql start
su postgres -c "psql -c \"ALTER USER postgres PASSWORD 'postgres';\""
su postgres -c "createdb vgf_test"

DATABASE_URL="postgresql://postgres:postgres@localhost:5432/vgf_test" npx drizzle-kit push

DATABASE_URL="postgresql://postgres:postgres@localhost:5432/vgf_test" \
CRON_SECRET="test-cron-secret" \
SHOPIFY_SHOP_DOMAIN="verygoodfireplaces.com" \
ANTHROPIC_API_KEY="<real-or-invalid-key>" \
npx tsx scripts/integration-check.ts
```

A real `ANTHROPIC_API_KEY` will additionally exercise `extract_article`
end to end; an invalid one still verifies everything except the actual
model call (it'll fail with a clean 401, not a crash).

To check the image templates without any of the above:
`npx tsx scripts/render-sample.ts` — no DB, no credentials, writes two
sample PNGs (one per template) so you can look at them directly.

## Order fulfillment helper (`/review/orders`)

The manufacturer is emailed when an order is **placed**, before the card
is charged (it's only authorized at that point). The manufacturer's
reply goes to Brendan and confirms stock (often with a sales order or
freight quote), and only then does he charge the card in Shopify, or
email the customer about a backorder. This helper emails each supplier
automatically from the Very Good Fireplaces address (see "Automatic
supplier emails" below; **test mode by default**, which sends everything
to Brendan only), tracks sent → stock confirmed → charged → shipped, and
emails Brendan when something stalls. It never charges, refunds or
cancels anything and never emails a customer. No AI calls anywhere in
this path.

Statuses: `draft_ready` → `sent` → `stock_confirmed` → `charged` →
`shipped` is the normal flow; `needs_attention` (a vendor matched no
supplier) and `cancelled` are the exceptions (`new` exists only for a
moment while an order is being stored).

How it fits together:

- Three Shopify webhooks, all HMAC-verified (`src/lib/orders/shopify-webhook.ts`)
  through one shared handler (`src/lib/orders/webhook-handler.ts`):
  - `POST /api/webhooks/shopify/orders-create` (the main trigger) stores
    the order, maps each line item to an active supplier by the Shopify
    product `vendor` (`suppliers.vendor_names`, case-insensitive), sends
    one email per supplier, and emails Brendan what happened, e.g.
    "Order #1234 placed: emailed to Modern Flames (card not charged yet)",
    "… placed: TEST supplier email for Modern Flames sent to you only …",
    or "… placed: needs attention …" (portal supplier, unmatched vendor,
    or a failed send).
  - `POST /api/webhooks/shopify/orders-paid` records `paid_at`, Shopify's
    `financial_status`, and the charged flag.
  - `POST /api/webhooks/shopify/orders-cancelled` sets status `cancelled`,
    resolves the order's open alerts, and emails Brendan a short note
    saying whether the New Order email had already gone out (so he knows
    to tell the manufacturer).

  Every Shopify order webhook carries the whole order, so whichever one
  arrives first stores it; the unique `orders.shopify_order_id` makes
  retries and late arrivals no-ops (one row, one "placed" email). If
  `orders/paid` arrives first, the "placed" email says "(card already
  charged)" instead. Add-ons that don't ship (Extend protection plans,
  Route insurance) are skipped, and an order made up only of those isn't
  stored at all. Payment fields are stripped before the payload is stored.
- `/review/orders` shows one draft per supplier (an order with items from
  two suppliers gets two drafts), in Brendan's existing format, plus a
  "Card charged / Card not charged yet" badge. Touchstone (portal) gets a
  copy-ready details block instead of a mailto link. Controls: freight
  checkbox, Mark Sent / Undo, Mark stock confirmed, the manufacturer's
  reply (free text: lead time, freight quote, substitutions) with a
  "Needs my approval" flag, tracking number, and "assign supplier" for
  unmatched vendors.
- `GET /api/cron/order-check` (hourly, **not scheduled yet**, see below)
  checks one thing, with its own alert in the shared `alerts` table
  (`src/lib/alerts.ts`) and one email per alert:
  - **urgent** `order_unsent_<n>`: placed more than 24 hours ago (clock
    starts at Shopify's creation time) and the New Order email isn't
    marked sent. Email subject starts `[URGENT]`. Resolves when sent or
    cancelled.

  The threshold is a named constant in `src/lib/orders/status.ts`.
- Suppliers are seeded by migration `0007_order_fulfillment.sql`; edit
  greeting, wording, notes and vendor names in the `suppliers` table.

### Automatic supplier emails

`src/lib/orders/supplier-email.ts` (who gets what, and the email text),
`dispatchSupplierEmails` in `src/lib/orders/service.ts` (claim, send,
record), and `sendSupplierEmail` in `src/lib/email.ts` (the Resend call,
a separate code path from `sendNotificationEmail`, which still only
emails Brendan from `ORDER_NOTIFY_FROM`).

- **One email per supplier** per order, plain text: the supplier's
  greeting, the items (name, SKU, quantity), the ship-to block (name,
  company, address, phone, the customer's email for the carrier), the
  Shopify order number as our PO, the asks (confirm stock, lead time if
  not, freight quote and tracking), then `suppliers.draft_instructions`
  if any (Sustainable Hearth's shipping-on-invoice line). No prices, no
  payment details. From `SUPPLIER_EMAIL_FROM`, Reply-To
  `SUPPLIER_EMAIL_REPLY_TO`, BCC `SUPPLIER_EMAIL_BCC`.
- **Test mode** (`SUPPLIER_EMAIL_MODE` unset or anything but `live`):
  every supplier email goes to `ORDER_NOTIFY_TO` only, subject prefixed
  `[TEST - would go to <supplier address>]`, no BCC. The supplier is not
  told, so the order is **not** marked sent: Brendan still sends it by
  hand from `/review/orders` as before.
- **Live mode** (`SUPPLIER_EMAIL_MODE=live`): to the supplier's
  `order_email` only. A successful send marks that supplier's items sent;
  the order becomes `sent` once every item is.
- **Never sent twice.** Inserting the `(order, supplier)` row in
  `supplier_emails` is an atomic claim (unique index), so Shopify retries,
  duplicate or concurrent deliveries, and the hourly check can't send a
  second copy. A send Resend definitely rejected is released for a retry
  (up to 5 attempts) and alerted; an uncertain one (network error, 5xx)
  is retried after 10 minutes with the same Resend `Idempotency-Key`,
  only within 23 hours, so Resend drops a duplicate.
- **Not emailed, alert to Brendan instead** (`alerts` table +
  his email): Touchstone (`method = 'portal'`: "Place order #N in the
  Touchstone dealer portal"), a vendor matching no supplier ("Unmatched
  vendor X on order #N"), and a vendor matching an inactive supplier
  (Evolution Fires, `suppliers.active = false`), treated as unmatched.
  These still need Brendan's Mark Sent; the alert resolves once every
  item is sent or the order is cancelled.
- **Litedeer** (`suppliers.ordered_before = false`) is emailed normally;
  Brendan's email adds "This is the first order to …". Modern Flames has
  no special handling.
- **Only new orders.** Migration 0009 sets `orders.auto_supplier_email =
  false` on every existing order, so turning this on can't email a
  supplier about an order Brendan already handled. Cancelled orders are
  never emailed. Test-mode emails are recorded too, so switching to live
  never re-sends an order that was already test-emailed.
- `supplier_emails` is the log: mode, recipients, subject, Resend
  message id, sent time, error, attempts.

#### Going live (Brendan)

1. Apply `drizzle/0009_supplier_email.sql` (below) and add the Vercel
   env vars in the table below, with `SUPPLIER_EMAIL_MODE=test`.
   Redeploy.
2. Place a test order (or Shopify's **Send test notification** on the
   Order creation webhook). Check that the one test email reaches you,
   reads right, and nothing else was sent: `select * from
   supplier_emails order by first_claimed_at desc;`.
3. When happy, set `SUPPLIER_EMAIL_MODE=live` in Vercel (Production) and
   redeploy. To stop at any time, set it back to `test` (or delete it)
   and redeploy.

### Applying the migration

Run `drizzle/0007_order_fulfillment.sql` against Supabase (SQL editor,
or `psql "$DATABASE_URL_DIRECT" -f drizzle/0007_order_fulfillment.sql`).
`npm run db:push` alone creates the tables but **not** the supplier seed
rows or row-level security, since those are hand-written SQL in that file.
The seed uses `ON CONFLICT DO NOTHING`, so re-running it is safe.

**Already applied to production** (2026-10-12, through the Supabase
connector; Supabase records it as `0007_order_fulfillment`). Don't run
it again: its two `CREATE TYPE` statements aren't `IF NOT EXISTS` and
would fail. See "Database migrations" below for how applied migrations
are tracked.

`drizzle/0009_supplier_email.sql` (automatic supplier emails) is
additive and re-runnable: the `supplier_emails` table (RLS on),
`orders.auto_supplier_email` (false for every existing order),
`suppliers.active` (Evolution Fires set false) and
`suppliers.ordered_before` (Litedeer set false). **Not applied to
production yet**; it must be applied before the code that uses it is
deployed.

### Environment variables (Vercel)

| Variable | What |
|---|---|
| `RESEND_API_KEY` | [Resend](https://resend.com) API key (free tier: 3,000 emails/month, 100/day). |
| `ORDER_NOTIFY_TO` | Brendan's address for notifications (comma-separate for more than one). |
| `ORDER_NOTIFY_FROM` | Sender, e.g. `VGF Orders <orders@verygoodfireplaces.com>` (needs the domain verified in Resend), or `onboarding@resend.dev` to start (Resend only delivers that to the Resend account owner's own email). |
| `SUPPLIER_EMAIL_FROM` | Sender for supplier order emails: `Very Good Fireplaces <orders@verygoodfireplaces.com>` (domain verified in Resend). |
| `SUPPLIER_EMAIL_REPLY_TO` | Where suppliers' replies go: `Brendan@verygoodfireplaces.com`. |
| `SUPPLIER_EMAIL_BCC` | Copy of every live supplier email: `Brendan@verygoodfireplaces.com`. Optional. |
| `SUPPLIER_EMAIL_MODE` | `test` (default if unset: every supplier email goes to `ORDER_NOTIFY_TO` only) or `live` (real suppliers). |
| `SHOPIFY_WEBHOOK_SECRET` | The signing key shown in Shopify admin under Settings → Notifications → Webhooks. One key signs all three admin-created webhooks below. |
| `SHOPIFY_CLIENT_SECRET`, `APP_BASE_URL`, `CRON_SECRET`, `DATABASE_URL` | Already set for the rest of the app; also used here. |

### Registering the webhooks (Brendan, in Shopify admin)

This app's Shopify credentials only have the `read_content` scope, which
can't subscribe to order webhooks, so the simplest path is admin-created
webhooks (no app changes). Create **three**, all Format **JSON** and the
latest stable API version:

| Shopify event | URL |
|---|---|
| **Order creation** | `https://vgf-content-platform.vercel.app/api/webhooks/shopify/orders-create` |
| **Order payment** | `https://vgf-content-platform.vercel.app/api/webhooks/shopify/orders-paid` |
| **Order cancellation** | `https://vgf-content-platform.vercel.app/api/webhooks/shopify/orders-cancelled` |

1. Shopify admin → **Settings → Notifications → Webhooks** → **Create
   webhook**, once per row above.
2. The page shows one signing key for all of them ("Your webhooks will be
   signed with …"). The same key signs all three, so set it once in
   Vercel as `SHOPIFY_WEBHOOK_SECRET`, then redeploy.
3. Click **Send test notification** on the Order creation webhook.
   Shopify sends a sample order, which creates a test order on
   `/review/orders` and a "placed" email. Delete it afterwards with
   `delete from orders where shopify_order_id = '<the test id>';`
   (its items cascade).

If that Webhooks section isn't available, use the app instead: add
`read_orders` to `scopes` and one `[[webhooks.subscriptions]]` entry per
topic (`orders/create`, `orders/paid`, `orders/cancelled`, each with its
`uri` from the table) in `shopify.app.toml`, run `shopify app deploy`,
then reconnect via `/api/oauth/shopify/start` to grant the new scope. App
webhooks are signed with `SHOPIFY_CLIENT_SECRET`, which the routes already
accept.

### Turning on the hourly order check

Once the env vars above are set, add this to `vercel.json`'s `crons`
(it's deliberately not there yet), alongside the existing entries:

```json
{ "path": "/api/cron/order-check", "schedule": "0 * * * *" }
```

To check it by hand first:
`curl -H "Authorization: Bearer $CRON_SECRET" https://vgf-content-platform.vercel.app/api/cron/order-check`.

It is also the safety net for automatic supplier emails: it re-dispatches
orders from the last 23 hours whose supplier email didn't finish (the
webhook request died, or Resend failed), through the same idempotent
claim, so it can never send a second copy. The webhook doesn't depend on
it: Shopify retries a failed delivery, and each retry re-runs the same
dispatch.

### Tests

`npm test` runs the unit tests (signature checks, per-route topic
handling, retry handling, supplier mapping, exact draft format, status
flow, 24h rule, supplier email grouping, content, test-mode
redirect and recipient guards). The database tests (idempotency against
the real unique constraint, create/paid in either order, cancellation
resolving alerts, multi-supplier splitting, the 24-hour alert opening,
emailing once, and resolving; and for supplier emails: exactly one send
across webhook retries and concurrent deliveries, failed and uncertain
sends, test mode, portal / unmatched / inactive / first-order paths)
need a throwaway Postgres and are skipped without one:

```bash
apt-get install -y postgresql && service postgresql start
su postgres -c "psql -c \"ALTER USER postgres PASSWORD 'postgres';\""
su postgres -c "createdb vgf_orders_test"
ORDERS_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/vgf_orders_test" npm test
```

The test applies the real `drizzle/` migrations itself and truncates the
order tables between tests. Never point it at the Supabase database.

### Not built yet (hooks left in place)

## Social-performance results ingest

`app/api/post-stats/pending` (GET) and `app/api/post-stats` (POST) let a
separate Chrome-based capture routine read which published Pinterest/
LinkedIn posts need fresh analytics and write the numbers back, for the
monthly social-performance review. Both authenticate with a bearer
`STATS_INGEST_TOKEN` (set in Vercel's env vars, generate with `openssl
rand -hex 32`) — not a browser session, so `middleware.ts` exempts
`/api/post-stats/*` the same way it already exempts `/api/cron/*`.

`npm test` runs the validation/auth unit tests unconditionally. The
upsert/idempotency/pending-window tests need a throwaway Postgres and
are skipped without one, same pattern as the order-fulfillment tests
above:

```bash
su postgres -c "createdb vgf_poststats_test"
POST_STATS_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/vgf_poststats_test" npm test
```

Reading stock confirmation and tracking from the manufacturer's reply
automatically, pushing tracking to Shopify, and the remaining exceptions
(carrier can't reach the customer, out of stock). Today these are the
manual buttons and the free-text reply field; cancellations already
arrive by webhook. See the comment at the top of
`app/review/orders/actions.ts` for where each one plugs in.

## Adding or tagging images after new products

`asset_library` holds every Shopify image the bots may pick from, plus
per-image tags that say what the photo actually shows (migration 0008):
`setting` (`installed`, `product_only`, `render`, `detail`, `diagram`,
`other`), `room`, `mounting`, `brand`, `product_name`, `style`,
`colors`, `quality` (1–5), `width_px`, `height_px`, `featured_ok`,
`alt_text`, `confidence` and `tagged_at`. Allowed values live in
`src/db/asset-vocab.ts` and are enforced by CHECK constraints. Only
`setting = 'installed'` photos show a fireplace in a real room;
`featured_ok` can only be true for installed photos with quality 4+ that
are at least 800px wide.

After adding products in Shopify, run:

```bash
DATABASE_URL=... npm run images:sync -- --dry-run   # see what's new, write nothing
DATABASE_URL=... npm run images:sync                # add the new images
```

It pulls every image of every active, in-stock fireplace product (all
media, not only the featured image), collection images, blog article
images and Shopify Files that look like site photography (logos,
banners, screenshots, dimension drawings and AI-generated images are
skipped). It dedupes by Shopify image id and by URL, inserts only new
rows, and never deletes or rewrites existing ones. At the end it lists
every row with no `tagged_at` yet and writes the full list to
`$TMPDIR/vgf-image-tagging-queue.json`. Hand that list to Claude to tag
just those images by eye. Nothing runs on a schedule.

The script reads products, collections, articles and Files through the
app's own Shopify token, which needs `read_products`, `read_files` and
`read_content`. The app only had `read_content` when this was written:
if the script stops with a missing-scope error, add the scopes to
`[access_scopes]` in `shopify.app.toml` and `SHOPIFY_SCOPES` in
`src/lib/platforms/shopify.ts`, run `shopify app deploy`, then reconnect
via `/api/oauth/shopify/start`.

Example query for the blog writer (installed, featured-quality photos
for one room):

```sql
select file_url, alt_text, brand, product_name, width_px, height_px
from public.asset_library
where setting = 'installed' and featured_ok and room = 'bedroom'
order by quality desc, width_px desc;
```

`/assets` has read-only Setting and Room filters (including "not tagged
yet") for reviewing the tags.

## Database migrations

Production does not use `drizzle-kit migrate`: there is no
`drizzle.__drizzle_migrations` table in the Supabase database. Each
`drizzle/NNNN_*.sql` file is applied once, by hand, through the Supabase
connector's `apply_migration` (recorded in
`supabase_migrations.schema_migrations`) or the SQL editor. Nothing in
the build, the crons or the npm scripts runs migrations automatically.
The only `migrate()` call is in `src/lib/orders/orders-db.test.ts`,
against a throwaway local database. `npm run db:push` diffs
`src/db/schema.ts` against the live schema rather than replaying files,
so it won't re-run old migrations either. Never point
`drizzle-kit migrate` at production: with no tracking table it would
start again from 0000 (it runs in one transaction, so it would fail and
roll back on the first `CREATE TYPE`).

## Stack

Next.js (App Router) + Drizzle ORM + Supabase Postgres, per §3 of the plan.

## Setup

```bash
npm install
cp .env.example .env.local   # fill in real values — see below
npm run db:push              # applies the schema to your Supabase Postgres
npm run dev
```

### What has to exist before this runs against real data

These are the vendor accounts and platform-side setup only Brendan can
do (§7 / "What Brendan Must Do" in the plan) — none of it can be created
via API from this session:

- A Supabase project (for `DATABASE_URL` / `SUPABASE_*`).
- A Vercel project (Pro plan, for cron + hosting).
- A **Shopify custom app**, created in the [Dev Dashboard](https://dev.shopify.com/dashboard)
  (not the old Settings → Apps → Develop apps flow — Shopify stopped
  issuing a static Admin API token from the admin for new apps as of
  Jan 1, 2026). Note the app's Client ID/Secret for `SHOPIFY_CLIENT_ID` /
  `SHOPIFY_CLIENT_SECRET`. `SHOPIFY_MYSHOPIFY_DOMAIN` is the store's real
  `*.myshopify.com` admin domain (not the custom domain). This app
  runs the standard OAuth authorization code grant itself to get its
  token (`/api/oauth/shopify/start` on the home page) — the simpler
  client_credentials grant doesn't work here, since it's restricted to
  dev stores / stores in the app's own Shopify Organization and fails
  with `shop_not_permitted` against a real paid store. Shopify does not
  expose an API to create a new app with its own credentials — this
  step requires a few minutes in the Dev Dashboard regardless of what
  access this project already has.

  App config (Admin API scope, application URL, OAuth redirect URL) is
  declared as code in [`shopify.app.toml`](./shopify.app.toml) rather
  than clicked through the dashboard, so it stays in the same repo and
  under version control. `client_id` is filled in with the app's real
  value already:
  ```bash
  shopify auth login
  shopify app deploy
  ```
  This requires an interactive browser login to the Partner/Dev
  Dashboard account that owns the app, and a real Node/Shopify CLI
  install — this environment's outbound network is blocked from
  reaching `accounts.shopify.com` entirely (confirmed directly, same
  restriction as the platform hosts below), so both `auth login` and
  `app deploy` have to run from a real machine, not this session. Since
  Shopify validates and creates an app version atomically, a bad field
  anywhere in the file (an earlier draft of this one had an invalid
  webhook topic — see below) fails the whole deploy, not just that
  piece — re-run `shopify app deploy` after any `shopify.app.toml`
  change until it succeeds cleanly.

  **Article ingestion polls instead of using a webhook.** Shopify has no
  webhook topic for blog articles at all, on either API surface: the
  `WebhookSubscriptionTopic` GraphQL enum that config-as-code validates
  against has no `ARTICLES_*`/`BLOGS_*` entry, the Shopify admin's
  Notifications → Webhooks dropdown doesn't offer "Article
  creation"/"Article update" either, and the classic REST
  `POST /admin/api/2026-04/webhooks.json` endpoint rejects
  `articles/create`/`articles/update` outright with "Invalid topic
  specified" — confirmed directly against all three, not just the
  GraphQL side. So `/api/cron/poll-shopify-articles`
  (`src/lib/platforms/shopify-articles.ts`) polls the blog named by
  `SHOPIFY_BLOG_HANDLE` once daily (`vercel.json`, 16:00 UTC) once
  Shopify is connected via `/api/oauth/shopify/start`, diffing each
  article's content hash the same way a webhook receiver would have.
  Nothing to register — it just needs the cron schedule deployed and a
  live Shopify connection.
- Pinterest and Meta developer apps (§8 of the plan covers what each
  requires and current approval friction), each with their OAuth redirect
  URI registered as `${APP_BASE_URL}/api/oauth/pinterest/callback` and
  `${APP_BASE_URL}/api/oauth/meta/callback` respectively — then connect
  from the home page (`/`) once the app is deployed and those env vars
  are set. Meta is currently paused (not actively being worked on), so
  this can wait.
- A LinkedIn Developer app with **Community Management API** access —
  per §8, this requires VGF to apply as a registered legal entity
  (verified business email, organization details, a super-admin of the
  LinkedIn Page verifying the application, then a screencast-based
  review), with no approval guarantee. OAuth redirect URI is
  `${APP_BASE_URL}/api/oauth/linkedin/callback` — register that exactly
  when creating the app, then connect from the home page once
  `LINKEDIN_CLIENT_ID`/`LINKEDIN_CLIENT_SECRET` are set. The client and
  OAuth flow (`src/lib/platforms/linkedin.ts`, `/api/oauth/linkedin/*`)
  are built and ready; nothing here is blocked on code, only on approval.
- An Anthropic API key.
- A public Supabase Storage bucket named `content-assets` (created once
  in the Supabase dashboard) for rendered pin images.
- Product photos are seeded via the one-time bulk import (see above);
  anything else — installation/lifestyle shots — goes in through
  `/assets`, tagged so it overlaps the tags on the articles it should
  illustrate. Without at least one tag match, `render_image`
  intentionally leaves a pin flagged `needs_asset` instead of guessing.

The read-only Shopify access already available to this session (via the
Shopify MCP connector) was used to confirm the store's blog structure
and available API scopes while building this milestone, but it's a
session-scoped connector credential, not a substitute for the app's own
production Shopify access token above.
