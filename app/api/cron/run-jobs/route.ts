import { and, desc, eq, gte, inArray, isNull, ne } from "drizzle-orm";
import { db } from "@/db/client";
import {
  articleExtractions,
  articles,
  contentAssets,
  contentItemStatusEnum,
  contentItems,
  jobs,
  platformConnections,
  platformEnum,
  publishLog,
  publishTargets,
  publishTargetStatusEnum,
} from "@/db/schema";
import type Anthropic from "@anthropic-ai/sdk";
import { APIError } from "@anthropic-ai/sdk";
import { SchemaValidationError, createAnthropicClient, extractArticle } from "@/lib/anthropic";
import { articlePublicUrl, withLinkedInUtm, withPinterestUtm } from "@/lib/article-url";
import { composeLinkedInPost } from "@/lib/linkedin-post";
import { optionalEnvBool, optionalEnvInt, requireEnv } from "@/lib/env";
import {
  CONTENT_TYPE_BY_PLATFORM,
  generatePlatformContent,
  groundPosts,
  writeAltTextForAsset,
  type LinkedInGenerationContext,
  type LinkedinPost,
  type PlatformPost,
} from "@/lib/generation";
import { writeHeartbeat } from "@/lib/heartbeat";
import { claimDueJobs, enqueueJob, markJobFailed, markJobSucceeded } from "@/lib/jobs";
import { flagConnectionForReconnect, refreshConnection, resolveReconnectAlert } from "@/lib/connection-refresh";
import { evaluatePinterestPinQuality } from "@/lib/pinterest-quality";
import { PlatformAuthError, PlatformValidationError } from "@/lib/platforms/errors";
import { createOrganizationPost, uploadLinkedInImage } from "@/lib/platforms/linkedin";
import { createInstagramCarousel, createPagePost } from "@/lib/platforms/meta";
import { createPin, findOrCreateBoard } from "@/lib/platforms/pinterest";
import { selectAssetForArticle, selectAssetsForArticle, type ArticleMatchContext } from "@/lib/assets";
import {
  DEFAULT_LINKEDIN_REPOST_GAP_DAYS,
  checkHookTypeNotRotated,
  checkOpeningLineRepeatsRecently,
  checkRepostDistinctness,
  checkLinkedInPostLength,
  extractOpeningLine,
  isWithinLinkedInRepostGap,
} from "@/lib/repost-policy";
import { renderInstagramSlide, renderPinterestPin, resolveImageSrc } from "@/lib/render";
import {
  inferAudienceTag,
  inferFormatTag,
  inferHookType,
  inferPinterestBoard,
  inferTopicTag,
  platformFitForArticle,
  resolvePinterestBoard,
} from "@/lib/tagging";
import type { PinterestTemplateId } from "@/lib/templates/pinterest";
import { uploadRenderedImage } from "@/lib/storage";
import { readSecret } from "@/lib/vault";

export const runtime = "nodejs";

class NonRetryableJobError extends Error {}

// Thrown when a publish_target's connection is already flagged
// needing reconnect (status !== "connected"). The GET handler below
// catches this specially and reschedules the job forward without
// touching attempt_count/last_error, so a publish blocked on a human
// reconnect click can wait indefinitely instead of exhausting
// publish_post's normal backoff into failed_final.
class HoldForReconnectError extends Error {}

// Reclassifies an error from an Anthropic structured-tool call so the
// job dispatcher's retry loop (markJobFailed's backoff) doesn't burn
// its whole paid-API-call budget on an error that identical retries
// can't fix:
//   - SchemaValidationError (callStructuredTool already tried a cheap
//     local repair + one corrective API-call retry, and the model
//     still didn't produce valid input) — stop here instead of the
//     job queue trying 3 more full generations.
//   - A 400 from the Anthropic API itself (invalid request, or the
//     account's credit balance is too low) — retrying the identical
//     request will get the identical 400 every time.
// Anything else (429 rate limit, 5xx, network/connection errors)
// passes through unchanged for the job's normal retry/backoff policy.
function rethrowIfUnretryableModelError(err: unknown): never {
  if (err instanceof SchemaValidationError) {
    throw new NonRetryableJobError(`Content generation failed schema validation: ${err.message}`);
  }
  if (err instanceof APIError && err.status === 400) {
    throw new NonRetryableJobError(`Anthropic API rejected the request (400): ${err.message}`);
  }
  throw err;
}

// A content item's suggestedBoard matching this exact name (case-
// sensitive, deliberately not fuzzy) is the one signal that tells the
// Pinterest publish step to create/use that board as SECRET instead of
// Pinterest's PUBLIC default — used for the one-off pipeline test ahead
// of the first real post on Standard API access (2026-10). Set a
// content item's suggestedBoard to this exact string (e.g. via the
// Review Queue's inline copy edit) to route a test pin here instead of
// a real category board.
const PINTEREST_TEST_BOARD_NAME = "VGF Pinterest Test (Secret)";

type Job = typeof jobs.$inferSelect;
type Platform = (typeof platformEnum.enumValues)[number];
type ContentItemStatus = (typeof contentItemStatusEnum.enumValues)[number];

