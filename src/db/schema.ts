import {
  pgTable,
  pgEnum,
  uuid,
  text,
  timestamp,
  date,
  integer,
  jsonb,
  boolean,
  uniqueIndex,
  index,
  check,
  smallint,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { ASSET_CONFIDENCES, ASSET_MOUNTINGS, ASSET_ROOMS, ASSET_SETTINGS } from "./asset-vocab";

// Enums — see docs/PHASE_0_PLAN.md §4 for the schema this implements.

export const platformEnum = pgEnum("platform", [
  "pinterest",
  "linkedin",
  "facebook",
  "instagram",
]);

export const contentTypeEnum = pgEnum("content_type", [
  "pinterest_pin",
  "linkedin_post",
  "fb_post",
  "ig_carousel",
]);

export const contentItemStatusEnum = pgEnum("content_item_status", [
  "draft",
  "in_review",
  "approved",
  "scheduled",
  "published",
  "rejected",
  "failed",
]);

export const assetSourceTypeEnum = pgEnum("asset_source_type", [
  "asset_library",
  "rendered_template",
]);

export const librarySourceEnum = pgEnum("library_source", [
  "shopify_product",
  "manual_upload",
]);

export const publishTargetStatusEnum = pgEnum("publish_target_status", [
  "scheduled",
  "publishing",
  "published",
  "failed_retrying",
  "failed",
  "canceled",
]);

export const connectionStatusEnum = pgEnum("connection_status", [
  "connected",
  "expired",
  "revoked",
]);

export const policyModeEnum = pgEnum("policy_mode", [
  "manual",
  "trusted",
  "autonomous",
]);

export const editFieldTargetEnum = pgEnum("edit_field_target", [
  "copy",
  "image",
  "headline",
  "layout",
  "all",
]);

export const jobTypeEnum = pgEnum("job_type", [
  "extract_article",
  "generate_content",
  "render_image",
  "publish_post",
  "refresh_token",
]);

export const jobStatusEnum = pgEnum("job_status", [
  "pending",
  "running",
  "succeeded",
  "failed_retryable",
  "failed_final",
]);

// Tables

export const articles = pgTable("articles", {
  id: uuid("id").primaryKey().defaultRandom(),
  shopifyArticleId: text("shopify_article_id").notNull().unique(),
  shopifyBlogId: text("shopify_blog_id").notNull(),
  title: text("title").notNull(),
  handle: text("handle").notNull(),
  bodyHtml: text("body_html").notNull(),
  tags: text("tags").array().notNull().default([]),
  shopifyUpdatedAt: timestamp("shopify_updated_at", { withTimezone: true }).notNull(),
  // Null means unpublished/draft; a future timestamp means scheduled but
  // not live yet. See isArticleLive/decideSyncAction in
  // src/lib/platforms/shopify-articles.ts — this is what lets the sync
  // treat a publish-date change as its own trigger, independent of
  // whether the article body itself changed.
  shopifyPublishedAt: timestamp("shopify_published_at", { withTimezone: true }),
  contentHash: text("content_hash").notNull(),
  status: text("status").notNull().default("new"), // new | processing | processed | error
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
});

export const articleExtractions = pgTable("article_extractions", {
  id: uuid("id").primaryKey().defaultRandom(),
  articleId: uuid("article_id")
    .notNull()
    .references(() => articles.id, { onDelete: "cascade" }),
  coreSubject: text("core_subject").notNull(),
  audience: text("audience").notNull(),
  searchIntent: text("search_intent").notNull(),
  keyTakeaways: jsonb("key_takeaways").notNull(), // string[]
  supportedClaims: jsonb("supported_claims").notNull(), // string[] — grounds the claim-grounding pass
  modelUsed: text("model_used").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const platformConnections = pgTable("platform_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  platform: platformEnum("platform").notNull(),
  externalAccountId: text("external_account_id").notNull(),
  displayName: text("display_name").notNull(),
  // Vault secret references, not raw tokens — see docs/PHASE_0_PLAN.md §3
  // "Decision: Supabase Vault for OAuth tokens". These columns hold the
  // vault.secrets id, never plaintext.
  accessTokenVaultId: uuid("access_token_vault_id").notNull(),
  refreshTokenVaultId: uuid("refresh_token_vault_id"),
  scopes: text("scopes").array().notNull().default([]),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  status: connectionStatusEnum("status").notNull().default("connected"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const contentItems = pgTable("content_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  articleId: uuid("article_id")
    .notNull()
    .references(() => articles.id, { onDelete: "cascade" }),
  platform: platformEnum("platform").notNull(),
  contentType: contentTypeEnum("content_type").notNull(),
  copyFields: jsonb("copy_fields").notNull(), // { title?, description?, caption?, altText?, ... }
  status: contentItemStatusEnum("status").notNull().default("draft"),
  // Null = the normal ongoing pipeline. Set for a one-off content
  // campaign (e.g. the evergreen-backlog "blitz") so it can run its own
  // independent posting cadence — see nextLinkedInDailySlot in
  // src/lib/scheduling.ts — without distorting the normal pipeline's
  // slot math for new-article approvals happening at the same time.
  campaign: text("campaign"),
  // Audience/content-type tags (Spec 4, one-month test, 2026-10) —
  // inferred from the source article at generation time (see
  // inferAudienceTag/inferTopicTag in src/lib/tagging.ts), editable by a
  // reviewer in the Review Queue. "homeowner" | "trade" and
  // "how_to" | "comparison" | "buying_guide" | "trade" respectively —
  // plain text, not an enum, so a wrong early guess at the value set
  // doesn't need a migration to fix (same precedent as articles.status).
  audienceTag: text("audience_tag"),
  topicTag: text("topic_tag"),
  // Advisory-only platform-fit label from the audience/topic routing
  // preference (see platformFitForArticle in src/lib/tagging.ts) — null
  // when AUDIENCE_PLATFORM_PREFERENCE_ENABLED is off. Never gates
  // generation; purely informational for the reviewer.
  platformFit: text("platform_fit"),
  // Post format / opening-hook tags (2026-11, for the monthly social-
  // performance review) — inferred from the generated copy at
  // generation time (see inferFormatTag/inferHookType in
  // src/lib/tagging.ts), same plain-text-not-enum precedent as
  // audienceTag/topicTag above. formatTag: "image-pin" | "text-only" |
  // "carousel" | "quote" | "list". hookType: "question" | "stat" |
  // "how-to" | "bold-claim" | "other".
  formatTag: text("format_tag"),
  hookType: text("hook_type"),
  // Non-blocking reasons this item was flagged for a human to check
  // before approving (Pinterest quality-gate misses, a flagged
  // deliberate-repost distinctness violation, etc.) — same
  // "flag, don't silently drop or auto-fix" pattern as copyFields.
  // flaggedClaims, just not claim-specific, so it lives as its own
  // column rather than another copyFields key.
  qualityFlags: text("quality_flags").array().notNull().default([]),
  // Audit counter, NOT a re-review gate. Edits update this row in place
  // and increment version; they do not create a new row. See
  // docs/PHASE_0_PLAN.md §4 for the full in-place-edit rule, including
  // the one automatic transition (approved/scheduled -> in_review on edit).
  version: integer("version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const contentAssets = pgTable("content_assets", {
  id: uuid("id").primaryKey().defaultRandom(),
  contentItemId: uuid("content_item_id")
    .notNull()
    .references(() => contentItems.id, { onDelete: "cascade" }),
  sourceType: assetSourceTypeEnum("source_type").notNull(),
  sourceAssetId: uuid("source_asset_id"), // references asset_library.id when sourceType = asset_library
  templateId: text("template_id"), // fixed template identifier when sourceType = rendered_template
  renderParams: jsonb("render_params"), // { textPlacement, font, layout, ... }
  fileUrl: text("file_url"),
  status: text("status").notNull().default("draft"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

const sqlList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Everything from `setting` down is the per-image visual tagging added in
// migration 0008, all nullable: null means "not tagged yet". Bots that need
// a photo customers can picture in their own home should filter on
// setting = 'installed' (and featured_ok for blog hero images).
export const assetLibrary = pgTable(
  "asset_library",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileUrl: text("file_url").notNull(),
    tags: text("tags").array().notNull().default([]),
    source: librarySourceEnum("source").notNull(),
    shopifyProductId: text("shopify_product_id"),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
    notes: text("notes"),
    shopifyImageId: text("shopify_image_id"),
    setting: text("setting"),
    room: text("room"),
    mounting: text("mounting"),
    brand: text("brand"),
    productName: text("product_name"),
    style: text("style"),
    colors: text("colors").array(),
    quality: smallint("quality"),
    widthPx: integer("width_px"),
    heightPx: integer("height_px"),
    featuredOk: boolean("featured_ok"),
    altText: text("alt_text"),
    confidence: text("confidence"),
    taggedAt: timestamp("tagged_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("asset_library_shopify_image_id_unique")
      .on(table.shopifyImageId)
      .where(sql`${table.shopifyImageId} is not null`),
    index("asset_library_setting_room_idx").on(table.setting, table.room),
    check("asset_library_setting_check", sql`${table.setting} in (${sqlList(ASSET_SETTINGS)})`),
    check("asset_library_room_check", sql`${table.room} in (${sqlList(ASSET_ROOMS)})`),
    check("asset_library_mounting_check", sql`${table.mounting} in (${sqlList(ASSET_MOUNTINGS)})`),
    check("asset_library_confidence_check", sql`${table.confidence} in (${sqlList(ASSET_CONFIDENCES)})`),
    check("asset_library_quality_check", sql`${table.quality} between 1 and 5`),
    check(
      "asset_library_featured_ok_check",
      sql`${table.featuredOk} is not true or (${table.setting} = 'installed' and ${table.quality} >= 4 and ${table.widthPx} >= 800)`,
    ),
  ],
);

export const publishTargets = pgTable("publish_targets", {
  id: uuid("id").primaryKey().defaultRandom(),
  contentItemId: uuid("content_item_id")
    .notNull()
    .references(() => contentItems.id, { onDelete: "cascade" }),
  platformConnectionId: uuid("platform_connection_id")
    .notNull()
    .references(() => platformConnections.id),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  externalPostId: text("external_post_id"),
  externalPostUrl: text("external_post_url"),
  // The actual outbound link used at publish time (article URL + UTM
  // params), and the UTM values themselves broken out for easy
  // querying/export — see Spec 5 (measurability). Null for platforms/
  // content types that don't carry a destination link (none currently;
  // kept nullable since not every historical row has this).
  destinationUrl: text("destination_url"),
  utm: jsonb("utm"), // { source, medium, campaign }
  status: publishTargetStatusEnum("status").notNull().default("scheduled"),
  errorMessage: text("error_message"),
  // Retry/backoff behavior driven by these two columns is defined in
  // docs/PHASE_0_PLAN.md §5 (Retry, failure, and auth-renewal policy).
  attemptCount: integer("attempt_count").notNull().default(0),
  // 2026-12: set by the post-stats capture routine
  // (src/lib/post-stats-capture.ts) when LinkedIn reports a share as
  // permanently gone ("Unable to get activityIds from any of the
  // given shares..." — the post itself was deleted/unpublished on
  // LinkedIn's side, or the org no longer owns it; this is distinct
  // from a 401/403/5xx/network failure, which keeps retrying as
  // before). Once set, listPendingPostStats (src/lib/post-stats.ts)
  // excludes this target from every future milestone permanently —
  // there's nothing to measure and retrying it daily forever would
  // just repeat the same rejection. Null means "still measurable" (the
  // default, and the only state for every platform besides LinkedIn
  // today). statsUnavailableReason is the normalized (URN-stripped)
  // message, kept short for a reviewer glancing at this table.
  statsUnavailableAt: timestamp("stats_unavailable_at", { withTimezone: true }),
  statsUnavailableReason: text("stats_unavailable_reason"),
});

export const publishLog = pgTable("publish_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  publishTargetId: uuid("publish_target_id")
    .notNull()
    .references(() => publishTargets.id, { onDelete: "cascade" }),
  eventType: text("event_type").notNull(), // scheduled | published | failed | retried | canceled
  detail: jsonb("detail"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
});

export const brandPolicies = pgTable("brand_policies", {
  id: uuid("id").primaryKey().defaultRandom(),
  platform: platformEnum("platform").notNull(),
  contentType: contentTypeEnum("content_type").notNull(),
  mode: policyModeEnum("mode").notNull().default("manual"),
  autoPublishConditions: jsonb("auto_publish_conditions"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const editInstructions = pgTable("edit_instructions", {
  id: uuid("id").primaryKey().defaultRandom(),
  contentItemId: uuid("content_item_id")
    .notNull()
    .references(() => contentItems.id, { onDelete: "cascade" }),
  instructionText: text("instruction_text").notNull(),
  fieldTarget: editFieldTargetEnum("field_target").notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
  resultSummary: text("result_summary"),
});

// Single-row-in-practice table for the store's own OAuth connection —
// distinct from platform_connections, which models publish-destination
// accounts (Pinterest/Meta/LinkedIn). Shopify changed how custom apps
// get their Admin API credentials on Jan 1, 2026: apps created in the
// new Dev Dashboard no longer receive a static token from the admin —
// this app must complete the authorization code grant itself and store
// the resulting token, same Vault pattern as platform_connections.
export const shopifyConnection = pgTable("shopify_connection", {
  id: uuid("id").primaryKey().defaultRandom(),
  shopDomain: text("shop_domain").notNull(), // the {handle}.myshopify.com domain
  accessTokenVaultId: uuid("access_token_vault_id").notNull(),
  scope: text("scope").notNull(),
  connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
});

// Single-row-per-key cursor store. Currently just one row
// ("shopify_articles"): when set, /api/cron/poll-shopify-articles only
// fetches articles Shopify reports as updated after this timestamp,
// instead of re-scanning the whole blog every day. Null means "no
// cutoff yet" (full backfill) — the state before any manual seed or
// first-ever poll has run.
export const syncCursors = pgTable("sync_cursors", {
  key: text("key").primaryKey(),
  cutoff: timestamp("cutoff", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const jobs = pgTable("jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  jobType: jobTypeEnum("job_type").notNull(),
  payload: jsonb("payload").notNull(),
  runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
  status: jobStatusEnum("status").notNull().default("pending"),
  attemptCount: integer("attempt_count").notNull().default(0),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// --- Order fulfillment (drop-ship helper, 2026-10) ---
// Turns each new Shopify order into a manufacturer order email. Since
// migration 0009 that email is sent automatically (src/lib/orders/
// supplier-email.ts), but only to a real supplier when
// SUPPLIER_EMAIL_MODE=live; otherwise it goes to Brendan only. See
// src/lib/orders/ and app/review/orders.

export const supplierMethodEnum = pgEnum("supplier_method", ["email", "portal"]);

// Normal flow: draft_ready → sent → stock_confirmed → charged → shipped.
// Brendan emails the manufacturer when the order is PLACED, waits for the
// reply confirming stock (often with a sales order or freight quote), and
// only then charges the card in Shopify.
export const orderStatusEnum = pgEnum("order_status", [
  "new",
  "draft_ready",
  "sent",
  "stock_confirmed",
  "charged",
  "shipped",
  "needs_attention",
  "cancelled",
]);

// One row per manufacturer/distributor Brendan places orders with.
// Slug primary key (e.g. "sustainable_hearth") rather than a uuid so the
// seed is deterministic and rows are readable in SQL.
export const suppliers = pgTable("suppliers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // Null for portal suppliers (Touchstone) — there's no address to email.
  orderEmail: text("order_email"),
  method: supplierMethodEnum("method").notNull().default("email"),
  // Shopify product `vendor` values that route to this supplier, matched
  // case-insensitively (see matchSupplier in src/lib/orders/suppliers.ts).
  vendorNames: text("vendor_names").array().notNull().default([]),
  // First line of the draft ("Hello," / "Hi Holly,").
  greeting: text("greeting").notNull().default("Hello,"),
  // Extra wording placed between the item list and "Shipping to:" — e.g.
  // Sustainable Hearth wants shipping included on the invoice.
  draftInstructions: text("draft_instructions"),
  notes: text("notes"),
  // False = no longer a supplier (Evolution Fires). Never emailed; a
  // vendor that matches it is treated as unmatched.
  active: boolean("active").notNull().default(true),
  // False until the first supplier email to this address goes out live
  // (Litedeer), so Brendan's alert can say it's the first order there.
  orderedBefore: boolean("ordered_before").notNull().default(true),
});

export const orders = pgTable("orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  // The webhook's idempotency key — Shopify retries deliveries, and a
  // retry must never create a second order or a second notification.
  shopifyOrderId: text("shopify_order_id").notNull().unique(),
  orderNumber: text("order_number").notNull(), // e.g. "1322" (no leading #)
  // When the customer placed the order in Shopify. The 24-hour "not sent"
  // clock starts here.
  createdAtShopify: timestamp("created_at_shopify", { withTimezone: true }).notNull(),
  customerName: text("customer_name").notNull(),
  shipCompany: text("ship_company"),
  shipAddress1: text("ship_address1"),
  shipAddress2: text("ship_address2"),
  shipCity: text("ship_city"),
  shipProvince: text("ship_province"), // state/province code, e.g. "TX"
  shipZip: text("ship_zip"),
  shipCountry: text("ship_country"),
  phone: text("phone"),
  email: text("email"),
  // The single supplier for this order; null when its items span more
  // than one supplier (one draft per supplier, see order_items.supplier_id)
  // or when a vendor didn't match any supplier.
  supplierId: text("supplier_id").references(() => suppliers.id),
  status: orderStatusEnum("status").notNull().default("new"),
  // Brendan's checkbox: adds "(1) Freight for shipping to zip code ..."
  // to the draft when freight is billed separately.
  freightSeparate: boolean("freight_separate").notNull().default(false),
  freightNote: text("freight_note"),
  // Free text: what the manufacturer said back (lead time, freight
  // quote, substitutions).
  manufacturerReply: text("manufacturer_reply"),
  // A freight quote (or anything else in the reply) that needs Brendan's
  // yes before the order goes ahead.
  needsApproval: boolean("needs_approval").notNull().default(false),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  stockConfirmedAt: timestamp("stock_confirmed_at", { withTimezone: true }),
  // Set by the orders/paid webhook once Brendan charges the card in
  // Shopify. financial_status is Shopify's own value ("pending",
  // "authorized", "paid", ...). No payment details are stored.
  paidAt: timestamp("paid_at", { withTimezone: true }),
  financialStatus: text("financial_status"),
  charged: boolean("charged").notNull().default(false),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  trackingNumber: text("tracking_number"),
  // The Shopify webhook body with payment fields stripped (see
  // sanitizeOrderPayload) — kept for debugging and for later agents.
  rawPayload: jsonb("raw_payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // True only for orders stored after automatic supplier emails existed
  // (migration 0009 defaults every older order to false), so turning the
  // feature on can never email a supplier about an order Brendan already
  // handled by hand.
  autoSupplierEmail: boolean("auto_supplier_email").notNull().default(false),
});

export const orderItems = pgTable("order_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "cascade" }),
  sku: text("sku"),
  productName: text("product_name").notNull(),
  quantity: integer("quantity").notNull(),
  vendor: text("vendor"),
  // Null = the vendor didn't match any supplier (order is needs_attention
  // until Brendan assigns one on the orders page).
  supplierId: text("supplier_id").references(() => suppliers.id),
  // Per-supplier "sent" — an order spanning two suppliers is two emails,
  // and the order only counts as sent once every item's draft has gone.
  sentAt: timestamp("sent_at", { withTimezone: true }),
  // The supplier's own order number, for orders Brendan places in a
  // dealer portal (Touchstone's "WS..." number). Null for email orders.
  supplierOrderNumber: text("supplier_order_number"),
});

// One row per (order, supplier) automatic email. Inserting the row is the
// atomic claim that stops a second send (Shopify retries, duplicate or
// concurrent deliveries, the hourly safety net): see claimSupplierEmail in
// src/lib/orders/service.ts. Also the log of what went out, for Brendan
// and the weekly status agent.
export const supplierEmails = pgTable(
  "supplier_emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => suppliers.id),
    // "test": sent to ORDER_NOTIFY_TO only. "live": sent to the supplier.
    mode: text("mode").notNull(),
    // "sending" (claimed), "sent", or "failed" (claim released for a retry).
    status: text("status").notNull(),
    supplierAddress: text("supplier_address").notNull(), // suppliers.order_email at send time
    toAddresses: text("to_addresses").array(), // where it actually went
    subject: text("subject").notNull(),
    resendMessageId: text("resend_message_id"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(1),
    firstClaimedAt: timestamp("first_claimed_at", { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("supplier_emails_order_supplier_unique").on(table.orderId, table.supplierId),
    check("supplier_emails_mode_check", sql`${table.mode} in ('test', 'live')`),
    check("supplier_emails_status_check", sql`${table.status} in ('sending', 'sent', 'failed')`),
  ],
);

// Shared alerting plumbing (meant for reuse by later agents): at most one
// OPEN row per key, enforced by the partial unique index below. Reopening
// after a resolve creates a new row, so history is preserved.
export const alerts = pgTable(
  "alerts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    key: text("key").notNull(),
    severity: text("severity").notNull(), // "info" | "normal" | "warning" | "urgent"
    message: text("message").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    emailedAt: timestamp("emailed_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [uniqueIndex("alerts_open_key_unique").on(table.key).where(sql`${table.resolvedAt} is null`)],
);

// Groundwork only (2026-11): the table a later per-post engagement
// fetcher will write to — one row per published post per fetch,
// platform metrics (impressions/saves/clicks) as fetched, not derived.
// Nothing writes to this table yet; no fetcher exists. Kept one-row-
// per-fetch rather than overwriting in place so a metrics history is
// available once something does.
export const postStats = pgTable(
  "post_stats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    publishTargetId: uuid("publish_target_id")
      .notNull()
      .references(() => publishTargets.id, { onDelete: "cascade" }),
    platform: platformEnum("platform").notNull(),
    externalPostId: text("external_post_id").notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }),
    impressions: integer("impressions"),
    saves: integer("saves"),
    clicks: integer("clicks"),
    // 2026-11: results ingest for the monthly social-performance review
    // (POST /api/post-stats, src/lib/post-stats.ts). outboundClicks is
    // Pinterest-only (a pin click vs. a click through to the article);
    // reactions/comments/reposts are LinkedIn-only; engagements is a
    // platform-reported rollup where the source gives one. All nullable
    // — the capture routine sends whatever that platform's analytics
    // page actually shows, never a synthesized zero for a metric it
    // didn't see.
    outboundClicks: integer("outbound_clicks"),
    reactions: integer("reactions"),
    comments: integer("comments"),
    reposts: integer("reposts"),
    engagements: integer("engagements"),
    // Where this row's numbers came from — 'manual_chrome' until
    // anything else writes here (the Chrome-based capture routine this
    // ingest exists for; see the task that added this table). Never
    // read by app logic today, kept for whenever a second capture
    // method exists and the two need telling apart.
    captureSource: text("capture_source").notNull().default("manual_chrome"),
    // The calendar day this snapshot represents, not when the row was
    // inserted (that's fetchedAt).
    capturedOn: date("captured_on").notNull().default(sql`current_date`),
    // Which fixed-age checkpoint this snapshot is for — 'day_7' |
    // 'day_30' (2026-12: two comparable snapshots per post instead of
    // one "latest" row, so post_performance can show both side by
    // side — see migration 0018's views). Plain text, not an enum,
    // same precedent as audienceTag/topicTag above, so a third
    // milestone doesn't need a migration to add. The unique index
    // below is what the ingest upserts on, replacing migration 0014's
    // (publishTargetId, capturedOn) index — see migration 0017's
    // comment for why that changed instead of being edited in place.
    milestone: text("milestone").notNull(),
    // The post's real elapsed age in days *at the moment this was
    // captured* — not necessarily exactly 7 or 30: a missed cron day
    // means a milestone catches up late, and ageDays records exactly
    // how late, so a day_7 row captured on time can be told apart from
    // one captured 9 days late when comparing across posts.
    ageDays: integer("age_days").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("post_stats_target_milestone_unique").on(table.publishTargetId, table.milestone)],
);

// External-monitor heartbeat for social posting (Pinterest/LinkedIn),
// 2026-10. One row per app (currently just 'content_flywheel') rather
// than a single-row table, so a later app in this same Supabase
// project can add its own row without a new table. Written by
// writeHeartbeat (src/lib/heartbeat.ts) after every scheduled run of
// the job queue — see app/api/cron/run-jobs/route.ts — which covers
// "after every successful post" too, since posting only ever happens
// from inside that same run. Unlike every other table in this schema,
// this one is deliberately readable outside the app (see migration
// 0012's RLS policies) — see the heartbeat summary for which role and
// why no narrower one was available to scope it to.
export const appHeartbeat = pgTable("app_heartbeat", {
  app: text("app").primaryKey(),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastPostAt: timestamp("last_post_at", { withTimezone: true }),
  postsLast7d: integer("posts_last_7d"),
  queuePending: integer("queue_pending"),
  queueOldestPendingAt: timestamp("queue_oldest_pending_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Generic "when did this periodic job last run" record (2026-12), one
// row per job name — same one-row-per-key shape as appHeartbeat above,
// for the same reason: a second job that needs this can add its own
// row without a new table. First user: the post-stats capture cron
// (src/lib/post-stats-capture.ts), which wants to run every 30 days but
// Vercel cron only offers daily-or-shorter schedules, so it runs daily
// and skips itself until lastSucceededAt is 30 days old — see
// isCaptureDue. lastSucceededAt is set once the run completes end to
// end (reaching the platform APIs and posting back, even if individual
// posts failed or nothing was pending) — a crash before that point
// leaves it untouched, so the next daily tick retries rather than
// waiting out a full interval on a run that never actually happened.
// Spec P9 (2026-12): RLS enabled with zero policies, same standard
// lockdown as every other internal-only table (see migration 0020) —
// this was the one table flagged in the Dec review as missing it.
export const jobRunState = pgTable("job_run_state", {
  jobName: text("job_name").primaryKey(),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastSucceededAt: timestamp("last_succeeded_at", { withTimezone: true }),
  lastSummary: jsonb("last_summary"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
