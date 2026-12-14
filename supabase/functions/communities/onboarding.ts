/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient } from "../_shared/auth.ts";
import type { SupabaseClient } from "../_shared/auth.ts";
import { resolveAvatarUrl } from "../_shared/avatar.ts";
import { loadConfig } from "../_shared/feed/config.ts";
import { scorePeople, type PeopleCandidate } from "../_shared/feed/people.ts";
import { json } from "../_shared/response.ts";
import { formatCommunities } from "../_shared/services/communityService.ts";

// Same pilot lever as related/:id: while true, only admin-verified desks are recommended.
const REQUIRE_VERIFIED_DESKS = true;
const PICKS_PER_KIND = 6;
const PEOPLE_MAX = 6;
const OFFICIAL_MAX = 3;
const POPULAR_MAX = 6;
// When fewer campus-matched spaces than this exist, public popular spaces fill the gap.
const CAMPUS_MIN = 4;
// Platform communities appear in this order; unknown keys sort last. They are only ever suggested once LISTED.
const PLATFORM_ORDER = ["hq", "commons", "academy"];
// Labels are only ever the strongest thing we can prove about the person.
const TIER_LABEL = ["Your department", "Your faculty", "Your campus", "On Anaija"];

const KINDS = ["start", "step_done", "step_skip", "discovery_shown", "complete", "first_action"];
const STEPS = ["profile", "photo", "campus", "discovery"];
const SOURCES = ["direct", "invite_desk", "invite_community"];