async function runExtractArticle(job: Job) {
  // campaign/platforms are optional overrides for a one-off content
  // campaign (e.g. the evergreen-backlog "blitz") — set by whatever
  // enqueued this specific extraction, not by the normal daily poll.
  // Absent, this behaves exactly as it always has.
  const { articleId, campaign, platforms } = job.payload as {
    articleId: string;
    campaign?: string;
    platforms?: Platform[];
  };
  const [article] = await db.select().from(articles).where(eq(articles.id, articleId)).limit(1);
  if (!article) {
    throw new NonRetryableJobError(`Article ${articleId} not found`);
  }

  const { ANTHROPIC_API_KEY } = requireEnv("ANTHROPIC_API_KEY");
  const client = createAnthropicClient(ANTHROPIC_API_KEY);
  const extraction = await extractArticle(client, article.title, article.bodyHtml);

  const [inserted] = await db
    .insert(articleExtractions)
    .values({
      articleId: article.id,
      coreSubject: extraction.coreSubject,
      audience: extraction.audience,
      searchIntent: extraction.searchIntent,
      keyTakeaways: extraction.keyTakeaways,
      supportedClaims: extraction.supportedClaims,
      modelUsed: "claude-sonnet-5",
    })
    .returning();
  if (!inserted) {
    throw new Error("Insert into article_extractions returned no row");
  }
  await db.update(articles).set({ status: "processed" }).where(eq(articles.id, article.id));

  // Fan out one generate_content job per enabled platform. Facebook and
  // Instagram are paused here (not a code removal) at Brendan's request
  // while LinkedIn/Pinterest cadence and quality get sorted out first —
  // existing Facebook/Instagram content already in the pipeline is
  // untouched, this only stops new articles from generating more of it.
  // Pinterest resumed 2026-10-07: Standard API access is live, a real
  // pin publishes successfully (src/lib/platforms/pinterest.ts), and the
  // one-pin-per-article / UTM / installed-in-setting rules are enforced
  // in generation.ts and the publish path. THE TOGGLE: set this back to
  // ["linkedin"] (removing "pinterest") if Pinterest needs pausing again
  // — nothing else in this file gates it. A campaign's own `platforms`
  // override (e.g. the blitz's LinkedIn-only scope) takes precedence
  // over this default either way, so the evergreen-article blitz is
  // unaffected by this flag in either direction.
  const GENERATION_ENABLED_PLATFORMS: Platform[] = ["linkedin", "pinterest"];
  for (const platform of platforms ?? GENERATION_ENABLED_PLATFORMS) {
    await enqueueJob(db, "generate_content", { articleId: article.id, extractionId: inserted.id, platform, campaign });
  }
}

// The one field per platform that actually carries a "hook" — same
// per-platform dispatch claimBearingText (src/lib/generation.ts) and
// copyPreview (app/scheduled/page.tsx) already do for their own
// purposes, just returning the single most hook-relevant field instead
// of everything claim-bearing or everything previewable.
function primaryTextForPost(platform: Platform, post: PlatformPost): string {
  switch (platform) {
    case "pinterest":
      return (post as { title: string }).title;
    case "linkedin":
    case "facebook":
      return (post as { postText: string }).postText;
    case "instagram":
      return (post as { caption: string }).caption;
  }
}

// content_items with these statuses count as "posted or queued" for the
// no-repeat check — a rejected item doesn't (a human already said no to
// it, so it shouldn't block a fresh attempt), everything else that ever
// reached Review for this article/platform does, published or not.
const REPOST_HISTORY_STATUSES: ContentItemStatus[] = ["in_review", "approved", "scheduled", "published", "failed"];

// Spec P2 (Dec 2026 review): deliberately NOT scoped by `campaign`. The
// old version matched nextLinkedInDailySlot's per-campaign scoping, but
// that conflated two different concerns — cadence/throughput (where
// independent per-campaign scheduling is legitimate) with duplicate-
// content safety (where it isn't). Scoping the safety check by campaign
// meant the normal pipeline and a campaign stream like the evergreen
// "blitz" could never see each other's post history, so the same
// article could get posted once by each stream with nothing to stop it
// — confirmed in production (e.g. "best-electric-fireplace-brands" via
// evergreen_blitz, then again via the normal pipeline weeks later).
// This now checks every campaign for the article, so the gap applies to
// LinkedIn as a whole regardless of which internal pipeline is asking.
async function mostRecentLinkedInPost(articleId: string) {
  const [row] = await db
    .select()
    .from(contentItems)
    .where(
      and(
        eq(contentItems.articleId, articleId),
        eq(contentItems.platform, "linkedin"),
        inArray(contentItems.status, REPOST_HISTORY_STATUSES),
      ),
    )
    .orderBy(desc(contentItems.createdAt))
    .limit(1);
  return row;
}

// Spec P2's publish-time defense-in-depth (see the call site in
// runPublishPost): the earliest non-canceled LinkedIn publish for this
// article other than `excludeContentItemId` that either already
// published, or is scheduled no later than `notAfter` — i.e. the one
// that should win if two publish_targets for the same article are both
// still live. Excludes the item being published itself, not just the
// one target, so a content_item with more than one publish_targets row
// can't match its own history.
const LINKEDIN_LIVE_PUBLISH_STATUSES: (typeof publishTargetStatusEnum.enumValues)[number][] = [
  "scheduled",
  "publishing",
  "published",
  "failed_retrying",
];

async function findEarlierLinkedInPublishForArticle(articleId: string, excludeContentItemId: string, notAfter: Date) {
  const rows = await db
    .select({
      publishTargetId: publishTargets.id,
      contentItemId: contentItems.id,
      createdAt: contentItems.createdAt,
      status: publishTargets.status,
      scheduledAt: publishTargets.scheduledAt,
    })
    .from(publishTargets)
    .innerJoin(contentItems, eq(publishTargets.contentItemId, contentItems.id))
    .where(
      and(
        eq(contentItems.articleId, articleId),
        eq(contentItems.platform, "linkedin"),
        ne(contentItems.id, excludeContentItemId),
        inArray(publishTargets.status, LINKEDIN_LIVE_PUBLISH_STATUSES),
      ),
    );
  return rows.find((row) => row.status === "published" || row.scheduledAt.getTime() <= notAfter.getTime());
}

// Spec P4/P5 generation-time rotation context: the most recent LinkedIn
// post's hook type, plus every opening line posted/queued in the last
// 30 days — across every article and every pipeline, since hook/opening
// variety is a LinkedIn-feed-wide concern, not an article-specific one.
async function recentLinkedInGenerationContext(now: Date): Promise<{ lastHookType: string | null; recentOpeningLines: string[] }> {
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const rows = await db
    .select({ hookType: contentItems.hookType, copyFields: contentItems.copyFields })
    .from(contentItems)
    .where(
      and(
        eq(contentItems.platform, "linkedin"),
        inArray(contentItems.status, REPOST_HISTORY_STATUSES),
        gte(contentItems.createdAt, since),
      ),
    )
    .orderBy(desc(contentItems.createdAt))
    .limit(10);
  const recentOpeningLines = rows
    .map((row) => (row.copyFields as { postText?: string }).postText)
    .filter((text): text is string => Boolean(text))
    .map((text) => extractOpeningLine(text));
  return { lastHookType: rows[0]?.hookType ?? null, recentOpeningLines };
}

