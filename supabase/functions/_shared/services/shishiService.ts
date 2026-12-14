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
