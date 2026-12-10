// One-time backfill for Spec P3 (Dec 2026 review): "no published
// LinkedIn post ever linked to the site." Root cause turned out not to
// be a bug in the publish-time link logic (app/api/cron/run-jobs/route.ts
// already composes the CTA + UTM link correctly whenever copy.cta is
// present) — it's that the `cta` field didn't exist until 2026-10-08
// (Spec 1), and the pipeline has mostly been draining a pre-existing
// backlog of content_items generated before that, which can never get
// a link retroactively added once published (LinkedIn posts aren't
// edited after the fact here). This fixes the part of that backlog that
// CAN still get one: items not yet published.
//
// For each LinkedIn content_item still awaiting publish (in_review,
// approved, or scheduled — never published, never touches a live post)
// whose copyFields has no `cta`, asks the model for just that one
// field via editPlatformPost (postText/angle left untouched), then
// re-runs the claim-grounding check on the result so a flaggedClaims
// backfill isn't skipped just because this ran outside the normal
// generation path.
//
// Dry run by default: prints what it would write and writes nothing.
// Pass --apply to write. Never touches publish_targets, jobs, or
// anything already published — this only fills a gap in copyFields.
//
// Run with:
//   DATABASE_URL=... ANTHROPIC_API_KEY=... npx tsx scripts/backfill-linkedin-cta.ts          # dry run
//   DATABASE_URL=... ANTHROPIC_API_KEY=... npx tsx scripts/backfill-linkedin-cta.ts --apply  # writes
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../src/db/client";
import { articleExtractions, articles, contentItems } from "../src/db/schema";
import { createAnthropicClient } from "../src/lib/anthropic";
import { requireEnv } from "../src/lib/env";
import { editPlatformPost, groundPosts, type LinkedinPost } from "../src/lib/generation";

const APPLY = process.argv.includes("--apply");

const NOT_YET_PUBLISHED_STATUSES = ["in_review", "approved", "scheduled"] as const;

const ADD_CTA_INSTRUCTION =
  "Add a cta field: one short, benefit-led call-to-action sentence (e.g. \"See which placement fits your room\" or \"Compare the options before you choose\") naming what the reader gets by clicking through. Never a generic \"learn more,\" and never a link itself. Do not change postText or angle.";

async function main() {
  const { ANTHROPIC_API_KEY } = requireEnv("ANTHROPIC_API_KEY");
  const client = createAnthropicClient(ANTHROPIC_API_KEY);

  const rows = await db
    .select({ item: contentItems, articleTitle: articles.title, articleId: articles.id })
    .from(contentItems)
    .innerJoin(articles, eq(contentItems.articleId, articles.id))
    .where(
      and(
        eq(contentItems.platform, "linkedin"),
        inArray(contentItems.status, NOT_YET_PUBLISHED_STATUSES),
        sql`not (${contentItems.copyFields} ? 'cta')`,
      ),
    );

  console.log(`${rows.length} not-yet-published LinkedIn content_item(s) missing a cta field.\n`);

  let updated = 0;
  for (const { item, articleTitle, articleId } of rows) {
    const copy = item.copyFields as { postText: string; angle: string };
    const edited = (await editPlatformPost(client, "linkedin", copy, ADD_CTA_INSTRUCTION)) as LinkedinPost;

    const [extraction] = await db
      .select()
      .from(articleExtractions)
      .where(eq(articleExtractions.articleId, articleId))
      .orderBy(desc(articleExtractions.createdAt))
      .limit(1);
    const flaggedClaims = extraction
      ? (await groundPosts(client, "linkedin", [edited], extraction.supportedClaims as string[]))[0] ?? []
      : ((item.copyFields as { flaggedClaims?: string[] }).flaggedClaims ?? []);

    console.log(`  ${item.id}  "${articleTitle}"  [${item.status}]  ->  cta: "${edited.cta}"`);
    if (flaggedClaims.length > 0) {
      console.log(`      flagged claims: ${flaggedClaims.join("; ")}`);
    }

    updated += 1;
    if (APPLY) {
      await db
        .update(contentItems)
        .set({ copyFields: { ...copy, cta: edited.cta, flaggedClaims } })
        .where(eq(contentItems.id, item.id));
    }
  }

  console.log(`\n${updated} item(s) ${APPLY ? "updated" : "would be updated"}` + (APPLY ? "." : " — pass --apply to write."));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