async function runGenerateContent(job: Job) {
  const { articleId, extractionId, platform, campaign, forceRepost } = job.payload as {
    articleId: string;
    extractionId: string;
    platform: Platform;
    campaign?: string;
    forceRepost?: boolean;
  };

  const [article] = await db.select().from(articles).where(eq(articles.id, articleId)).limit(1);
  if (!article) {
    throw new NonRetryableJobError(`Article ${articleId} not found`);
  }
  const [extraction] = await db
    .select()
    .from(articleExtractions)
    .where(eq(articleExtractions.id, extractionId))
    .limit(1);
  if (!extraction) {
    throw new NonRetryableJobError(`Extraction ${extractionId} not found`);
  }

  // Spec 4/P5: audience/content-type tags, inferred from the article —
  // computed once per article/platform pair, not per post (every post
  // generated from the same extraction describes the same article).
  // Moved ahead of generation (it used to run after) so LinkedIn's
  // audienceTag can be threaded into the prompt itself (Spec P4's
  // "mix homeowner angles with trade" ask) rather than only being
  // recorded after the fact.
  const audienceTag = inferAudienceTag(extraction);
  const topicTag = inferTopicTag(article, extraction);
  const platformFit = optionalEnvBool("AUDIENCE_PLATFORM_PREFERENCE_ENABLED", true)
    ? platformFitForArticle(platform, audienceTag, topicTag)
    : null;

  // Spec 2 / P2 no-repeat gate — LinkedIn only, checked across every
  // pipeline for this article (see mostRecentLinkedInPost's comment). A
  // deliberate repost (forceRepost) skips the gate but still has to
  // clear checkRepostDistinctness below once generated.
  let priorLinkedInPost: ContentItemRow | undefined;
  let linkedinContext: LinkedInGenerationContext | undefined;
  if (platform === "linkedin") {
    priorLinkedInPost = await mostRecentLinkedInPost(articleId);
    const gapDays = optionalEnvInt("LINKEDIN_REPOST_GAP_DAYS", DEFAULT_LINKEDIN_REPOST_GAP_DAYS);
    if (!forceRepost && isWithinLinkedInRepostGap(priorLinkedInPost?.createdAt ?? null, new Date(), gapDays)) {
      console.log(
        JSON.stringify({
          event: "linkedin_repost_skipped",
          articleId,
          previousPostAt: priorLinkedInPost!.createdAt.toISOString(),
          gapDays,
        }),
      );
      return;
    }
    const recent = await recentLinkedInGenerationContext(new Date());
    linkedinContext = { audienceTag, ...recent };
  }

  const { ANTHROPIC_API_KEY } = requireEnv("ANTHROPIC_API_KEY");
  const client = createAnthropicClient(ANTHROPIC_API_KEY);

  const posts = await generatePlatformContent(
    client,
    platform,
    article.title,
    {
      coreSubject: extraction.coreSubject,
      audience: extraction.audience,
      searchIntent: extraction.searchIntent,
      keyTakeaways: extraction.keyTakeaways as string[],
      supportedClaims: extraction.supportedClaims as string[],
    },
    linkedinContext,
  ).catch(rethrowIfUnretryableModelError);

  const flaggedClaimsByPost = await groundPosts(
    client,
    platform,
    posts,
    extraction.supportedClaims as string[],
  ).catch(rethrowIfUnretryableModelError);

  // Spec 2: a forced repost must land on a different angle and opening
  // line than the post it's repeating — flagged for a reviewer to check
  // rather than silently dropped or auto-rewritten, same as the
  // Pinterest quality gate below. Spec P4: every LinkedIn post (forced
  // repost or not) also gets the length/opening-repeat/hook-rotation
  // soft checks, same flag-don't-block pattern.
  const qualityFlagsByPost: string[][] = posts.map(() => []);
  if (platform === "linkedin" && forceRepost && priorLinkedInPost) {
    const previousCopy = priorLinkedInPost.copyFields as { postText: string; angle: string };
    const previous = { angle: previousCopy.angle, openingLine: extractOpeningLine(previousCopy.postText) };
    posts.forEach((post, i) => {
      const p = post as LinkedinPost;
      const candidate = { angle: p.angle, openingLine: extractOpeningLine(p.postText) };
      qualityFlagsByPost[i]!.push(...checkRepostDistinctness(candidate, previous));
    });
  }
  if (platform === "linkedin" && linkedinContext) {
    posts.forEach((post, i) => {
      const p = post as LinkedinPost;
      const openingLine = extractOpeningLine(p.postText);
      qualityFlagsByPost[i]!.push(
        ...checkLinkedInPostLength(p.postText),
        ...checkOpeningLineRepeatsRecently(openingLine, linkedinContext!.recentOpeningLines ?? []),
        ...checkHookTypeNotRotated(inferHookType(openingLine), linkedinContext!.lastHookType ?? null),
      );
    });
  }

  const contentType = CONTENT_TYPE_BY_PLATFORM[platform];
  const insertedItems = await db
    .insert(contentItems)
    .values(
      posts.map((post, i) => {
        const primaryText = primaryTextForPost(platform, post);
        // Spec P7: Pinterest's board is always one of the 7 fixed,
        // consolidated boards (src/lib/tagging.ts), not the model's own
        // free-text suggestion — overridden here rather than loosening
        // the generation prompt/schema, so this can't regress even if
        // the model ignores instructions.
        const boardOverride =
          platform === "pinterest" ? { suggestedBoard: inferPinterestBoard(article.tags) } : {};
        return {
          articleId: article.id,
          platform,
          contentType,
          copyFields: { ...post, ...boardOverride, flaggedClaims: flaggedClaimsByPost[i] ?? [] },
          status: "in_review" as const,
          campaign: campaign ?? null,
          audienceTag,
          topicTag,
          platformFit,
          // Post format/opening-hook tags (2026-11, for the monthly
          // social-performance review) — same per-article-batch
          // computation as audienceTag/topicTag above, but computed per
          // post since the actual generated text (what decides format/
          // hook) varies post to post, unlike the article-level tags.
          formatTag: inferFormatTag(contentType, primaryText),
          hookType: inferHookType(extractOpeningLine(primaryText)),
          qualityFlags: qualityFlagsByPost[i] ?? [],
        };
      }),
    )
    .returning();

  // Spec 3 Pinterest quality gate, first pass: title/description/link
  // checks can run immediately; alt-text and the duplicate-pin check
  // need the real selected photo, which doesn't exist yet at this point
  // — renderPinterestPinItem below re-runs the full gate once it does,
  // replacing these flags rather than appending to them.
  if (platform === "pinterest") {
    const { SHOPIFY_SHOP_DOMAIN, SHOPIFY_BLOG_HANDLE } = requireEnv("SHOPIFY_SHOP_DOMAIN", "SHOPIFY_BLOG_HANDLE");
    const articleUrl = articlePublicUrl(SHOPIFY_SHOP_DOMAIN, SHOPIFY_BLOG_HANDLE, article.handle);
    for (const row of insertedItems) {
      const copy = row.copyFields as { title: string; description: string; altText: string };
      const flags = evaluatePinterestPinQuality({
        articleId: row.articleId,
        title: copy.title,
        description: copy.description,
        altText: copy.altText,
        topicKeywords: [article.title, extraction.coreSubject, extraction.searchIntent],
        pinLink: withPinterestUtm(articleUrl, row.id),
        articleUrl,
        existingPins: [],
      });
      if (flags.length > 0) {
        await db.update(contentItems).set({ qualityFlags: flags }).where(eq(contentItems.id, row.id));
      }
    }
  }

  // Pinterest and Instagram need an actual rendered graphic (Satori
  // template + compositing); LinkedIn just attaches an approved photo
  // as-is for the article thumbnail, no compositing — but it goes
  // through the same render_image job and asset-selection pass so a
  // matched (or missing) photo is visible in Review before publish,
  // same as Pinterest. Facebook doesn't use an image at all.
  if (platform === "pinterest" || platform === "instagram" || platform === "linkedin") {
    for (const row of insertedItems) {
      await enqueueJob(db, "render_image", { contentItemId: row.id });
    }
  }
}