const int = (v: string | undefined) => {
  const n = parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const norm = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const soft = (what: string, e: unknown) => console.error(`onboarding ${what} failed`, e instanceof Error ? e.message : e);

/** "300", "300L", "Level 300" all become "300"; postgraduate becomes "pg". Empty when unknown. */
function levelKey(v: unknown): string {
  const s = norm(v);
  if (!s) return "";
  if (/^(pg|post|msc|m\.sc|phd|ph\.d)/.test(s)) return "pg";
  const m = s.match(/\d{3}/);
  return m ? m[0] : s;
}

// normalised key -> (spelling as typed -> times seen). The most common spelling is what we show.
type Tally = Map<string, Map<string, number>>;
function tally(m: Tally, raw: unknown) {
  const label = String(raw ?? "").trim();
  const k = norm(label);
  if (!k) return;
  const inner = m.get(k) ?? new Map<string, number>();
  inner.set(label, (inner.get(label) ?? 0) + 1);
  m.set(k, inner);
}
const topSpelling = (c: Map<string, number>) => [...c.entries()].sort((a, b) => b[1] - a[1])[0][0];

// Communities and Course Desks that match what this user has actually told us. Never a blind top list.
async function campusPicks(supabase: SupabaseClient, userId: number, me: any) {
  const { data, error } = await supabase.from("communities").select("*")
    .eq("is_active", true).eq("status", "active").eq("discoverability", "listed")
    .eq("institution_id", me.institution_id).order("members_count", { ascending: false }).limit(150);
  if (error) throw error;
  const formatted = await formatCommunities(supabase, data ?? [], userId);

  const dept = norm(me.department), fac = norm(me.faculty), lvl = levelKey(me.level);
  const scored: { f: any; score: number; desk: boolean }[] = [];
  for (const f of formatted) {
    if (f.is_member || f.request_status === "pending" || f.join_policy === "invite") continue;
    const isDesk = f.kind === "course_desk";
    if (isDesk && REQUIRE_VERIFIED_DESKS && !f.verified) continue;

    const hasD = !!norm(f.department), hasF = !!norm(f.faculty), hasL = !!levelKey(f.level);
    const dm = !!dept && norm(f.department) === dept;
    const fm = !!fac && norm(f.faculty) === fac;
    const lm = !!lvl && levelKey(f.level) === lvl;

    let score = 0;
    let reason = "";
    if (hasD) {
      if (!dm || (hasL && !lm)) continue;
      score = hasL ? 100 : 80;
      reason = hasL ? "Your department · your level" : "Your department";
    } else if (hasF) {
      if (!fm || (hasL && !lm)) continue;
      score = hasL ? 60 : 40;
      reason = hasL ? "Your faculty · your level" : "Your faculty";
    } else if (hasL) {
      if (!lm) continue;
      score = 30;
      reason = "Your level";
    } else if (f.category === "campus" && !isDesk) {
      score = 20;
      reason = "Your campus";
    } else continue;

    score += Math.log10((f.members_count ?? 0) + 1) * 3;
    scored.push({ f: { ...f, reason }, score, desk: isDesk });
  }
  scored.sort((a, b) => b.score - a.score);
  return {
    communities: scored.filter((s) => !s.desk).slice(0, PICKS_PER_KIND).map((s) => s.f),
    desks: scored.filter((s) => s.desk).slice(0, PICKS_PER_KIND).map((s) => s.f),
  };
}

// Public listed communities (not Anaija-owned, not Course Desks) so the step is never empty while real spaces exist.
// Same-campus spaces first, then the biggest. Labelled honestly: campus only when the institution really matches.
async function popularSpaces(supabase: SupabaseClient, userId: number, me: any, exclude: Set<number>, limit: number): Promise<any[]> {
  try {
    const { data, error } = await supabase.from("communities").select("*")
      .eq("is_active", true).eq("status", "active").eq("discoverability", "listed")
      .eq("is_platform_owned", false)
      .or("kind.is.null,kind.eq.community")
      .order("members_count", { ascending: false }).limit(60);
    if (error) throw error;
    const formatted = await formatCommunities(supabase, data ?? [], userId);
    const mine = me?.institution_id ?? null;
    return formatted
      .filter((f) => !exclude.has(f.id) && !f.is_member && f.request_status !== "pending" && f.join_policy !== "invite")
      .map((f) => ({ f, campus: !!mine && f.institution_id === mine }))
      .sort((a, b) => Number(b.campus) - Number(a.campus) || (b.f.members_count ?? 0) - (a.f.members_count ?? 0))
      .slice(0, limit)
      .map(({ f, campus }) => ({ ...f, reason: campus ? "Your campus" : "Popular on Anaija" }));
  } catch (e) {
    soft("popular spaces", e);
    return [];
  }
}

// Anaija-owned communities (HQ, Commons, Academy). Only those staff have LISTED are ever shown, so an
// unfinished community never appears in front of a new user.
async function platformSpaces(supabase: SupabaseClient, userId: number): Promise<any[]> {
  try {
    const { data, error } = await supabase.from("communities").select("*")
      .eq("is_platform_owned", true).eq("is_active", true).eq("status", "active").eq("discoverability", "listed");
    if (error) throw error;
    const rank = (k: string | null) => {
      const i = PLATFORM_ORDER.indexOf(String(k ?? ""));
      return i === -1 ? 99 : i;
    };
    const rows = (data ?? []).slice().sort((a: any, b: any) => rank(a.platform_key) - rank(b.platform_key));
    const formatted = await formatCommunities(supabase, rows, userId);
    return formatted
      .filter((f) => !f.is_member && f.request_status !== "pending" && f.join_policy !== "invite")
      .map((f) => ({ ...f, reason: "From Anaija" }));
  } catch (e) {
    soft("platform spaces", e);
    return [];
  }
}

// Active official accounts (Anaija, Anaija Updates, ...). Support is a service desk, not something to follow.
async function officialAccounts(supabase: SupabaseClient, userId: number): Promise<any[]> {
  try {
    const { data: acc, error } = await supabase.from("platform_accounts").select("user_id, account_key").eq("status", "active");
    if (error) throw error;
    const keep = (acc ?? [])
      .filter((a: any) => !/support/.test(String(a.account_key)))
      .sort((a: any, b: any) =>
        (a.account_key === "anaija" ? -1 : 0) - (b.account_key === "anaija" ? -1 : 0) || String(a.account_key).localeCompare(String(b.account_key)));
    const ids = keep.map((a: any) => a.user_id as number);
    if (!ids.length) return [];
    const [u, f] = await Promise.all([
      supabase.from("users").select("id, name, username, avatar_key, avatar, is_verified, is_active").in("id", ids),
      supabase.from("follows").select("following_id").eq("follower_id", userId).in("following_id", ids),
    ]);
    if (u.error) throw u.error;
    const followed = new Set((f.data ?? []).map((r: any) => r.following_id));
    const byId = new Map((u.data ?? []).map((r: any) => [r.id, r]));
    const out: any[] = [];
    for (const id of ids) {
      const p: any = byId.get(id);
      if (!p || !p.username || p.is_active === false || followed.has(id)) continue;
      out.push({
        id: p.id, name: p.name, username: p.username, avatar: resolveAvatarUrl(p.avatar_key ?? p.avatar),
        is_verified: true, label: "Official",
      });
    }
    return out.slice(0, OFFICIAL_MAX);
  } catch (e) {
    soft("official accounts", e);
    return [];
  }
}

// People worth following. Proven evidence from the feed engine goes first; if that leaves the list short, real
// completed profiles fill it: same department, then faculty, then campus (same institution only), then anyone.
// Never yourself, people you follow, blocked users in either direction, officials or inactive accounts.
async function suggestPeople(supabase: SupabaseClient, userId: number, me: any): Promise<any[]> {
  try {
    const [f, b] = await Promise.all([
      supabase.from("follows").select("following_id").eq("follower_id", userId).limit(5000),
      supabase.from("user_blocks").select("blocker_id, blocked_id").or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`).limit(500),
    ]);
    const skip = new Set<number>([userId]);
    for (const r of f.data ?? []) skip.add(r.following_id);
    for (const r of b.data ?? []) skip.add(r.blocker_id === userId ? r.blocked_id : r.blocker_id);

    const dept = norm(me?.department), fac = norm(me?.faculty), inst = me?.institution_id ?? null;
    const SEL = "id, name, username, avatar_key, avatar, is_verified, faculty, department, institution_id, account_type, is_active, profile_completed";
    const usable = (p: any) =>
      !!p && !!p.username && p.account_type === "person" && p.is_active !== false && p.profile_completed === true && !skip.has(p.id);
    const tierOf = (p: any) =>
      inst && p.institution_id === inst && dept && norm(p.department) === dept ? 0
        : inst && p.institution_id === inst && fac && norm(p.faculty) === fac ? 1
        : inst && p.institution_id === inst ? 2 : 3;
    const shape = (p: any, tier: number) => ({
      id: p.id, name: p.name, username: p.username, avatar: resolveAvatarUrl(p.avatar_key ?? p.avatar),
      is_verified: p.is_verified === true, label: TIER_LABEL[tier],
    });

    const out: any[] = [];
    const seen = new Set<number>();

    // 1. Evidence the feed engine proved (same campus).
    try {
      const cfg = await loadConfig(supabase);
      const { data, error } = await supabase.rpc("feed_people_candidates", { p_viewer: userId });
      if (error) throw error;
      const ranked = ((data ?? []) as PeopleCandidate[])
        .filter((c) => c.uid !== userId && c.reasons?.includes("same_campus"))
        .map((c) => scorePeople(c, cfg, `onb:${userId}`))
        .sort((a, b) => b.score - a.score)
        .slice(0, 30);
      if (ranked.length) {
        const { data: rows, error: uErr } = await supabase.from("users").select(SEL).in("id", ranked.map((r) => r.uid));
        if (uErr) throw uErr;
        const byId = new Map((rows ?? []).map((r: any) => [r.id, r]));
        const proven = ranked
          .map((r) => ({ r, p: byId.get(r.uid) as any }))
          .filter((x) => usable(x.p))
          .map((x) => ({ tier: Math.min(tierOf(x.p), 2), score: x.r.score, p: x.p }))
          .sort((a, b) => a.tier - b.tier || b.score - a.score);
        for (const x of proven) {
          if (out.length >= PEOPLE_MAX) break;
          out.push(shape(x.p, x.tier));
          seen.add(x.p.id);
        }
      }
    } catch (e) {
      soft("people evidence", e);
    }

    // 2. Top up with real profiles so the list is never empty while people exist.
    if (out.length < PEOPLE_MAX) {
      const { data, error } = await supabase.from("users").select(SEL)
        .eq("account_type", "person").eq("profile_completed", true).not("username", "is", null)
        .neq("id", userId).order("id", { ascending: false }).limit(150);
      if (error) throw error;
      const pool = (data ?? [])
        .filter((p: any) => usable(p) && !seen.has(p.id))
        .map((p: any) => ({ p, tier: tierOf(p), pic: p.avatar_key || p.avatar ? 1 : 0 }))
        .sort((a, b) => a.tier - b.tier || b.pic - a.pic || b.p.id - a.p.id);
      for (const x of pool) {
        if (out.length >= PEOPLE_MAX) break;
        out.push(shape(x.p, x.tier));
      }
    }
    return out;
  } catch (e) {
    soft("people", e);
    return [];
  }
}

export function registerOnboarding(app: Hono<any, any, any>) {
  // The academic structure for an institution. The source of truth is academic_units (faculty > department),
  // academic_programmes and academic_levels: when an institution has active units the client treats the lists as closed
  // and sends IDs back. `faculties` / `departments` (names) are kept so older clients keep working. An institution
  // with no reference data falls back to names seen on its listed communities and the client keeps free text.
  app.get("/onboarding-options", async (c) => {
    const supabase = serviceClient();
    await requireAuth(c.req.raw, supabase);
    const inst = int(c.req.query("institution_id"));
    if (!inst) return json({ message: "institution_id is required." }, 422);

    const [units, progs, lvls] = await Promise.all([
      supabase.from("academic_units").select("id, parent_id, kind, name, sort_order")
        .eq("institution_id", inst).eq("is_active", true).in("kind", ["faculty", "department"])
        .order("sort_order", { ascending: true }).order("name", { ascending: true }).limit(500),
      supabase.from("academic_programmes").select("id, unit_id, tier, award, name")
        .eq("institution_id", inst).eq("is_active", true).not("unit_id", "is", null)
        .order("name", { ascending: true }).limit(500),
      supabase.from("academic_levels").select("code, label, tier, sort_order")
        .eq("institution_id", inst).eq("is_active", true)
        .order("sort_order", { ascending: true }).limit(50),
    ]);
    if (units.error) throw units.error;
    if (progs.error) throw progs.error;
    if (lvls.error) throw lvls.error;

    const unitRows = (units.data ?? []) as any[];
    const deptRows = unitRows.filter((u) => u.kind === "department");
    const tree = unitRows
      .filter((u) => u.kind === "faculty")
      .map((f) => ({
        id: f.id as number,
        name: f.name as string,
        departments: deptRows
          .filter((d) => d.parent_id === f.id)
          .map((d) => ({
            id: d.id as number,
            name: d.name as string,
            programmes: ((progs.data ?? []) as any[])
              .filter((p) => p.unit_id === d.id)
              .map((p) => ({ id: p.id as number, name: p.name as string, award: p.award as string, tier: p.tier as string })),
          })),
      }))
      .filter((f) => f.departments.length > 0); // a faculty with nothing under it would be a dead end in a closed list

    if (tree.length > 0) {
      return json({
        curated: true,
        faculties: tree.map((f) => f.name),
        departments: tree.flatMap((f) => f.departments.map((d) => ({ name: d.name, faculty: f.name }))),
        tree,
        levels: ((lvls.data ?? []) as any[]).map((l) => ({ code: l.code as string, label: l.label as string, tier: l.tier as string })),
      });
    }

    const { data, error } = await supabase.from("communities").select("faculty, department")
      .eq("institution_id", inst).eq("is_active", true).eq("status", "active").eq("discoverability", "listed").limit(1000);
    if (error) throw error;

    const fac: Tally = new Map();
    const dep: Tally = new Map();
    const facOfDep: Tally = new Map(); // department key -> faculty spellings seen with it
    for (const r of data ?? []) {
      tally(fac, r.faculty);
      tally(dep, r.department);
      const dk = norm(r.department);
      const fl = String(r.faculty ?? "").trim();
      if (dk && fl) {
        const inner = facOfDep.get(dk) ?? new Map<string, number>();
        inner.set(fl, (inner.get(fl) ?? 0) + 1);
        facOfDep.set(dk, inner);
      }
    }

    const faculties = [...fac.values()].map(topSpelling).sort((a, b) => a.localeCompare(b)).slice(0, 60);
    const departments = [...dep.entries()]
      .map(([k, v]) => ({ name: topSpelling(v), faculty: facOfDep.has(k) ? topSpelling(facOfDep.get(k)!) : null }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 120);
    return json({ curated: false, faculties, departments, tree: [], levels: [] });
  });

  // Everything the last onboarding step shows, in one round trip:
  //   platform:    listed Anaija-owned communities       accounts: active official accounts
  //   communities: campus-matched communities            desks:    campus-matched verified Course Desks
  //   popular:     public communities that top up a thin campus list
  //   people:      people to follow (proven evidence first, then real profiles)
  app.get("/onboarding-picks", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { data: me } = await supabase.from("users").select("institution_id, faculty, department, level").eq("id", userId).maybeSingle();
    const scope = {
      institution: !!me?.institution_id,
      faculty: !!norm(me?.faculty),
      department: !!norm(me?.department),
      level: !!levelKey(me?.level),
    };
    const hasCampus = !!me?.institution_id;

    const [campus, platform, accounts, people] = await Promise.all([
      hasCampus ? campusPicks(supabase, userId, me) : Promise.resolve({ communities: [] as any[], desks: [] as any[] }),
      platformSpaces(supabase, userId),
      officialAccounts(supabase, userId),
      suggestPeople(supabase, userId, me),
    ]);

    const matched = campus.communities.length + campus.desks.length;
    const exclude = new Set<number>([...platform, ...campus.communities, ...campus.desks].map((x: any) => x.id));
    const popular = matched >= CAMPUS_MIN ? [] : await popularSpaces(supabase, userId, me, exclude, POPULAR_MAX);

    console.log("onboarding picks", JSON.stringify({
      user: userId, scope, platform: platform.length, accounts: accounts.length,
      campus: matched, popular: popular.length, people: people.length,
    }));
    return json({ scope, platform, accounts, communities: campus.communities, desks: campus.desks, popular, people });
  });

  // One row per (user, kind, step): repeats are ignored. Analytics never fails the client.
  app.post("/onboarding-event", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const b: any = await c.req.json().catch(() => ({}));
    if (!KINDS.includes(b?.kind)) return json({ message: "Invalid kind." }, 422);
    const step = typeof b.step === "string" && STEPS.includes(b.step) ? b.step : "";
    const source = SOURCES.includes(b.source) ? b.source : "direct";
    const action = typeof b.action === "string" ? b.action.replace(/[^a-z_]/g, "").slice(0, 40) : "";
    const { error } = await supabase.from("onboarding_events").upsert(
      { user_id: userId, kind: b.kind, step, source, meta: action ? { action } : {} },
      { onConflict: "user_id,kind,step", ignoreDuplicates: true },
    );
    if (error) console.error("onboarding_events failed", error.message);
    return json({ ok: true });
  });
}
