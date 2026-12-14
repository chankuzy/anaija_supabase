// Discoveries: continuous discovery of opportunities, people and communities from DECLARED data only.
// Sibling of Discover (untouched). Reuses feed_sessions (scope 'discoveries'), signed cursors and feed_config.
// Never reads user_signals. Everything is re-validated at delivery time; nothing is invented or backfilled.
import type { SupabaseClient } from "../auth.ts";
import { resolveAvatarUrl } from "../avatar.ts";
import { getSuggestedCommunities } from "../services/communityService.ts";
import {
  advanceSession, createSession, getSession, newCursorPayload, signCursor, verifyCursor, type SessionItem,
} from "../feed/session.ts";
import { explain, hydrate, loadMatchCtx, shapePublic, type MatchCtx, type Reason } from "./inventory.ts";
import { declaredPeople } from "./people.ts";

const SCOPE = "discoveries";

interface DiscoveriesConfig { page_size: number; session_items: number; pattern: string[]; people: number; communities: number }
const DEFAULTS: DiscoveriesConfig = {
  page_size: 10, session_items: 60, pattern: ["opp", "opp", "person", "opp", "community"], people: 12, communities: 6,
};

let cache: { at: number; cfg: DiscoveriesConfig } | null = null;
async function loadConfig(supabase: SupabaseClient, ttlMs = 60_000): Promise<DiscoveriesConfig> {
  if (cache && Date.now() - cache.at < ttlMs) return cache.cfg;
  const { data, error } = await supabase.from("feed_config").select("value").eq("key", "discoveries").maybeSingle();
  if (error) {
    console.error("[discoveries] config load failed, using cached/default:", error.message);
    return cache?.cfg ?? DEFAULTS;
  }
  const v = (data?.value ?? {}) as Partial<DiscoveriesConfig>;
  const cfg: DiscoveriesConfig = {
    page_size: Math.min(30, Math.max(1, Number(v.page_size) || DEFAULTS.page_size)),
    session_items: Math.min(150, Math.max(10, Number(v.session_items) || DEFAULTS.session_items)),
    pattern: Array.isArray(v.pattern) && v.pattern.length ? v.pattern.map(String) : DEFAULTS.pattern,
    people: Math.min(30, Math.max(0, Number(v.people ?? DEFAULTS.people))),
    communities: Math.min(20, Math.max(0, Number(v.communities ?? DEFAULTS.communities))),
  };
  cache = { at: Date.now(), cfg };
  return cfg;
}

type Ref =
  | { t: "opp"; id: number }
  | { t: "person"; id: number; reasons: Reason[] }
  | { t: "community"; id: number; data: Record<string, unknown>; reasons: Reason[] };

export type DiscoveriesStatus = "ok" | "personalization_off" | "no_declared_data" | "nothing_yet";

async function loadInteractions(supabase: SupabaseClient, userId: number) {
  const { data, error } = await supabase.from("opportunity_interactions").select("opportunity_id, action")
    .eq("user_id", userId).in("action", ["save", "dismiss"]).limit(2000);
  if (error) throw error;
  const saved = new Set<number>(), dismissed = new Set<number>();
  for (const r of data ?? []) (r.action === "save" ? saved : dismissed).add(r.opportunity_id as number);
  return { saved, dismissed };
}