type ContentItemRow = typeof contentItems.$inferSelect;
type ArticleRow = typeof articles.$inferSelect;
type ExtractionRow = typeof articleExtractions.$inferSelect;

function toMatchContext(article: ArticleRow, extraction: ExtractionRow | undefined): ArticleMatchContext {
  return {
    title: article.title,
    tags: article.tags,
    coreSubject: extraction?.coreSubject,
    keyTakeaways: extraction?.keyTakeaways as string[] | undefined,
  };
}

async function renderPinterestPinItem(
  item: ContentItemRow,
  article: ArticleRow,
  client: Anthropic,
  extraction: ExtractionRow | undefined,
  templateId?: PinterestTemplateId,
) {
  const chosenTemplateId: PinterestTemplateId = templateId ?? "photo-full-bleed";
  const asset = await selectAssetForArticle(db, client, toMatchContext(article, extraction));

  if (!asset) {
    // No approved photo tags to this article — surfaced in the review
    // UI as "needs an approved photo," not silently skipped or replaced
    // with an AI-generated visual (docs/PHASE_0_PLAN.md brand rule).
    await db.insert(contentAssets).values({
      contentItemId: item.id,
      sourceType: "asset_library",
      templateId: chosenTemplateId,
      status: "needs_asset",
    });
    return;
  }

  const copy = item.copyFields as { title: string; description: string; altText: string };
  const imageSrc = await resolveImageSrc(asset.fileUrl);
  const png = await renderPinterestPin(chosenTemplateId, {
    title: copy.title,
    description: copy.description,
    imageSrc,
  });

  const fileUrl = await uploadRenderedImage(png, `pinterest/${item.id}-${Date.now()}.png`);

  await db.insert(contentAssets).values({
    contentItemId: item.id,
    sourceType: "asset_library",
    sourceAssetId: asset.id,
    templateId: chosenTemplateId,
    renderParams: { title: copy.title, description: copy.description },
    fileUrl,
    status: "rendered",
  });

  // User-reported (2026-10): altText was written at generation time,
  // before the real photo was known, grounded only in the imagined
  // imageConcept — for a library of plain product photos that produced
  // alt text describing elaborate installed/construction scenes with
  // nothing to do with the actual (often plain) product shot that got
  // used. Rewrite it now from the real asset's own tags/notes, the only
  // things actually known about the photo — never invented.
  // Since migration 0008 each library photo has a reviewed alt_text
  // written while looking at the actual image. Prefer that; only fall
  // back to generating from tags/notes for untagged photos.
  const storedAltText = asset.altText?.trim();
  const groundedAltText = storedAltText
    ? storedAltText
    : await writeAltTextForAsset(client, { tags: asset.tags, notes: asset.notes });
  const updatedCopyFields = { ...(item.copyFields as Record<string, unknown>), altText: groundedAltText };

  // Spec 3 quality gate, second (authoritative) pass — the real photo
  // is known now, so this replaces the generation-time flags with the
  // full check set, including alt-text-vs-image and the duplicate-pin
  // check that couldn't run before an asset was selected.
  const { SHOPIFY_SHOP_DOMAIN, SHOPIFY_BLOG_HANDLE } = requireEnv("SHOPIFY_SHOP_DOMAIN", "SHOPIFY_BLOG_HANDLE");
  const articleUrl = articlePublicUrl(SHOPIFY_SHOP_DOMAIN, SHOPIFY_BLOG_HANDLE, article.handle);
  const existingPinRows = await db
    .select({ articleId: contentItems.articleId, assetId: contentAssets.sourceAssetId })
    .from(contentItems)
    .innerJoin(contentAssets, eq(contentAssets.contentItemId, contentItems.id))
    .where(
      and(
        eq(contentItems.platform, "pinterest"),
        eq(contentItems.articleId, item.articleId),
        ne(contentItems.id, item.id),
        ne(contentItems.status, "rejected"),
        eq(contentAssets.status, "rendered"),
      ),
    );
  const flags = evaluatePinterestPinQuality({
    articleId: item.articleId,
    title: copy.title,
    description: copy.description,
    altText: groundedAltText,
    topicKeywords: [article.title, extraction?.coreSubject, extraction?.searchIntent].filter(
      (k): k is string => Boolean(k),
    ),
    pinLink: withPinterestUtm(articleUrl, item.id),
    articleUrl,
    image: { assetId: asset.id, tags: asset.tags, notes: asset.notes },
    existingPins: existingPinRows,
  });
  await db
    .update(contentItems)
    .set({ copyFields: updatedCopyFields, qualityFlags: flags })
    .where(eq(contentItems.id, item.id));
}

