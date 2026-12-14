// Shared opportunity helpers: hydrate relations, explain a match from DECLARED data only, shape the public payload.
// user_signals is never read. Verification is always shown as-is; nothing here upgrades "unverified" to "confirmed".
import type { SupabaseClient } from "../auth.ts";

export const OPP_KINDS = ["scholarship", "internship", "job", "freelance", "mentorship", "collaboration", "competition", "event", "service_request", "learning"];
export const SOURCE_TYPES = ["user", "business", "community", "curated_external", "platform"];
export const APPLY_METHODS = ["external_link", "in_app", "contact"];
export const LOCATION_MODES = ["remote", "on_campus", "in_person", "hybrid"];
export const VERIFICATIONS = ["verified", "unverified", "self_reported", "rejected"];

export const VERIFICATION_LABEL: Record<string, string> = {
  verified: "Verified by Anaija",
  unverified: "Not yet verified",
  self_reported: "Reported by the poster, not verified by Anaija",
  rejected: "Rejected",
};

export interface Rel {
  skills: { id: number; label: string; required: boolean }[];
  interests: { id: number; label: string }[];
  seek_kinds: { id: number; label: string }[];
}
export interface Reason { code: string; label: string }

export async function hydrate(supabase: SupabaseClient, ids: number[]): Promise<Map<number, Rel>> {
  const m = new Map<number, Rel>();
  for (const id of ids) m.set(id, { skills: [], interests: [], seek_kinds: [] });
  if (!ids.length) return m;
  const [s, i, k] = await Promise.all([
    supabase.from("opportunity_skills").select("opportunity_id, required, skill:opp_skills(id, label)").in("opportunity_id", ids),
    supabase.from("opportunity_interests").select("opportunity_id, interest:opp_interests(id, label)").in("opportunity_id", ids),
    supabase.from("opportunity_seek_kinds").select("opportunity_id, seek:opp_seek_kinds(id, label)").in("opportunity_id", ids),
  ]);
  for (const r of [s, i, k]) if (r.error) throw r.error;
  for (const r of (s.data ?? []) as any[]) if (r.skill) m.get(r.opportunity_id)?.skills.push({ id: r.skill.id, label: r.skill.label, required: !!r.required });
  for (const r of (i.data ?? []) as any[]) if (r.interest) m.get(r.opportunity_id)?.interests.push({ id: r.interest.id, label: r.interest.label });
  for (const r of (k.data ?? []) as any[]) if (r.seek) m.get(r.opportunity_id)?.seek_kinds.push({ id: r.seek.id, label: r.seek.label });
  return m;
}

export interface MatchCtx {
  inst: number | null;
  unitChain: Set<number>;
  enabled: boolean;
  declared: boolean;
  interests: Set<number>;
  seeking: Set<number>;
  skills: { id: number; stance: string }[];
}

export async function loadMatchCtx(supabase: SupabaseClient, userId: number): Promise<MatchCtx> {
  const { data: u, error } = await supabase.from("users").select("institution_id, academic_unit_id").eq("id", userId).maybeSingle();
  if (error) throw error;
  const unitChain = new Set<number>();
  if (u?.academic_unit_id) {
    unitChain.add(u.academic_unit_id as number);
    const { data: unit } = await supabase.from("academic_units").select("parent_id").eq("id", u.academic_unit_id).maybeSingle();
    if (unit?.parent_id) unitChain.add(unit.parent_id as number);
  }
  const { data: pz, error: pe } = await supabase.from("user_personalization").select("personalization_enabled").eq("user_id", userId).maybeSingle();
  if (pe) throw pe;
  const enabled = pz?.personalization_enabled ?? true;
  const ctx: MatchCtx = {
    inst: (u?.institution_id as number | null) ?? null, unitChain, enabled, declared: false,
    interests: new Set(), seeking: new Set(), skills: [],
  };
  if (!enabled) return ctx;
  const [i, s, k] = await Promise.all([
    supabase.from("user_interests").select("interest_id").eq("user_id", userId),
    supabase.from("user_seeking").select("seek_id").eq("user_id", userId),
    supabase.from("user_skills").select("skill_id, stance").eq("user_id", userId),
  ]);
  for (const r of [i, s, k]) if (r.error) throw r.error;
  ctx.interests = new Set((i.data ?? []).map((r: any) => r.interest_id as number));
  ctx.seeking = new Set((s.data ?? []).map((r: any) => r.seek_id as number));
  ctx.skills = (k.data ?? []).map((r: any) => ({ id: r.skill_id as number, stance: r.stance as string }));
  ctx.declared = ctx.interests.size + ctx.seeking.size + ctx.skills.length > 0;
  return ctx;
}

