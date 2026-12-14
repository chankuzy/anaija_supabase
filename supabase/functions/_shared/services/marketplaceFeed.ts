import type { SupabaseClient } from "../auth.ts";
import { batchAttachAudio } from "./audioAssetService.ts";
import { formatListing, getBookmarkedIds, getLikedIds } from "./feedService.ts";

const PAGE_SIZE = 20;
export const MARKET_SORTS = ["relevance", "newest", "price_asc", "price_desc"] as const;
export type MarketSort = (typeof MARKET_SORTS)[number];

export interface MarketplaceOpts {
  institutionId?: number;
  categoryId?: number;
  subtype?: string;
  minPrice?: number;
  maxPrice?: number;
  condition?: string;
  cursor?: string | null;
  listingType?: string;
  sort?: string;
}

interface Row {
  post_id: number;
  feat: number;
  score: string;
  ts: string;
  price: number;
}
interface Cursor {
  s: MarketSort;
  id: number;
  feat: number;
  score: string;
  ts: string;
  price: number;
}

const finite = (n: number | undefined) => (n !== undefined && Number.isFinite(n) ? n : null);

// The cursor carries the last row's sort values plus its id, so every sort pages by keyset (no skips, no repeats).
// A cursor from another sort, or an old id-only one, is ignored and the list starts from the top.
function decode(raw: string | null | undefined, sort: MarketSort): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(atob(raw));
    if (c && c.s === sort && Number.isInteger(c.id)) return c as Cursor;
  } catch {
    /* fall through */
  }
  return null;
}

const SELECT =
  "*, user:users!posts_user_id_foreign(id, name, username, avatar_key, avatar, institution_id, allow_story_sharing), media:post_media(*), listingDetail:listing_details!inner(*)";

export async function getMarketplacePage(
  supabase: SupabaseClient,
  userId: number,
  cdnBase: string,
  opts: MarketplaceOpts,
) {
  const sort: MarketSort = (MARKET_SORTS as readonly string[]).includes(opts.sort ?? "")
    ? (opts.sort as MarketSort)
    : "relevance";
  const cursor = decode(opts.cursor, sort);
  const minPrice = finite(opts.minPrice);
  const maxPrice = finite(opts.maxPrice);

  const { data, error } = await supabase.rpc("marketplace_page", {
    p_sort: sort,
    p_cursor: cursor ? { id: cursor.id, feat: cursor.feat, score: cursor.score, ts: cursor.ts, price: cursor.price } : null,
    p_limit: PAGE_SIZE + 1,
    p_type: opts.listingType ?? null,
    p_subtype: opts.subtype ?? null,
    p_condition: opts.condition ?? null,
    p_min_minor: minPrice === null ? null : Math.round(minPrice * 100),
    p_max_minor: maxPrice === null ? null : Math.round(maxPrice * 100),
    p_institution: finite(opts.institutionId),
    p_category: finite(opts.categoryId),
  });
  if (error) throw error;

  const rows = (data ?? []) as Row[];
  const hasMore = rows.length > PAGE_SIZE;
  const pageRows = rows.slice(0, PAGE_SIZE);
  if (pageRows.length === 0) return { listings: [], next_cursor: null, has_more: false };

  const ids = pageRows.map((r) => r.post_id);
  const { data: posts, error: postsErr } = await supabase.from("posts").select(SELECT).in("id", ids);
  if (postsErr) throw postsErr;

  // Keep the order the SQL decided; a post that vanished between the two queries is just skipped.
  const byId = new Map<number, any>((posts ?? []).map((p: any) => [p.id, p]));
  const page = ids.map((id) => byId.get(id)).filter(Boolean);

  await batchAttachAudio(supabase, page);

  const authorIds = [...new Set(page.map((p: any) => p.user_id))];
  const postIds = page.map((p: any) => p.id);

  const [followingSet, likedSet, bookmarkedSet] = await Promise.all([
    (async () => {
      const set = new Set<number>();
      if (authorIds.length) {
        const { data: follows } = await supabase
          .from("follows")
          .select("following_id")
          .eq("follower_id", userId)
          .in("following_id", authorIds);
        for (const f of follows ?? []) set.add(f.following_id);
      }
      return set;
    })(),
    getLikedIds(supabase, userId, postIds),
    getBookmarkedIds(supabase, userId, postIds),
  ]);

  const listings = await Promise.all(
    page.map((p: any) =>
      formatListing(supabase, p, cdnBase, followingSet.has(p.user_id), likedSet.has(p.id), bookmarkedSet.has(p.id)),
    ),
  );

  const last = pageRows[pageRows.length - 1];
  const next: Cursor = { s: sort, id: last.post_id, feat: last.feat, score: last.score, ts: last.ts, price: last.price };
  return {
    listings,
    next_cursor: hasMore ? btoa(JSON.stringify(next)) : null,
    has_more: hasMore,
  };
}
