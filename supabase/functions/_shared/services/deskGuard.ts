// Course Desk helpers shared by the communities and comments functions. Ordinary communities never call these.
import type { SupabaseClient } from "../auth.ts";

/** True while the member's mute is active. Fails closed: a lookup error throws instead of allowing the action. */
export async function isMuted(supabase: SupabaseClient, communityId: number, userId: number): Promise<boolean> {
  const { data, error } = await supabase.from("community_members").select("muted_until")
    .eq("community_id", communityId).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  const t = data?.muted_until ? Date.parse(data.muted_until) : NaN;
  return Number.isFinite(t) && t > Date.now();
}

/** Records a member's first meaningful action in a desk (once per member). Never throws. */
export async function trackDeskFirstAction(supabase: SupabaseClient, communityId: number, userId: number) {
  try {
    await supabase.rpc("community_track", { p_community: communityId, p_user: userId, p_kind: "first_action" });
  } catch { /* analytics must never break the action */ }
}