async function renderInstagramCarouselItem(
  item: ContentItemRow,
  article: ArticleRow,
  client: Anthropic,
  extraction: ExtractionRow | undefined,
) {
  const copy = item.copyFields as { caption: string; slides: string[] };
  const assets = await selectAssetsForArticle(db, client, toMatchContext(article, extraction), copy.slides.length);

  if (assets.length === 0) {
    // Same brand rule as Pinterest: no approved photo for this article
    // means "needs an approved photo," never an AI-rendered stand-in.
    await db.insert(contentAssets).values({
      contentItemId: item.id,
      sourceType: "asset_library",
      status: "needs_asset",
    });
    return;
  }

  // Fewer approved photos than slides is common (the library starts
  // thin) — cycle through what's available rather than failing, so a
  // 5-slide carousel with 2 matching photos still renders instead of
  // getting stuck behind a library gap.
  for (let i = 0; i < copy.slides.length; i++) {
    const asset = assets[i % assets.length]!;
    const slideText = copy.slides[i]!;
    const imageSrc = await resolveImageSrc(asset.fileUrl);
    const png = await renderInstagramSlide({ slideText, imageSrc, slideIndex: i, slideCount: copy.slides.length });
    const fileUrl = await uploadRenderedImage(png, `instagram/${item.id}-${i}-${Date.now()}.png`);

    await db.insert(contentAssets).values({
      contentItemId: item.id,
      sourceType: "asset_library",
      sourceAssetId: asset.id,
      renderParams: { slideIndex: i, slideText },
      fileUrl,
      status: "rendered",
    });
  }
}

// Unlike the Pinterest/Instagram renderers above, this doesn't
// composite anything — LinkedIn's article thumbnail is just the
// approved photo itself, no template or overlaid text — so this only
// records which asset to use. Still writes a content_assets row with
// status "rendered" (or "needs_asset" with nothing else set, same as
// Pinterest) so it's visible in Review before publish and so
// runPublishPost's LinkedIn branch can find it with the identical
// query Pinterest/Instagram already use.
async function selectLinkedInImageItem(
  item: ContentItemRow,
  article: ArticleRow,
  client: Anthropic,
  extraction: ExtractionRow | undefined,
) {
  const asset = await selectAssetForArticle(db, client, toMatchContext(article, extraction));

  if (!asset) {
    await db.insert(contentAssets).values({
      contentItemId: item.id,
      sourceType: "asset_library",
      status: "needs_asset",
    });
    return;
  }

  await db.insert(contentAssets).values({
    contentItemId: item.id,
    sourceType: "asset_library",
    sourceAssetId: asset.id,
    fileUrl: asset.fileUrl,
    status: "rendered",
  });
}

async function runRenderImage(job: Job) {
  const { contentItemId, templateId } = job.payload as { contentItemId: string; templateId?: PinterestTemplateId };
  const [item] = await db.select().from(contentItems).where(eq(contentItems.id, contentItemId)).limit(1);
  if (!item) {
    throw new NonRetryableJobError(`content_item ${contentItemId} not found`);
  }

  const [article] = await db.select().from(articles).where(eq(articles.id, item.articleId)).limit(1);
  if (!article) {
    throw new NonRetryableJobError(`article ${item.articleId} not found`);
  }

  const { ANTHROPIC_API_KEY } = requireEnv("ANTHROPIC_API_KEY");
  const client = createAnthropicClient(ANTHROPIC_API_KEY);
  const [extraction] = await db
    .select()
    .from(articleExtractions)
    .where(eq(articleExtractions.articleId, article.id))
    .orderBy(desc(articleExtractions.createdAt))
    .limit(1);

  if (item.platform === "pinterest" && item.contentType === "pinterest_pin") {
    return renderPinterestPinItem(item, article, client, extraction, templateId);
  }
  if (item.platform === "instagram" && item.contentType === "ig_carousel") {
    return renderInstagramCarouselItem(item, article, client, extraction);
  }
  if (item.platform === "linkedin" && item.contentType === "linkedin_post") {
    return selectLinkedInImageItem(item, article, client, extraction);
  }
  throw new NonRetryableJobError(`render_image has no template for ${item.platform}/${item.contentType} yet`);
}

type PlatformConnectionRow = typeof platformConnections.$inferSelect;

// contentItems.status mirrors the publish outcome once it's terminal
// (published or permanently failed) so the Review/Scheduled screens —
// which filter on contentItems.status, not publishTargets.status — stop
// showing an item the moment it's actually done, one way or the other.
// destination carries the article link + UTM values actually used for
// this publish (Spec 5 measurability) — null for platforms that don't
// tag a link (Facebook/Instagram today).
async function finalizePublished(
  publishTargetId: string,
  contentItemId: string,
  result: { id: string; url: string },
  destination: { url: string; utm: Record<string, string> } | null,
) {
  await db
    .update(publishTargets)
    .set({
      status: "published",
      publishedAt: new Date(),
      externalPostId: result.id,
      externalPostUrl: result.url,
      destinationUrl: destination?.url ?? null,
      utm: destination?.utm ?? null,
    })
    .where(eq(publishTargets.id, publishTargetId));
  await db.update(contentItems).set({ status: "published" }).where(eq(contentItems.id, contentItemId));
  await db.insert(publishLog).values({
    publishTargetId,
    eventType: "published",
    detail: { externalPostId: result.id, externalPostUrl: result.url },
  });
}

// Pinterest pins and Instagram carousels can't go out without an image,
// and only installed-in-a-room photos may be used (src/lib/assets.ts), so
// when render_image found none (needs_asset) the publish is skipped:
// failed once, terminally, with this reason — not retried, since retrying
// can't produce a photo. Thrown as PlatformValidationError so
// handleNonAuthFailure marks both the publish target and the item failed
// rather than leaving them stranded at failed_retrying.
const NO_INSTALLED_PHOTO_MESSAGE =
  "Skipped: no installed-in-a-room photo matches this article, and this platform needs an image. Add or tag a matching installed photo, regenerate the image, then reschedule.";

async function latestAssetNeedsPhoto(contentItemId: string): Promise<boolean> {
  const [latest] = await db
    .select({ status: contentAssets.status })
    .from(contentAssets)
    .where(eq(contentAssets.contentItemId, contentItemId))
    .orderBy(desc(contentAssets.createdAt))
    .limit(1);
  return latest?.status === "needs_asset";
}