async function buildRefs(
  supabase: SupabaseClient, userId: number, ctx: MatchCtx, cfg: DiscoveriesConfig, dismissed: Set<number>,
): Promise<Ref[]> {
  // opportunities: live (unexpired, published) + explainable from declared data. No reason, no discovery.
  let q = supabase.from("opportunities_live").select("*").order("id", { ascending: false }).limit(300);
  q = ctx.inst ? q.or(`institution_id.is.null,institution_id.eq.${ctx.inst}`) : q.is("institution_id", null);
  const { data: rows, error } = await q;
  if (error) throw error;
  const rel = await hydrate(supabase, (rows ?? []).map((r: any) => r.id as number));
  const end = (o: any) => (o.is_rolling || !o.expires_at ? Infinity : Date.parse(o.expires_at));
  const scored = (rows ?? [])
    .filter((o: any) => !dismissed.has(o.id))
    .map((o: any) => ({ o, ex: explain(o, rel.get(o.id)!, ctx) }))
    .filter((x) => x.ex.eligible && x.ex.reasons.length > 0);
  scored.sort((a, b) => b.ex.score - a.ex.score || end(a.o) - end(b.o) || b.o.id - a.o.id);
  const opps: Ref[] = scored.map((x) => ({ t: "opp", id: x.o.id as number }));

  let people: Ref[] = [];
  let communities: Ref[] = [];
  if (ctx.enabled) {
    try {
      if (cfg.people > 0) {
        const picked = await declaredPeople({ supabase, viewerId: userId, size: cfg.people });
        people = picked.map((p) => ({ t: "person", id: p.uid, reasons: p.reasons }));
      }
    } catch (e) { console.error("[discoveries] people failed:", e); }
    try {
      if (cfg.communities > 0 && ctx.inst) {
        const cs = await getSuggestedCommunities(supabase, userId, ctx.inst, cfg.communities);
        communities = (cs as any[]).map((c) => ({
          t: "community", id: c.id as number, data: c as Record<string, unknown>,
          reasons: [{ code: "campus", label: "Open on your campus" }],
        }));
      }
    } catch (e) { console.error("[discoveries] communities failed:", e); }
  }

  if (ctx.enabled && ctx.inst && ctx.unitChain.size) {
    try {
      const { data: mem, error: me } = await supabase.from("community_members").select("community_id").eq("user_id", userId);
      if (me) throw me;
      const joined = new Set<number>((mem ?? []).map((m: any) => m.community_id as number));
      const { data: off, error: oe } = await supabase.from("communities")
        .select("id, name, slug, members_count, academic_origin")
        .eq("is_active", true).eq("status", "active").eq("discoverability", "listed")
        .eq("institution_id", ctx.inst).in("academic_unit_id", [...ctx.unitChain]);
      if (oe) throw oe;
      const official: Ref[] = (off ?? []).filter((c: any) => !joined.has(c.id)).map((c: any) => ({
        t: "community" as const, id: c.id as number, data: c as Record<string, unknown>,
        reasons: [{ code: "your_unit", label: "Official space for your department or faculty" }],
      }));
      const ids = new Set(official.map((r) => r.id));
      communities = [...official, ...communities.filter((r) => !ids.has(r.id))];
    } catch (e) { console.error("[discoveries] official communities failed:", e); }
  }

  const q2: Record<string, Ref[]> = { opp: opps, person: people, community: communities };
  const out: Ref[] = [];
  let i = 0;
  while (out.length < cfg.session_items && (opps.length || people.length || communities.length)) {
    const want = cfg.pattern[i++ % cfg.pattern.length];
    const src = q2[want]?.length ? q2[want] : [opps, people, communities].find((a) => a.length)!;
    out.push(src.shift()!);
  }
  return out;
}

function statusFor(ctx: MatchCtx, empty: boolean): DiscoveriesStatus {
  if (!empty) return "ok";
  if (!ctx.enabled) return "personalization_off";
  if (!ctx.declared) return "no_declared_data";
  return "nothing_yet";
}

