// Discovery notifications: at most one suggestion per user per run, built from DECLARED data only.
// Caps, the 48h skip and "once per target" are enforced in SQL (discovery_claim / discovery_record).
import type { SupabaseClient } from "../auth.ts";
import { explain, hydrate, loadMatchCtx, type MatchCtx } from "./inventory.ts";
import { loadDeclaredConfig, scoreDeclared, type DeclaredCandidate } from "./people.ts";

const BATCH = 50;
const CONCURRENCY = 5;
const DEFAULTS = { min_person: 0.30, min_opportunity: 0.30 };
type Config = typeof DEFAULTS;

// Department or programme alone is never enough to notify.
const PERSON_DETAIL: Record<string, "teaches" | "offers" | "skills" | "interests"> = {
  teaches_what_you_learn: "teaches", offers_what_you_seek: "offers", shares_skill: "skills", shares_interest: "interests",
};
// Likewise "from your campus" alone.
const OPP_CODES = new Set(["seeking_match", "skill_match", "learning_match", "interest_match"]);

interface Found {
  kind: "person" | "opportunity";
  targetId: number;
  margin: number; // score above its own threshold, so the two kinds can be compared
  actorId: number | null;
  payload: Record<string, unknown>;
  expiresAt: string | null;
}

async function loadConfig(supabase: SupabaseClient): Promise<Config> {
  const { data, error } = await supabase.from("feed_config").select("value").eq("key", "discovery_notify").maybeSingle();
  if (error) throw error;
  return { ...DEFAULTS, ...((data?.value ?? {}) as Partial<Config>) };
}

// Targets already notified about or already shown in Discoveries.
async function alreadyKnown(supabase: SupabaseClient, userId: number, kind: Found["kind"], ids: number[]): Promise<Set<number>> {
  const out = new Set<number>();
  for (const table of ["discovery_notified", "discovery_seen"]) {
    const { data, error } = await supabase.from(table).select("target_id")
      .eq("user_id", userId).eq("target_kind", kind).in("target_id", ids);
    if (error) throw error;
    for (const r of data ?? []) out.add(Number((r as { target_id: number }).target_id));
  }
  return out;
}

async function bestPerson(supabase: SupabaseClient, userId: number, cfg: Config): Promise<Found | null> {
  const { data, error } = await supabase.rpc("declared_people_candidates", { p_viewer: userId, p_limit: 60 });
  if (error) throw error;
  const candidates = (data ?? []) as DeclaredCandidate[];
  if (!candidates.length) return null;

  const weights = await loadDeclaredConfig(supabase);
  const seed = `${userId}:${new Date().toISOString().slice(0, 10)}`;
  const byId = new Map(candidates.map((c) => [Number(c.uid), c]));
  const scored = candidates.map((c) => scoreDeclared(c, weights, seed))
    .filter((s) => s.score >= cfg.min_person && !!PERSON_DETAIL[s.reasons[0]?.code ?? ""])
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;

  const ids = scored.map((s) => Number(s.uid));
  const known = await alreadyKnown(supabase, userId, "person", ids);
  // Seen, opened, followed or dismissed anywhere else: never notify.
  const { data: ps, error: pErr } = await supabase.from("people_suggestions").select("target_id")
    .eq("user_id", userId).in("target_id", ids)
    .or("shown_count.gt.0,opened_at.not.is.null,dismissed_at.not.is.null,followed_at.not.is.null");
  if (pErr) throw pErr;
  for (const r of ps ?? []) known.add(Number((r as { target_id: number }).target_id));

  for (const s of scored) {
    const id = Number(s.uid);
    if (known.has(id)) continue;
    const code = s.reasons[0].code;
    const items = (byId.get(id)?.detail?.[PERSON_DETAIL[code]] ?? []).slice(0, 2);
    if (!items.length) continue;
    const { data: u, error: uErr } = await supabase.from("users")
      .select("name, username").eq("id", id).eq("is_active", true).maybeSingle();
    if (uErr) throw uErr;
    if (!u) continue;
    return {
      kind: "person", targetId: id, margin: s.score - cfg.min_person, actorId: id, expiresAt: null,
      payload: { target: "person", name: u.name || u.username, code, items },
    };
  }
  return null;
}

async function bestOpportunity(supabase: SupabaseClient, userId: number, ctx: MatchCtx, cfg: Config): Promise<Found | null> {
  let q = supabase.from("opportunities_live").select("*").order("id", { ascending: false }).limit(300);
  q = ctx.inst ? q.or(`institution_id.is.null,institution_id.eq.${ctx.inst}`) : q.is("institution_id", null);
  const { data: rows, error } = await q;
  if (error) throw error;
  if (!rows?.length) return null;

  const rel = await hydrate(supabase, rows.map((r: any) => r.id as number));
  const scored = rows
    .filter((o: any) => o.created_by !== userId)
    .map((o: any) => ({ o, ex: explain(o, rel.get(o.id)!, ctx) }))
    .map((x) => ({ ...x, reason: x.ex.reasons.find((r) => OPP_CODES.has(r.code)) }))
    .filter((x) => x.ex.eligible && x.ex.score >= cfg.min_opportunity && !!x.reason)
    .sort((a, b) => b.ex.score - a.ex.score || b.o.id - a.o.id);
  if (!scored.length) return null;

  const ids = scored.map((x) => Number(x.o.id));
  const known = await alreadyKnown(supabase, userId, "opportunity", ids);
  // Any interaction (view, save, apply, dismiss) means it is not news.
  const { data: ints, error: iErr } = await supabase.from("opportunity_interactions").select("opportunity_id")
    .eq("user_id", userId).in("opportunity_id", ids);
  if (iErr) throw iErr;
  for (const r of ints ?? []) known.add(Number((r as { opportunity_id: number }).opportunity_id));

  const top = scored.find((x) => !known.has(Number(x.o.id)));
  if (!top) return null;
  return {
    kind: "opportunity", targetId: Number(top.o.id), margin: top.ex.score - cfg.min_opportunity, actorId: null,
    expiresAt: top.o.is_rolling ? null : top.o.expires_at ?? null,
    payload: { target: "opportunity", opportunity_id: top.o.id, title: top.o.title, reason: top.reason!.label },
  };
}

async function notifyUser(supabase: SupabaseClient, userId: number, cfg: Config): Promise<boolean> {
  const ctx = await loadMatchCtx(supabase, userId);
  if (!ctx.enabled || !ctx.declared) return false;

  const found = await Promise.all([bestPerson(supabase, userId, cfg), bestOpportunity(supabase, userId, ctx, cfg)]);
  const best = found.filter((f): f is Found => !!f).sort((a, b) => b.margin - a.margin)[0];
  if (!best) return false;

  const { data, error } = await supabase.rpc("discovery_record", {
    p_user: userId, p_kind: best.kind, p_target: best.targetId, p_actor: best.actorId,
    p_payload: best.payload, p_expires: best.expiresAt,
  });
  if (error) throw error;
  return data === true;
}

export async function discoverySweep(supabase: SupabaseClient) {
  const cfg = await loadConfig(supabase);
  const { data, error } = await supabase.rpc("discovery_claim", { p_limit: BATCH });
  if (error) throw error;
  const ids = ((data ?? []) as unknown[]).map(Number);
  let next = 0;
  let sent = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        if (await notifyUser(supabase, id, cfg)) sent++;
      } catch (e) {
        console.error("discovery notify failed", id, e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
  return { ok: true, checked: ids.length, sent };
}
