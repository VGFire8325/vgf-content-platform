// One-time backfill for Spec P7 (Dec 2026 review): "boards only from a
// fixed list of 6-8 in settings." Generation-time now writes a fixed
// board directly (see inferPinterestBoard in src/lib/tagging.ts, wired
// into app/api/cron/run-jobs/route.ts), but pins already generated
// before that fix can still carry the old free-text suggestedBoard —
// this remaps those while they're still editable (not yet published;
// an already-published pin's board can't be changed after the fact).
//
// Dry run by default: prints each item's old -> new board and writes
// nothing. Pass --apply to write. Never touches an already-published
// item, and never touches the manual "VGF Pinterest Test (Secret)"
// escape-hatch board name.
//
// Run with:
//   DATABASE_URL=... npx tsx scripts/backfill-pinterest-boards.ts          # dry run
//   DATABASE_URL=... npx tsx scripts/backfill-pinterest-boards.ts --apply  # writes
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client";
import { articles, contentItems } from "../src/db/schema";
import { resolvePinterestBoard } from "../src/lib/tagging";

const APPLY = process.argv.includes("--apply");
const NOT_YET_PUBLISHED_STATUSES = ["in_review", "approved", "scheduled"] as const;
const TEST_BOARD_NAME = "VGF Pinterest Test (Secret)";

async function main() {
  const rows = await db
    .select({ item: contentItems, articleTags: articles.tags })
    .from(contentItems)
    .innerJoin(articles, eq(contentItems.articleId, articles.id))
    .where(and(eq(contentItems.platform, "pinterest"), inArray(contentItems.status, NOT_YET_PUBLISHED_STATUSES)));

  console.log(`${rows.length} not-yet-published Pinterest content_item(s) to check.\n`);

  let updated = 0;
  for (const { item, articleTags } of rows) {
    const copy = item.copyFields as { suggestedBoard: string };
    if (copy.suggestedBoard === TEST_BOARD_NAME) continue;

    const resolved = resolvePinterestBoard(copy.suggestedBoard, articleTags);
    if (resolved === copy.suggestedBoard) continue;

    updated += 1;
    console.log(`  ${item.id}  "${copy.suggestedBoard}"  ->  "${resolved}"`);
    if (APPLY) {
      await db.update(contentItems).set({ copyFields: { ...copy, suggestedBoard: resolved } }).where(eq(contentItems.id, item.id));
    }
  }

  console.log(`\n${updated} item(s) ${APPLY ? "updated" : "would be updated"}` + (APPLY ? "." : " — pass --apply to write."));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