const W = { seek: 0.30, skill: 0.25, learn: 0.15, interest: 0.20, unit: 0.15, campus: 0.05 };
const names = (a: { label: string }[]) => a.slice(0, 3).map((x) => x.label).join(", ");

/** eligible=false means the opportunity is restricted to a unit the viewer is not known to be in: hide it, never guess. */
export function explain(o: any, rel: Rel, ctx: MatchCtx): { eligible: boolean; score: number; reasons: Reason[] } {
  if (o.eligible_unit_id && !ctx.unitChain.has(o.eligible_unit_id as number)) return { eligible: false, score: 0, reasons: [] };
  const reasons: Reason[] = [];
  let score = 0;
  if (o.eligible_unit_id) { reasons.push({ code: "eligible_unit", label: "Targeted at your department or faculty" }); score += W.unit; }
  if (o.institution_id && ctx.inst && o.institution_id === ctx.inst) { reasons.push({ code: "campus", label: "From your campus" }); score += W.campus; }
  if (ctx.enabled && ctx.declared) {
    const seek = rel.seek_kinds.filter((x) => ctx.seeking.has(x.id));
    if (seek.length) { reasons.push({ code: "seeking_match", label: `Fits what you're looking for: ${names(seek)}` }); score += W.seek; }
    const has = rel.skills.filter((x) => ctx.skills.some((s) => s.id === x.id && (s.stance === "practising" || s.stance === "offering")));
    if (has.length) { reasons.push({ code: "skill_match", label: `Uses a skill you say you have: ${names(has)}` }); score += W.skill; }
    const learn = rel.skills.filter((x) => ctx.skills.some((s) => s.id === x.id && (s.stance === "learning" || s.stance === "want_to_learn")));
    if (learn.length) { reasons.push({ code: "learning_match", label: `Builds a skill you want to learn: ${names(learn)}` }); score += W.learn; }
    const ints = rel.interests.filter((x) => ctx.interests.has(x.id));
    if (ints.length) { reasons.push({ code: "interest_match", label: `Matches your interest in ${names(ints)}` }); score += W.interest; }
  }
  return { eligible: true, score: Math.round(score * 1e4) / 1e4, reasons };
}

export function shapePublic(o: any, rel: Rel | undefined, x: { reasons: Reason[]; saved: boolean }) {
  return {
    id: o.id, kind: o.kind, title: o.title, summary: o.summary, requirements: o.requirements ?? null,
    provider_name: o.provider_name ?? null, source_type: o.source_type, source_url: o.source_url ?? null,
    provenance: o.provenance,
    verification: o.verification, verification_label: VERIFICATION_LABEL[o.verification] ?? o.verification,
    verified_at: o.verification === "verified" ? o.verified_at ?? null : null,
    apply_method: o.apply_method, apply_url: o.apply_url ?? null,
    location_mode: o.location_mode ?? null, location_text: o.location_text ?? null,
    opens_at: o.opens_at ?? null, expires_at: o.expires_at ?? null, is_rolling: !!o.is_rolling,
    skills: rel?.skills ?? [], interests: rel?.interests ?? [], seek_kinds: rel?.seek_kinds ?? [],
    reasons: x.reasons, saved: x.saved,
  };
}