async function handleNonAuthFailure(publishTargetId: string, contentItemId: string, err: unknown, forceTerminal = false) {
  const message = err instanceof Error ? err.message : String(err);
  // A validation error (bad request shape, rejected content) won't
  // improve on retry — a 5xx/network error might, so it stays
  // failed_retrying and the job's normal backoff schedule tries again.
  // Only the terminal "failed" case flips contentItems.status too —
  // failed_retrying is still an active, still-queued state as far as
  // the Scheduled screen is concerned. forceTerminal covers the one
  // other genuinely-dead case: an auth-classified error that recurred
  // after a successful token refresh — a real 401/403 that isn't
  // actually a stale-token problem (Pinterest's Trial-API-access
  // rejection is the discovered case), so retrying again with the same
  // fresh token would just fail the same way forever. Left as
  // failed_retrying, this used to strand the item at contentItems.status
  // "scheduled" forever with no live publish_target — the Scheduled page
  // then showed the misleading "Waiting for platform connection" for an
  // item whose connection was actually fine.
  const isTerminal = forceTerminal || err instanceof PlatformValidationError;
  const status = isTerminal ? "failed" : "failed_retrying";
  await db.update(publishTargets).set({ status, errorMessage: message }).where(eq(publishTargets.id, publishTargetId));
  if (isTerminal) {
    await db.update(contentItems).set({ status: "failed" }).where(eq(contentItems.id, contentItemId));
  }
  await db.insert(publishLog).values({ publishTargetId, eventType: "failed", detail: { message } });
}

// Exactly one refresh attempt per docs/PHASE_0_PLAN.md §5 — returns the
// new access token on success, or null if refresh doesn't apply / fails,
// which the caller treats as "give up, mark expired." Token rotation
// itself lives in src/lib/connection-refresh.ts, shared with the
// proactive daily refresh cron and the pre-publish freshness guard
// below — this is now a thin wrapper that also opens/clears the
// "needs reconnect" alert for this connection.
async function attemptRefresh(connection: PlatformConnectionRow): Promise<string | null> {
  const result = await refreshConnection(db, connection);
  if (result.ok) {
    await resolveReconnectAlert(db, connection.id);
    return result.accessToken;
  }
  if (result.reason === "no_refresh_token" || result.reason === "rejected") {
    await flagConnectionForReconnect(db, connection, result);
  }
  return null;
}