async function hydratePage(
  supabase: SupabaseClient, ctx: MatchCtx, slice: Ref[], saved: Set<number>, dismissed: Set<number>,
) {
  const oppIds = slice.filter((r) => r.t === "opp").map((r) => r.id);
  const personIds = slice.filter((r) => r.t === "person").map((r) => r.id);
  const commIds = slice.filter((r) => r.t === "community").map((r) => r.id);

  const [opps, users, comms] = await Promise.all([
    oppIds.length ? supabase.from("opportunities_live").select("*").in("id", oppIds) : Promise.resolve({ data: [], error: null }),
    personIds.length
      ? supabase.from("users").select("id, name, username, avatar_key, avatar").eq("is_active", true).in("id", personIds)
      : Promise.resolve({ data: [], error: null }),
    commIds.length
      ? supabase.from("communities").select("id, is_active, status").in("id", commIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  for (const r of [opps, users, comms]) if (r.error) throw r.error;

  const oppById = new Map<number, any>((opps.data ?? []).map((o: any) => [o.id as number, o]));
  const rel = await hydrate(supabase, [...oppById.keys()]);
  const userById = new Map<number, any>((users.data ?? []).map((u: any) => [u.id as number, u]));
  const liveComm = new Set<number>((comms.data ?? [])
    .filter((c: any) => c.is_active && c.status !== "suspended").map((c: any) => c.id as number));

  const out: Record<string, unknown>[] = [];
  for (const r of slice) {
    if (r.t === "opp") {
      const o = oppById.get(r.id);
      if (!o || dismissed.has(o.id)) continue;
      if (o.institution_id && ctx.inst !== o.institution_id) continue;
      const ex = explain(o, rel.get(o.id)!, ctx);
      if (!ex.eligible || ex.reasons.length === 0) continue;
      out.push({ type: "opportunity", id: `opportunity_${o.id}`, data: shapePublic(o, rel.get(o.id), { reasons: ex.reasons, saved: saved.has(o.id) }) });
    } else if (r.t === "person") {
      const u = userById.get(r.id);
      if (!u) continue;
      out.push({
        type: "person", id: `person_${u.id}`,
        data: { id: u.id, name: u.name, username: u.username, avatar: resolveAvatarUrl(u.avatar_key ?? u.avatar), reasons: r.reasons },
      });
    } else {
      if (!liveComm.has(r.id)) continue;
      out.push({ type: "community", id: `community_${r.id}`, data: { ...r.data, reasons: r.reasons } });
    }
  }
  return out;
}

export async function getDiscoveries(
  req: { supabase: SupabaseClient; viewerId: number; cursor: string | null; refresh: boolean },
): Promise<Record<string, unknown>> {
  const { supabase, viewerId } = req;
  const cfg = await loadConfig(supabase);
  const [ctx, { saved, dismissed }] = await Promise.all([loadMatchCtx(supabase, viewerId), loadInteractions(supabase, viewerId)]);

  let session: Awaited<ReturnType<typeof getSession>> = null;
  let p = 0;
  let cursorReset = false;
  if (req.cursor && !req.refresh) {
    const v = await verifyCursor(req.cursor, viewerId);
    if (v.ok) {
      const s = await getSession(supabase, v.payload.s);
      if (s && s.user_id === viewerId && s.scope === SCOPE && s.mode === "auth") {
        session = s;
        p = Math.min(v.payload.p, s.pos);
      } else cursorReset = true;
    } else cursorReset = true;
  }

  if (!session) {
    const refs = await buildRefs(supabase, viewerId, ctx, cfg, dismissed);
    const items = refs as unknown as SessionItem[];
    const id = await createSession(supabase, { userId: viewerId, mode: "auth", scope: SCOPE, items, configVersion: "discoveries1" });
    const now = Date.now();
    session = {
      id, user_id: viewerId, mode: "auth", scope: SCOPE, items, pos: 0, delivered: 0, consumed: 0,
      suggestions_shown: 0, consumed_at_last_suggestion: 0, rebuilds: 0, config_version: "discoveries1",
      created_at: new Date(now).toISOString(), expires_at: new Date(now + 30 * 60_000).toISOString(),
    };
    p = 0;
  }

  const all = session.items as unknown as Ref[];
  const slice = all.slice(p, p + cfg.page_size);
  const nextPos = p + slice.length;
  if (session.pos < nextPos) await advanceSession(supabase, session.id, nextPos);

  const items = await hydratePage(supabase, ctx, slice, saved, dismissed);
  const caughtUp = nextPos >= all.length;
  const nextCursor = caughtUp ? null : await signCursor(newCursorPayload(session.id, nextPos, viewerId));

  return {
    version: 1,
    session_id: session.id,
    items,
    next_cursor: nextCursor,
    has_more: !caughtUp,
    caught_up: caughtUp,
    status: statusFor(ctx, all.length === 0),
    personalized: ctx.enabled && ctx.declared,
    personalization_enabled: ctx.enabled,
    cursor_reset: cursorReset,
  };
}
