// Declared-data people matching. SQL (declared_people_candidates) supplies evidence built ONLY from what people
// declared (academic ids, interests, skills with stance, goals, offers); this module scores and explains it.
// user_signals is never read. An "offering" skill is shown as something the person SAYS they offer, never as verified.
import type { SupabaseClient } from "../auth.ts";

export interface DeclaredCandidate {
  uid: number; reasons: string[]; same_department: boolean; same_programme: boolean;
  shared_interests: number; shared_skills: number; offers_match: number; teaches_match: number;
  detail: { interests?: string[]; skills?: string[]; teaches?: string[]; offers?: string[] } | null;
}
export interface MatchReason { code: string; label: string }
export interface ScoredDeclared { uid: number; score: number; reason: string; reasons: MatchReason[] }

export interface DeclaredPeopleConfig {
  size: number; min_score: number; jitter: number;
  weights: { department: number; programme: number; interest: number; skill: number; seek: number; teach: number };
}

export const DEFAULT_DECLARED: DeclaredPeopleConfig = {
  size: 12, min_score: 0.15, jitter: 0.02,
  weights: { department: 0.20, programme: 0.14, interest: 0.20, skill: 0.24, seek: 0.22, teach: 0.26 },
};

let cache: { at: number; cfg: DeclaredPeopleConfig } | null = null;

// Tuning is an UPDATE on feed_config (key 'declared_people'), same 60s cache as the feed engine.
export async function loadDeclaredConfig(supabase: SupabaseClient, ttlMs = 60_000): Promise<DeclaredPeopleConfig> {
  if (cache && Date.now() - cache.at < ttlMs) return cache.cfg;
  const { data, error } = await supabase.from("feed_config").select("value").eq("key", "declared_people").maybeSingle();
  if (error) {
    console.error("[declared-people] config load failed, using cached/default:", error.message);
    return cache?.cfg ?? DEFAULT_DECLARED;
  }
  const v = (data?.value ?? {}) as Partial<DeclaredPeopleConfig>;
  const cfg: DeclaredPeopleConfig = {
    ...DEFAULT_DECLARED, ...v, weights: { ...DEFAULT_DECLARED.weights, ...(v.weights ?? {}) },
  };
  cache = { at: Date.now(), cfg };
  return cfg;
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const PRIORITY = [
  "teaches_what_you_learn", "offers_what_you_seek", "shares_skill", "shares_interest", "same_programme", "same_department",
];

function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 10000) / 10000;
}

const list = (a: string[] | undefined) => (a ?? []).slice(0, 3).join(", ");

function labelFor(code: string, c: DeclaredCandidate): string {
  const d = c.detail ?? {};
  switch (code) {
    case "same_department": return "In your department";
    case "same_programme": return "On your programme";
    case "shares_interest": return `Shares your interest in ${list(d.interests)}`;
    case "shares_skill": return `Also into ${list(d.skills)}`;
    case "offers_what_you_seek": return `Offers ${list(d.offers)}, which fits what you're looking for`;
    case "teaches_what_you_learn": return `Says they can help with ${list(d.teaches)}`;
    default: return "";
  }
}

export function scoreDeclared(c: DeclaredCandidate, cfg: DeclaredPeopleConfig, seed: string): ScoredDeclared {
  const w = cfg.weights, has = new Set(c.reasons);
  const parts: Record<string, number> = {
    same_department: has.has("same_department") ? w.department : 0,
    same_programme: has.has("same_programme") ? w.programme : 0,
    shares_interest: has.has("shares_interest") ? w.interest * clamp01(c.shared_interests / 3) : 0,
    shares_skill: has.has("shares_skill") ? w.skill * clamp01(c.shared_skills / 2) : 0,
    offers_what_you_seek: has.has("offers_what_you_seek") ? w.seek * clamp01(c.offers_match) : 0,
    teaches_what_you_learn: has.has("teaches_what_you_learn") ? w.teach * clamp01(c.teaches_match) : 0,
  };
  const ordered = PRIORITY.filter((r) => has.has(r));
  const reason = [...ordered].sort((a, b) => parts[b] - parts[a])[0] ?? "same_department";
  const jitter = (hash01(`${seed}:${c.uid}`) - 0.5) * 2 * cfg.jitter;
  const score = Object.values(parts).reduce((a, b) => a + b, 0) + jitter;
  return {
    uid: c.uid,
    score: Math.round(score * 1e4) / 1e4,
    reason,
    reasons: ordered.map((code) => ({ code, label: labelFor(code, c) })),
  };
}

/** Greedy pick: highest score first, mild penalty for repeating the leading reason so the list feels varied. */
export function pickGroup(scored: ScoredDeclared[], size: number, minScore: number, minGroup: number): ScoredDeclared[] {
  const pool = scored.filter((s) => s.score >= minScore);
  const out: ScoredDeclared[] = [];
  const used = new Set<string>();
  while (out.length < size && pool.length) {
    let bi = 0, bv = -Infinity;
    pool.forEach((s, i) => { const v = s.score - (used.has(s.reason) ? 0.05 : 0); if (v > bv) { bv = v; bi = i; } });
    const [pick] = pool.splice(bi, 1);
    out.push(pick); used.add(pick.reason);
  }
  return out.length >= minGroup ? out : [];
}

export async function declaredPeople(
  ctx: { supabase: SupabaseClient; viewerId: number; size?: number },
): Promise<ScoredDeclared[]> {
  const cfg = await loadDeclaredConfig(ctx.supabase);
  const { data, error } = await ctx.supabase.rpc("declared_people_candidates", { p_viewer: ctx.viewerId, p_limit: 60 });
  if (error) { console.error("[declared-people] candidates failed:", error.message); return []; }
  const seed = `${ctx.viewerId}:${new Date().toISOString().slice(0, 10)}`;
  const scored = ((data ?? []) as DeclaredCandidate[]).map((c) => scoreDeclared(c, cfg, seed));
  return pickGroup(scored, ctx.size ?? cfg.size, cfg.min_score, 1);
}