async function runPublishPost(job: Job) {
  const { publishTargetId } = job.payload as { publishTargetId: string };
  const [target] = await db.select().from(publishTargets).where(eq(publishTargets.id, publishTargetId)).limit(1);
  if (!target) {
    throw new NonRetryableJobError(`publish_target ${publishTargetId} not found`);
  }
  if (target.status === "canceled") {
    return; // edited after scheduling — nothing to publish, not an error
  }

  const [connection] = await db
    .select()
    .from(platformConnections)
    .where(eq(platformConnections.id, target.platformConnectionId))
    .limit(1);
  if (!connection) throw new NonRetryableJobError(`platform_connection ${target.platformConnectionId} not found`);

  // A connection already flagged needing reconnect blocks this publish
  // without burning the 24h staleness clock below or the job's own
  // retry budget — losing a human reconnect click shouldn't also lose
  // the content item. The GET handler catches HoldForReconnectError
  // and reschedules this job forward untouched; it resumes once the
  // OAuth callback flips the connection back to "connected".
  if (connection.status !== "connected") {
    throw new HoldForReconnectError(
      `${connection.platform} connection not connected (status: ${connection.status}) — held for reconnect`,
    );
  }

  // §5: independent of the job-level attempt budget, a publish_target
  // that's been due for over 24 hours without succeeding stops
  // auto-retrying — it needs Brendan's eyes, not another silent
  // attempt. Only reached once the connection itself is healthy, so
  // this is a genuinely stuck case, not one blocked on reconnect.
  const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
  if (Date.now() - target.scheduledAt.getTime() > STALE_AFTER_MS) {
    await db
      .update(publishTargets)
      .set({ status: "failed", errorMessage: "Stale: still unpublished 24h after its scheduled time" })
      .where(eq(publishTargets.id, target.id));
    await db.update(contentItems).set({ status: "failed" }).where(eq(contentItems.id, target.contentItemId));
    await db.insert(publishLog).values({
      publishTargetId: target.id,
      eventType: "failed",
      detail: { reason: "stale_over_24h" },
    });
    throw new NonRetryableJobError("publish_target stale (>24h past scheduled_at) — marked failed, needs attention");
  }

  const [item] = await db.select().from(contentItems).where(eq(contentItems.id, target.contentItemId)).limit(1);
  if (!item) throw new NonRetryableJobError(`content_item ${target.contentItemId} not found`);
  const [article] = await db.select().from(articles).where(eq(articles.id, item.articleId)).limit(1);
  if (!article) throw new NonRetryableJobError(`article ${item.articleId} not found`);

  // Spec P2 defense-in-depth: the generation-time no-repeat gate
  // (mostRecentLinkedInPost above) stops a fresh duplicate from being
  // generated, but a large pre-existing backlog of content_items created
  // before that gate (or before this cross-campaign fix) can still each
  // have their own publish_targets row queued up — nothing earlier in
  // the pipeline re-checks that at publish time. This is the last line
  // of defense: if another LinkedIn publish for the same article already
  // went out, or is queued to go out first, within the repost gap,
  // cancel (never delete) this redundant one instead of posting it
  // again.
  if (item.platform === "linkedin") {
    const gapDays = optionalEnvInt("LINKEDIN_REPOST_GAP_DAYS", DEFAULT_LINKEDIN_REPOST_GAP_DAYS);
    const earlier = await findEarlierLinkedInPublishForArticle(article.id, item.id, target.scheduledAt);
    if (earlier && isWithinLinkedInRepostGap(earlier.createdAt, new Date(), gapDays)) {
      await db.update(publishTargets).set({ status: "canceled" }).where(eq(publishTargets.id, target.id));
      await db.insert(publishLog).values({
        publishTargetId: target.id,
        eventType: "canceled",
        detail: {
          reason: "duplicate_linkedin_post_within_repost_gap",
          keptPublishTargetId: earlier.publishTargetId,
          keptContentItemId: earlier.contentItemId,
        },
      });
      console.log(
        JSON.stringify({
          event: "linkedin_duplicate_canceled_at_publish",
          articleId: article.id,
          canceledContentItemId: item.id,
          canceledPublishTargetId: target.id,
          keptContentItemId: earlier.contentItemId,
          keptPublishTargetId: earlier.publishTargetId,
        }),
      );
      return;
    }
  }

  // Proactive refresh: a publish never goes out on a token that's
  // already within 24h of expiry — refresh now rather than waiting for
  // the publish itself to fail with an auth error. Best-effort: a
  // failure here falls through to the normal publish attempt with
  // whatever token is currently stored, and the existing auth-error
  // retry path below still catches a genuinely expired token.
  const PROACTIVE_REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;
  if (connection.expiresAt && connection.expiresAt.getTime() - Date.now() < PROACTIVE_REFRESH_WINDOW_MS) {
    await attemptRefresh(connection);
  }

  const { SHOPIFY_SHOP_DOMAIN, SHOPIFY_BLOG_HANDLE } = requireEnv("SHOPIFY_SHOP_DOMAIN", "SHOPIFY_BLOG_HANDLE");
  const link = articlePublicUrl(SHOPIFY_SHOP_DOMAIN, SHOPIFY_BLOG_HANDLE, article.handle);

  await db.update(publishTargets).set({ status: "publishing" }).where(eq(publishTargets.id, target.id));

  // Set inside doPublish's pinterest/linkedin branches to the link +
  // UTM values actually used for this publish, so finalizePublished can
  // persist them (Spec 5) — stays null for Facebook/Instagram, which
  // don't tag a link.
  let destination: { url: string; utm: Record<string, string> } | null = null;

  const doPublish = async (accessToken: string) => {
    if (item.platform === "pinterest") {
      const [asset] = await db
        .select()
        .from(contentAssets)
        .where(and(eq(contentAssets.contentItemId, item.id), eq(contentAssets.status, "rendered")))
        .orderBy(desc(contentAssets.createdAt))
        .limit(1);
      if (!asset?.fileUrl) {
        if (await latestAssetNeedsPhoto(item.id)) throw new PlatformValidationError(NO_INSTALLED_PHOTO_MESSAGE);
        // Plain Error, not NonRetryableJobError: this is meant to be a
        // transient race against render_image, which normally finishes
        // well before the scheduled publish time — retrying (up to
        // publish_post's normal backoff budget) gives it room to catch
        // up instead of dying on the very first attempt. If the real
        // cause is content_assets stuck at needs_asset (no approved
        // photo tag match), retrying won't fix that either, but it'll
        // keep failing for a legible, still-diagnosable reason instead
        // of going failed_final after one shot.
        throw new Error("No rendered image for this pin yet — publish ran before render_image finished");
      }
      const copy = item.copyFields as { title: string; description: string; altText: string; suggestedBoard: string };
      const isTestBoard = copy.suggestedBoard === PINTEREST_TEST_BOARD_NAME;
      // Spec P7 defensive clamp: a legacy item generated before this
      // fix, or a reviewer's free-text edit, could still carry a board
      // name outside the fixed list — resolved to the nearest fixed
      // board rather than trusting it verbatim, same "never let a
      // near-miss create a new board" goal as sanitizeBoardName. The
      // manual test-board escape hatch is left untouched.
      const boardName = isTestBoard ? copy.suggestedBoard : resolvePinterestBoard(copy.suggestedBoard, article.tags);
      const boardPrivacy = isTestBoard ? "SECRET" : undefined;
      const boardId = await findOrCreateBoard(accessToken, boardName, boardPrivacy);
      const pinLink = withPinterestUtm(link, item.id);
      destination = {
        url: pinLink,
        utm: { source: "pinterest", medium: "social", campaign: "organic_pins", content: item.id },
      };
      return createPin(accessToken, {
        title: copy.title,
        description: copy.description,
        altText: copy.altText,
        link: pinLink,
        boardId,
        imageUrl: asset.fileUrl,
      });
    }
    if (item.platform === "facebook") {
      const copy = item.copyFields as { postText: string };
      return createPagePost(accessToken, connection.externalAccountId, { message: copy.postText, link });
    }
    if (item.platform === "linkedin") {
      const copy = item.copyFields as { postText: string; cta?: string };
      // Unlike Pinterest/Instagram, a missing image doesn't block this
      // publish — a LinkedIn post is already complete as a plain link
      // card, so a needs_asset (or not-yet-selected) row just means no
      // thumbnail this time, not a retry.
      const [asset] = await db
        .select()
        .from(contentAssets)
        .where(and(eq(contentAssets.contentItemId, item.id), eq(contentAssets.status, "rendered")))
        .orderBy(desc(contentAssets.createdAt))
        .limit(1);

      let thumbnail: string | undefined;
      if (asset?.fileUrl) {
        const imageResponse = await fetch(asset.fileUrl);
        if (imageResponse.ok) {
          const contentType = imageResponse.headers.get("content-type") ?? "image/jpeg";
          const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
          thumbnail = await uploadLinkedInImage(accessToken, connection.externalAccountId, imageBytes, contentType);
        }
        // A fetch/upload failure here falls back to no thumbnail rather
        // than failing the whole publish — same "post is still complete
        // without it" reasoning as a missing asset.
      }

      // Spec 1: every LinkedIn post ends with one CTA line and one
      // UTM-tagged link. The same tagged link is used both in the post
      // body text (composeLinkedInPost) and as the link card's source,
      // so a click on either path attributes the same way.
      //
      // copy.cta is only absent for content_items generated before this
      // field existed (already approved/scheduled under the old
      // pipeline, not something this change may touch per "changes
      // apply to new content only") — those publish exactly as they did
      // before, untagged, rather than erroring on a field they were
      // never generated with.
      const taggedLink = withLinkedInUtm(link, item.id);
      destination = copy.cta
        ? { url: taggedLink, utm: { source: "linkedin", medium: "social", campaign: "organic_posts", content: item.id } }
        : null;

      return createOrganizationPost(accessToken, connection.externalAccountId, {
        text: copy.cta ? composeLinkedInPost(copy.postText, copy.cta, taggedLink) : copy.postText,
        link: copy.cta ? taggedLink : link,
        linkTitle: article.title,
        thumbnail,
        thumbnailAltText: thumbnail ? article.title : undefined,
      });
    }
    if (item.platform === "instagram") {
      const renderedAssets = await db
        .select()
        .from(contentAssets)
        .where(and(eq(contentAssets.contentItemId, item.id), eq(contentAssets.status, "rendered")));
      if (renderedAssets.length === 0) {
        if (await latestAssetNeedsPhoto(item.id)) throw new PlatformValidationError(NO_INSTALLED_PHOTO_MESSAGE);
        // Same reasoning as the Pinterest branch above — retryable, not
        // a permanent failure on the first attempt.
        throw new Error("No rendered slides for this carousel yet — publish ran before render_image finished");
      }
      const copy = item.copyFields as { caption: string };
      const imageUrls = renderedAssets
        .sort((a, b) => {
          const ai = (a.renderParams as { slideIndex?: number } | null)?.slideIndex ?? 0;
          const bi = (b.renderParams as { slideIndex?: number } | null)?.slideIndex ?? 0;
          return ai - bi;
        })
        .map((a) => a.fileUrl!);
      return createInstagramCarousel(accessToken, connection.externalAccountId, { caption: copy.caption, imageUrls });
    }
    throw new NonRetryableJobError(`publish_post not implemented for ${item.platform} yet`);
  };

  const accessToken = await readSecret(db, connection.accessTokenVaultId);

  let firstError: unknown;
  try {
    const result = await doPublish(accessToken);
    await finalizePublished(target.id, target.contentItemId, result, destination);
    return;
  } catch (err) {
    firstError = err;
  }

  if (!(firstError instanceof PlatformAuthError)) {
    await handleNonAuthFailure(target.id, target.contentItemId, firstError);
    throw firstError instanceof PlatformValidationError
      ? new NonRetryableJobError((firstError as Error).message)
      : firstError;
  }

  // firstError was an auth error — try exactly one refresh + one retry.
  const refreshedToken = await attemptRefresh(connection).catch(() => null);
  if (refreshedToken) {
    try {
      const result = await doPublish(refreshedToken);
      await finalizePublished(target.id, target.contentItemId, result, destination);
      return;
    } catch (secondErr) {
      // An auth-classified error recurring against a token that was
      // just successfully refreshed isn't actually a stale-token
      // problem — treat it as terminal like a validation error, not
      // "will retry" (nothing about another refresh cycle would change
      // the outcome).
      await handleNonAuthFailure(target.id, target.contentItemId, secondErr, secondErr instanceof PlatformAuthError);
      throw secondErr instanceof PlatformValidationError || secondErr instanceof PlatformAuthError
        ? new NonRetryableJobError((secondErr as Error).message)
        : secondErr;
    }
  }

  // Refresh failed or didn't apply — stop retrying, mark the connection
  // expired, and pause this platform's other pending publishes instead
  // of letting them fail one at a time against the same dead token.
  await db.update(platformConnections).set({ status: "expired" }).where(eq(platformConnections.id, connection.id));
  await db
    .update(publishTargets)
    .set({ status: "failed_retrying", errorMessage: "auth expired — reconnect required" })
    .where(
      and(eq(publishTargets.platformConnectionId, connection.id), inArray(publishTargets.status, ["scheduled", "publishing"])),
    );
  await db.insert(publishLog).values({ publishTargetId: target.id, eventType: "failed", detail: { reason: "auth_expired" } });
  throw new NonRetryableJobError(`${connection.platform} auth expired, reconnect required`);
}

