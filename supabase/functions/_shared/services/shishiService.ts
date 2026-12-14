import type { SupabaseClient } from "../auth.ts";

/** Fire-and-forget reward. Never throws: a reward failure must never break the user's real action. */
export async function awardShishi(
  supabase: SupabaseClient, userId: number, rule: string, refType: string, refId: string | number,
): Promise<{ awarded: boolean; reason?: string }> {
  try {
    const { data, error } = await supabase.rpc("shishi_award", {
      p_user: userId, p_rule: rule, p_ref_type: refType, p_ref_id: String(refId),
      p_idem: `award:${rule}:${userId}:${refType}:${refId}`,
    });
    if (error) { console.error("[shishi] award failed", rule, error.message); return { awarded: false, reason: "error" }; }
    return { awarded: data?.awarded === true, reason: data?.reason };
  } catch (e) {
    console.error("[shishi] award threw", rule, e);
    return { awarded: false, reason: "error" };
  }
}

const lagosDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date());

/**
 * One award per user per Lagos day, however many qualifying actions happen (the day is the reference, so the
 * idempotency key repeats). Call ONLY after the action has passed its own server-side quality checks.
 * Never throws; a no-op while the economy is off or the rule is inactive.
 */
export function awardDailyParticipation(supabase: SupabaseClient, userId: number) {
  return awardShishi(supabase, userId, "participation.daily", "day", lagosDay());
}

/** Keeps a side-effect alive after the response is sent (Supabase EdgeRuntime), and swallows its errors. */
export function background(p: Promise<unknown>) {
  const safe = p.catch((e) => console.error("[shishi] background task failed", e));
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(safe);
}

// ── participation quality gates ─────────────────────────────────────────────────────────────────
// DEV DEFAULTS, not policy. Raw likes, shares, views and app opens never reach this code.
export const QUALITY = {
  postMinChars: 20,
  postMinWords: 3,
  commentMinChars: 30,
  commentMinWords: 4,
  postDuplicateLookback: 8,
  commentDuplicateLookback: 10,
};

const RULE = "participation.daily";
const CAP_REASONS = new Set(["daily_cap", "weekly_cap", "user_cap", "budget_exhausted"]);

// Text that counts toward "meaningful": links, @mentions, #hashtags, emoji and punctuation are stripped.
const norm = (s: string) =>
  s.toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[@#]\w+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function meaningful(text: string, minChars: number, minWords: number): boolean {
  const n = norm(text);
  return n.length >= minChars && new Set(n.split(" ")).size >= minWords;
}

// Is the participation rule live? Cached 30s per isolate so an off economy costs almost nothing.
let live: { v: boolean; at: number } | null = null;
async function participationLive(supabase: SupabaseClient): Promise<boolean> {
  if (live && Date.now() - live.at < 30_000) return live.v;
  const [{ data: cfg }, { data: rule }] = await Promise.all([
    supabase.from("shishi_config").select("value").eq("key", "economy_enabled").maybeSingle(),
    supabase.from("shishi_reward_rules").select("active").eq("key", RULE).maybeSingle(),
  ]);
  const v = cfg?.value === true && rule?.active === true;
  live = { v, at: Date.now() };
  return v;
}

// Users already settled for today in this isolate (awarded, or capped): skip all further work.
const settled = new Map<number, string>();
async function award(supabase: SupabaseClient, userId: number) {
  const day = lagosDay();
  const r = await awardDailyParticipation(supabase, userId);
  if (r.awarded || (r.reason && CAP_REASONS.has(r.reason))) {
    if (settled.size > 5000) settled.clear();
    settled.set(userId, day);
  }
}
const isSettled = (userId: number) => settled.get(userId) === lagosDay();

/** Call after a post/listing has been fully created. Never throws. */
export async function rewardPost(
  supabase: SupabaseClient, userId: number,
  post: { id: number; caption: string | null; hasMedia: boolean; hasStructured: boolean },
) {
  try {
    if (!(await participationLive(supabase)) || isSettled(userId)) return;
    const caption = post.caption ?? "";
    const ok = post.hasStructured || post.hasMedia || meaningful(caption, QUALITY.postMinChars, QUALITY.postMinWords);
    if (!ok) return;
    const cap = norm(caption);
    if (cap) {
      const { data } = await supabase.from("posts").select("caption").eq("user_id", userId).neq("id", post.id)
        .order("id", { ascending: false }).limit(QUALITY.postDuplicateLookback);
      if ((data ?? []).some((r: any) => norm(r.caption ?? "") === cap)) return;
    }
    await award(supabase, userId);
  } catch (e) {
    console.error("[shishi] rewardPost failed", e);
  }
}

/** Call after a comment/answer has been saved. Own-content and repeated comments never qualify. Never throws. */
export async function rewardComment(
  supabase: SupabaseClient, userId: number,
  c: { id: number; body: string; postOwnerId: number | null; parentOwnerId: number | null },
) {
  try {
    if (!(await participationLive(supabase)) || isSettled(userId)) return;
    if (c.postOwnerId === userId || c.parentOwnerId === userId) return;
    if (!meaningful(c.body, QUALITY.commentMinChars, QUALITY.commentMinWords)) return;
    const body = norm(c.body);
    const { data } = await supabase.from("comments").select("body").eq("user_id", userId).neq("id", c.id)
      .order("id", { ascending: false }).limit(QUALITY.commentDuplicateLookback);
    if ((data ?? []).some((r: any) => norm(r.body ?? "") === body)) return;
    await award(supabase, userId);
  } catch (e) {
    console.error("[shishi] rewardComment failed", e);
  }
}
