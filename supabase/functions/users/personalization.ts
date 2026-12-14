/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient, type SupabaseClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";

// Declared personalization profile (interests, skills with stance, seeking, offers, availability).
// Behavioural signals live in user_signals and are never written or read here.
const STANCES = ["learning", "practising", "offering", "want_to_learn"];
const VIS = ["public", "campus", "private"];
const OFFER_KINDS = ["service", "product", "project", "teach", "collaborate", "business"];
const AVAIL = ["open", "limited", "closed"];
const MODES = ["remote", "on_campus", "in_person"];
const STAGES = ["welcome", "intent", "interests", "skills", "goals", "offers", "campus", "profile", "reveal"];
const MAX_INTERESTS = 30, MAX_SEEKING = 14, MAX_SKILLS = 40, MAX_OFFERS = 10, MAX_CUSTOM = 15;

type Errs = Record<string, string>;
const isObj = (x: unknown): x is Record<string, any> => typeof x === "object" && x !== null && !Array.isArray(x);
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
const clean = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

function idList(v: unknown, max: number): number[] | null {
  if (!Array.isArray(v) || v.length > max) return null;
  const out: number[] = [];
  for (const x of v) {
    const n = posInt(x);
    if (!n) return null;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

async function allActive(supabase: SupabaseClient, table: string, ids: number[]): Promise<boolean> {
  if (!ids.length) return true;
  const { data, error } = await supabase.from(table).select("id").in("id", ids).eq("is_active", true);
  if (error) throw error;
  return (data ?? []).length === ids.length;
}

async function load(supabase: SupabaseClient, userId: number) {
  const [pz, ints, seeks, mi, ms, sk, of, av, cur, mine] = await Promise.all([
    supabase.from("user_personalization").select("personalization_enabled, stage_done, stage_skipped, completed_at").eq("user_id", userId).maybeSingle(),
    supabase.from("opp_interests").select("id, slug, label, group_key").eq("is_active", true).order("sort_order").limit(200),
    supabase.from("opp_seek_kinds").select("id, slug, label").eq("is_active", true).order("sort_order").limit(50),
    supabase.from("user_interests").select("interest_id").eq("user_id", userId),
    supabase.from("user_seeking").select("seek_id").eq("user_id", userId),
    supabase.from("user_skills").select("skill_id, stance, visibility").eq("user_id", userId).limit(100),
    supabase.from("user_offers").select("id, kind, title, description, skill_id, visibility").eq("user_id", userId).eq("is_active", true).order("id").limit(20),
    supabase.from("user_availability").select("status, modes, note").eq("user_id", userId).maybeSingle(),
    supabase.from("opp_skills").select("id, slug, label, category").eq("is_active", true).eq("status", "curated").order("label").limit(300),
    supabase.from("opp_skills").select("id, slug, label, category").eq("is_active", true).eq("status", "custom").eq("created_by", userId).limit(50),
  ]);
  for (const r of [pz, ints, seeks, mi, ms, sk, of, av, cur, mine]) if (r.error) throw r.error;

  const skills = [...(cur.data ?? []), ...(mine.data ?? [])];
  const label = new Map(skills.map((s: any) => [s.id as number, s.label as string]));
  return {
    taxonomy: { interests: ints.data ?? [], skills, seek_kinds: seeks.data ?? [] },
    profile: {
      personalization_enabled: pz.data?.personalization_enabled ?? true,
      completed: !!pz.data?.completed_at,
      stage_done: pz.data?.stage_done ?? [],
      stage_skipped: pz.data?.stage_skipped ?? [],
      interests: (mi.data ?? []).map((r: any) => r.interest_id as number),
      seeking: (ms.data ?? []).map((r: any) => r.seek_id as number),
      skills: (sk.data ?? []).filter((r: any) => label.has(r.skill_id))
        .map((r: any) => ({ skill_id: r.skill_id, label: label.get(r.skill_id), stance: r.stance, visibility: r.visibility })),
      offers: of.data ?? [],
      availability: av.data ?? null,
    },
  };
}

const slugOf = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 50);

// Existing skill by name (case-insensitive) wins; otherwise a 'custom' row is created and left for staff to merge or reject.
async function resolveCustom(supabase: SupabaseClient, userId: number, label: string): Promise<{ id?: number; error?: string }> {
  const { data: hit, error } = await supabase.from("opp_skills").select("id, status, merged_into, is_active")
    .ilike("label", label.replace(/[\\%_]/g, "\\$&")).maybeSingle();
  if (error) throw error;
  if (hit) {
    if (hit.status === "merged" && hit.merged_into) return { id: hit.merged_into as number };
    if (hit.status === "rejected" || !hit.is_active) return { error: "That skill isn't available." };
    return { id: hit.id as number };
  }
  const { count } = await supabase.from("opp_skills").select("id", { count: "exact", head: true }).eq("created_by", userId).eq("status", "custom");
  if ((count ?? 0) >= MAX_CUSTOM) return { error: `You can add up to ${MAX_CUSTOM} custom skills.` };
  const base = "c_" + (slugOf(label) || Math.random().toString(36).slice(2, 8));
  for (let i = 0; i < 4; i++) {
    const slug = i === 0 ? base : `${base.slice(0, 52)}_${Math.random().toString(36).slice(2, 6)}`;
    const ins = await supabase.from("opp_skills").insert({ slug, label, category: "custom", status: "custom", created_by: userId }).select("id").single();
    if (!ins.error) return { id: ins.data.id as number };
    if ((ins.error as { code?: string }).code === "23505") {
      const again = await supabase.from("opp_skills").select("id, status, is_active").ilike("label", label.replace(/[\\%_]/g, "\\$&")).maybeSingle();
      if (again.data && again.data.is_active && again.data.status !== "rejected") return { id: again.data.id as number };
      continue;
    }
    throw ins.error;
  }
  return { error: "Couldn't add that skill. Try a different name." };
}

async function replaceIds(supabase: SupabaseClient, table: string, col: string, userId: number, ids: number[]) {
  const { data, error } = await supabase.from(table).select(col).eq("user_id", userId);
  if (error) throw error;
  const have = (data ?? []).map((r: any) => r[col] as number);
  const drop = have.filter((x) => !ids.includes(x));
  if (drop.length) {
    const d = await supabase.from(table).delete().eq("user_id", userId).in(col, drop);
    if (d.error) throw d.error;
  }
  const add = ids.filter((x) => !have.includes(x));
  if (add.length) {
    const u = await supabase.from(table).upsert(add.map((x) => ({ user_id: userId, [col]: x })), { onConflict: `user_id,${col}`, ignoreDuplicates: true });
    if (u.error) throw u.error;
  }
}

export function registerPersonalization(app: Hono<any, any, any>) {
  app.all("/personalization", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    if (c.req.method === "GET") return json(await load(supabase, userId));

    const b = await c.req.json().catch(() => null);
    if (!isObj(b)) return json({ message: "Invalid body." }, 422);
    const e: Errs = {};

    // ── validate everything before writing anything ──
    let interests: number[] | undefined, seeking: number[] | undefined;
    if (b.interests !== undefined) {
      const l = idList(b.interests, MAX_INTERESTS);
      if (!l) e.interests = `Choose up to ${MAX_INTERESTS} interests.`;
      else if (!(await allActive(supabase, "opp_interests", l))) e.interests = "Unknown interest.";
      else interests = l;
    }
    if (b.seeking !== undefined) {
      const l = idList(b.seeking, MAX_SEEKING);
      if (!l) e.seeking = `Choose up to ${MAX_SEEKING}.`;
      else if (!(await allActive(supabase, "opp_seek_kinds", l))) e.seeking = "Unknown goal.";
      else seeking = l;
    }

    type SkillIn = { skill_id: number | null; label: string; stance: string; visibility: string };
    let skillsIn: SkillIn[] | undefined;
    if (b.skills !== undefined) {
      if (!Array.isArray(b.skills) || b.skills.length > MAX_SKILLS) e.skills = `Add up to ${MAX_SKILLS} skills.`;
      else {
        const out: SkillIn[] = [];
        for (const s of b.skills) {
          const stance = String(s?.stance ?? "");
          const vis = s?.visibility === undefined ? "public" : String(s.visibility);
          const sid = s?.skill_id === undefined || s?.skill_id === null ? null : posInt(s.skill_id);
          const label = clean(s?.label, 60);
          if (!STANCES.includes(stance) || !VIS.includes(vis) || (s?.skill_id != null && !sid) || (!sid && label.length < 2)) { e.skills = "Invalid skill."; break; }
          out.push({ skill_id: sid, label, stance, visibility: vis });
        }
        if (!e.skills) {
          const ids = [...new Set(out.map((s) => s.skill_id).filter((x): x is number => !!x))];
          if (ids.length) {
            const { data, error } = await supabase.from("opp_skills").select("id, status, created_by").in("id", ids).eq("is_active", true);
            if (error) throw error;
            const ok = new Set((data ?? []).filter((r: any) => r.status === "curated" || (r.status === "custom" && r.created_by === userId)).map((r: any) => r.id as number));
            if (ids.some((x) => !ok.has(x))) e.skills = "Unknown skill.";
          }
          if (!e.skills) skillsIn = out;
        }
      }
    }

    type OfferIn = { id: number | null; kind: string; title: string; description: string | null; skill_id: number | null; visibility: string };
    let offersIn: OfferIn[] | undefined;
    if (b.offers !== undefined) {
      if (!Array.isArray(b.offers) || b.offers.length > MAX_OFFERS) e.offers = `Add up to ${MAX_OFFERS} offers.`;
      else {
        const out: OfferIn[] = [];
        for (const o of b.offers) {
          const title = clean(o?.title, 80), desc = clean(o?.description, 500);
          const vis = o?.visibility === undefined ? "public" : String(o.visibility);
          const sid = o?.skill_id == null ? null : posInt(o.skill_id);
          const id = o?.id == null ? null : posInt(o.id);
          if (!OFFER_KINDS.includes(String(o?.kind)) || title.length < 3 || !VIS.includes(vis) || (o?.skill_id != null && !sid) || (o?.id != null && !id)) { e.offers = "Each offer needs a kind and a title of 3 to 80 characters."; break; }
          out.push({ id, kind: String(o.kind), title, description: desc || null, skill_id: sid, visibility: vis });
        }
        if (!e.offers) {
          const sids = [...new Set(out.map((o) => o.skill_id).filter((x): x is number => !!x))];
          if (sids.length && !(await allActive(supabase, "opp_skills", sids))) e.offers = "Unknown skill on an offer.";
          const oids = out.map((o) => o.id).filter((x): x is number => !!x);
          if (!e.offers && oids.length) {
            const { data, error } = await supabase.from("user_offers").select("id").eq("user_id", userId).in("id", oids);
            if (error) throw error;
            if ((data ?? []).length !== new Set(oids).size) e.offers = "Unknown offer.";
          }
          if (!e.offers) offersIn = out;
        }
      }
    }

    let avail: { status: string; modes: string[]; note: string | null } | undefined;
    if (b.availability !== undefined) {
      const a = b.availability;
      const modes = Array.isArray(a?.modes) ? [...new Set(a.modes.map(String))] as string[] : [];
      if (!isObj(a) || !AVAIL.includes(String(a.status)) || modes.some((m) => !MODES.includes(m))) e.availability = "Invalid availability.";
      else avail = { status: String(a.status), modes, note: clean(a.note, 160) || null };
    }

    const stages = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(String))].filter((s) => STAGES.includes(s)) : null);
    if (b.personalization_enabled !== undefined && typeof b.personalization_enabled !== "boolean") e.personalization_enabled = "Must be true or false.";
    if (Object.keys(e).length) return json({ message: "Validation failed.", errors: e }, 422);

    // ── custom skills resolve only now that everything else is valid ──
    if (skillsIn) {
      for (const s of skillsIn) {
        if (s.skill_id) continue;
        const r = await resolveCustom(supabase, userId, s.label);
        if (r.error) return json({ message: "Validation failed.", errors: { skills: r.error } }, 422);
        s.skill_id = r.id!;
      }
    }

    // ── writes ──
    if (interests) await replaceIds(supabase, "user_interests", "interest_id", userId, interests);
    if (seeking) await replaceIds(supabase, "user_seeking", "seek_id", userId, seeking);

    if (skillsIn) {
      const want = new Map(skillsIn.map((s) => [`${s.skill_id}:${s.stance}`, s]));
      const { data: have, error } = await supabase.from("user_skills").select("skill_id, stance").eq("user_id", userId);
      if (error) throw error;
      for (const h of have ?? []) {
        if (want.has(`${h.skill_id}:${h.stance}`)) continue;
        const d = await supabase.from("user_skills").delete().eq("user_id", userId).eq("skill_id", h.skill_id).eq("stance", h.stance);
        if (d.error) throw d.error;
      }
      if (want.size) {
        const u = await supabase.from("user_skills").upsert(
          [...want.values()].map((s) => ({ user_id: userId, skill_id: s.skill_id, stance: s.stance, visibility: s.visibility })),
          { onConflict: "user_id,skill_id,stance" });
        if (u.error) throw u.error;
      }
    }

    if (offersIn) {
      const keep: number[] = [];
      for (const o of offersIn) {
        const row = { kind: o.kind, title: o.title, description: o.description, skill_id: o.skill_id, visibility: o.visibility, is_active: true };
        if (o.id) {
          const u = await supabase.from("user_offers").update(row).eq("id", o.id).eq("user_id", userId);
          if (u.error) throw u.error;
          keep.push(o.id);
        } else {
          const i = await supabase.from("user_offers").insert({ ...row, user_id: userId }).select("id").single();
          if (i.error) throw i.error;
          keep.push(i.data.id as number);
        }
      }
      let q = supabase.from("user_offers").update({ is_active: false }).eq("user_id", userId).eq("is_active", true);
      if (keep.length) q = q.not("id", "in", `(${keep.join(",")})`);
      const d = await q;
      if (d.error) throw d.error;
    }

    if (avail) {
      const u = await supabase.from("user_availability").upsert({ user_id: userId, ...avail }, { onConflict: "user_id" });
      if (u.error) throw u.error;
    }

    const patch: Record<string, unknown> = { user_id: userId };
    if (typeof b.personalization_enabled === "boolean") patch.personalization_enabled = b.personalization_enabled;
    const done = stages(b.stage_done), skipped = stages(b.stage_skipped);
    if (done) patch.stage_done = done;
    if (skipped) patch.stage_skipped = skipped;
    if (b.complete === true) {
      const { data: cur } = await supabase.from("user_personalization").select("completed_at").eq("user_id", userId).maybeSingle();
      if (!cur?.completed_at) patch.completed_at = new Date().toISOString();
    }
    const up = await supabase.from("user_personalization").upsert(patch, { onConflict: "user_id" });
    if (up.error) throw up.error;

    return json(await load(supabase, userId));
  });
}