// Enqueued by app/api/cron/refresh-connections/route.ts (the proactive
// daily sweep) for any connection within its renewal window — a
// transient failure (5xx/network against the platform's OAuth
// endpoint) retries on refresh_token's normal backoff; a definitive one
// (missing or rejected refresh token) stops immediately, since retrying
// with the same bad/absent refresh token can't ever succeed.
async function runRefreshToken(job: Job) {
  const { connectionId } = job.payload as { connectionId: string };
  const [connection] = await db.select().from(platformConnections).where(eq(platformConnections.id, connectionId)).limit(1);
  if (!connection) throw new NonRetryableJobError(`platform_connection ${connectionId} not found`);

  const result = await refreshConnection(db, connection);
  if (result.ok) {
    await resolveReconnectAlert(db, connection.id);
    return;
  }
  if (result.reason === "not_applicable") return; // nothing to refresh for this platform
  if (result.reason === "transient") {
    throw new Error(`${connection.platform} refresh failed transiently: ${result.message}`);
  }
  await flagConnectionForReconnect(db, connection, result);
  throw new NonRetryableJobError(`${connection.platform} connection needs reconnecting (${result.reason})`);
}

async function dispatch(job: Job) {
  switch (job.jobType) {
    case "extract_article":
      return runExtractArticle(job);
    case "generate_content":
      return runGenerateContent(job);
    case "render_image":
      return runRenderImage(job);
    case "publish_post":
      return runPublishPost(job);
    case "refresh_token":
      return runRefreshToken(job);
    default:
      throw new NonRetryableJobError(`Unknown job type '${job.jobType}'`);
  }
}

// Vercel Cron always sends GET, not POST — vercel.json wires this path
// to fire on schedule, and a POST-only handler here 405s every time.
export async function GET(request: Request) {
  const { CRON_SECRET } = requireEnv("CRON_SECRET");
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  const claimed = await claimDueJobs(db, 5);
  const results = [];

  for (const job of claimed) {
    try {
      await dispatch(job);
      await markJobSucceeded(db, job.id);
      results.push({ id: job.id, jobType: job.jobType, outcome: "succeeded" });
    } catch (error) {
      if (error instanceof HoldForReconnectError) {
        // Not a failure of the job itself — blocked on a human
        // reconnect click. Reschedule forward without touching
        // attempt_count/last_error so it can wait indefinitely instead
        // of exhausting publish_post's normal backoff into
        // failed_final; it resumes once the connection reconnects.
        const HOLD_DELAY_MS = 60 * 60 * 1000;
        await db
          .update(jobs)
          .set({ status: "pending", runAt: new Date(Date.now() + HOLD_DELAY_MS), updatedAt: new Date() })
          .where(eq(jobs.id, job.id));
        results.push({ id: job.id, jobType: job.jobType, outcome: "held_for_reconnect" });
        continue;
      }
      const nonRetryable = error instanceof NonRetryableJobError;
      const message = error instanceof Error ? error.message : String(error);
      const outcome = await markJobFailed(db, job, message, nonRetryable);
      results.push({ id: job.id, jobType: job.jobType, outcome, error: message });
    }
  }

  // Unconditional, even when claimed is empty — "the cron is still
  // firing" is itself the signal an external monitor needs. Covers
  // "after every successful post" too, since posting only ever happens
  // from inside this loop; writeHeartbeat never throws, so this can't
  // turn a real job failure above into a 500 for the cron caller.
  await writeHeartbeat(db);

  return Response.json({ claimed: claimed.length, results });
}
