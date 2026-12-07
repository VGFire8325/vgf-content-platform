-- Rebuilds the reporting views from migration 0015 for post_stats's
-- new two-fixed-snapshot-per-post shape (migration 0017: milestone
-- 'day_7' | 'day_30' replaces one "latest capture" row per post).
-- post_performance now shows both milestones side by side as
-- day_7_*/day_30_* column pairs instead of one "latest" set, so a
-- reviewer can compare a post's 7-day and 30-day numbers directly
-- without a second query. Still read-only/additive and not modeled in
-- src/db/schema.ts, same as 0015 — CREATE OR REPLACE VIEW never
-- touches table data. Both views are dropped and recreated rather than
-- CREATE OR REPLACE'd in place — Postgres allows CREATE OR REPLACE
-- VIEW to add trailing columns but not rename/restructure existing
-- ones, and these column names change. post_performance_by_tag is
-- dropped first since it SELECTs from post_performance.
DROP VIEW IF EXISTS post_performance_by_tag;
DROP VIEW IF EXISTS post_performance;

CREATE VIEW post_performance AS
SELECT
  pt.id AS publish_target_id,
  ci.id AS content_item_id,
  ci.platform,
  ci.content_type,
  ci.topic_tag,
  ci.audience_tag,
  ci.format_tag,
  ci.hook_type,
  ci.platform_fit,
  CASE ci.content_type
    WHEN 'pinterest_pin' THEN ci.copy_fields ->> 'title'
    WHEN 'ig_carousel' THEN ci.copy_fields ->> 'caption'
    ELSE split_part(ci.copy_fields ->> 'postText', E'\n', 1)
  END AS headline,
  a.title AS article_title,
  a.handle AS article_handle,
  a.tags AS article_tags,
  pt.published_at,
  pt.external_post_url,
  day7.captured_on AS day_7_captured_on,
  day7.age_days AS day_7_age_days,
  day7.impressions AS day_7_impressions,
  day7.saves AS day_7_saves,
  day7.clicks AS day_7_clicks,
  day7.outbound_clicks AS day_7_outbound_clicks,
  day7.reactions AS day_7_reactions,
  day7.comments AS day_7_comments,
  day7.reposts AS day_7_reposts,
  day7.engagements AS day_7_engagements,
  day30.captured_on AS day_30_captured_on,
  day30.age_days AS day_30_age_days,
  day30.impressions AS day_30_impressions,
  day30.saves AS day_30_saves,
  day30.clicks AS day_30_clicks,
  day30.outbound_clicks AS day_30_outbound_clicks,
  day30.reactions AS day_30_reactions,
  day30.comments AS day_30_comments,
  day30.reposts AS day_30_reposts,
  day30.engagements AS day_30_engagements
FROM publish_targets pt
JOIN content_items ci ON ci.id = pt.content_item_id
JOIN articles a ON a.id = ci.article_id
LEFT JOIN post_stats day7 ON day7.publish_target_id = pt.id AND day7.milestone = 'day_7'
LEFT JOIN post_stats day30 ON day30.publish_target_id = pt.id AND day30.milestone = 'day_30'
WHERE pt.status = 'published';

--> statement-breakpoint

-- Same tag-dimension aggregation as 0015, now with milestone as an
-- extra grouping column instead of silently picking one snapshot —
-- each platform x tag_type x tag_value combination gets one row per
-- milestone, so day_7 and day_30 aggregates stay comparable instead
-- of being blended together.
CREATE VIEW post_performance_by_tag AS
WITH tagged AS (
  SELECT platform, 'topic_tag' AS tag_type, topic_tag AS tag_value, 'day_7' AS milestone, day_7_impressions AS impressions, day_7_saves AS saves, day_7_clicks AS clicks FROM post_performance
  UNION ALL
  SELECT platform, 'topic_tag', topic_tag, 'day_30', day_30_impressions, day_30_saves, day_30_clicks FROM post_performance
  UNION ALL
  SELECT platform, 'audience_tag', audience_tag, 'day_7', day_7_impressions, day_7_saves, day_7_clicks FROM post_performance
  UNION ALL
  SELECT platform, 'audience_tag', audience_tag, 'day_30', day_30_impressions, day_30_saves, day_30_clicks FROM post_performance
  UNION ALL
  SELECT platform, 'format_tag', format_tag, 'day_7', day_7_impressions, day_7_saves, day_7_clicks FROM post_performance
  UNION ALL
  SELECT platform, 'format_tag', format_tag, 'day_30', day_30_impressions, day_30_saves, day_30_clicks FROM post_performance
  UNION ALL
  SELECT platform, 'hook_type', hook_type, 'day_7', day_7_impressions, day_7_saves, day_7_clicks FROM post_performance
  UNION ALL
  SELECT platform, 'hook_type', hook_type, 'day_30', day_30_impressions, day_30_saves, day_30_clicks FROM post_performance
)
SELECT
  platform,
  tag_type,
  tag_value,
  milestone,
  count(*) AS post_count,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY impressions) AS median_impressions,
  sum(impressions) AS total_impressions,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY saves) AS median_saves,
  sum(saves) AS total_saves,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY clicks) AS median_clicks,
  sum(clicks) AS total_clicks,
  avg((coalesce(impressions, 0) = 0)::int)::numeric AS zero_impressions_share
FROM tagged
GROUP BY platform, tag_type, tag_value, milestone
ORDER BY platform, tag_type, tag_value, milestone;
