/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import type { SupabaseClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { HttpError } from "../_shared/services/communityAccess.ts";
import {
  APPLY_METHODS, LOCATION_MODES, OPP_KINDS, SOURCE_TYPES, VERIFICATIONS, hydrate,
} from "../_shared/opportunity/inventory.ts";
import { audit, staffCtx } from "./core.ts";
import { posInt, readBody, userMap, liteUser } from "./util.ts";

const PAGE = 50;
const STATUSES = ["draft", "pending_review", "published", "closed", "withdrawn"];
// Editing any of these on a verified opportunity drops it back to unverified: the verification covered the old content.
const MATERIAL = ["kind", "title", "summary", "requirements", "provider_name", "provenance", "source_url", "apply_method", "apply_url",
  "opens_at", "expires_at", "is_rolling", "institution_id", "eligible_unit_id"];

const line = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const para = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "").trim().slice(0, max);
const url = (v: unknown): string | null => {
  try { const u = new URL(String(v)); return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null; } catch { return null; }
};
const date = (v: unknown): string | null | undefined =>
  v == null || v === "" ? null : Number.isNaN(Date.parse(String(v))) ? undefined : new Date(String(v)).toISOString();

function validate(b: Record<string, any>, creating: boolean) {
  const e: Record<string, string> = {}, p: Record<string, any> = {};
  const has = (k: string) => b[k] !== undefined;
  if (creating || has("kind")) OPP_KINDS.includes(String(b.kind)) ? (p.kind = String(b.kind)) : (e.kind = "Choose a valid kind.");
  if (creating || has("title")) { const t = line(b.title, 140); t.length >= 5 ? (p.title = t) : (e.title = "Title must be 5 to 140 characters."); }
  if (creating || has("summary")) { const t = para(b.summary, 1000); t.length >= 10 ? (p.summary = t) : (e.summary = "Summary must be 10 to 1000 characters."); }
  if (has("requirements")) p.requirements = para(b.requirements, 1500) || null;
  if (has("provider_name")) p.provider_name = line(b.provider_name, 120) || null;
  if (creating || has("source_type")) SOURCE_TYPES.includes(String(b.source_type)) ? (p.source_type = String(b.source_type)) : (e.source_type = "Choose a valid source type.");
  if (creating || has("provenance")) { const t = line(b.provenance, 500); t.length >= 10 ? (p.provenance = t) : (e.provenance = "Say where this came from (at least 10 characters)."); }
  for (const k of ["source_url", "apply_url"]) {
    if (!has(k)) continue;
    if (b[k] == null || b[k] === "") p[k] = null;
    else { const u = url(b[k]); u ? (p[k] = u) : (e[k] = "Enter a valid http(s) link."); }
  }
  if (has("apply_method")) APPLY_METHODS.includes(String(b.apply_method)) ? (p.apply_method = String(b.apply_method)) : (e.apply_method = "Invalid apply method.");
  if (has("location_mode")) {
    if (b.location_mode == null || b.location_mode === "") p.location_mode = null;
    else LOCATION_MODES.includes(String(b.location_mode)) ? (p.location_mode = String(b.location_mode)) : (e.location_mode = "Invalid location mode.");
  }
  if (has("location_text")) p.location_text = line(b.location_text, 120) || null;
  for (const k of ["opens_at", "expires_at"]) {
    if (!has(k)) continue;
    const d = date(b[k]);
    d === undefined ? (e[k] = "Enter a valid date.") : (p[k] = d);
  }
  if (has("is_rolling")) typeof b.is_rolling === "boolean" ? (p.is_rolling = b.is_rolling) : (e.is_rolling = "Must be true or false.");
  for (const k of ["institution_id", "eligible_unit_id"]) {
    if (!has(k)) continue;
    if (b[k] == null) p[k] = null;
    else { const n = posInt(b[k]); n ? (p[k] = n) : (e[k] = "Invalid id."); }
  }
  return { e, p };
}

async function parseRel(supabase: SupabaseClient, b: Record<string, any>) {
  const e: Record<string, string> = {};
  const out: { skills?: { id: number; required: boolean }[]; interests?: number[]; seek_kinds?: number[] } = {};
  const ids = (v: unknown, max: number) => {
    if (!Array.isArray(v) || v.length > max) return null;
    const r: number[] = [];
    for (const x of v) { const n = posInt(x); if (!n) return null; if (!r.includes(n)) r.push(n); }
    return r;
  };
  if (b.skills !== undefined) {
    const raw = Array.isArray(b.skills) && b.skills.length <= 20 ? b.skills : null;
    const l = raw?.map((s: any) => ({ id: posInt(s?.skill_id), required: s?.required === true }));
    if (!l || l.some((s) => !s.id)) e.skills = "Each skill needs a skill_id.";
    else {
      const uniq = [...new Set(l.map((s) => s.id!))];
      const { data, error } = await supabase.from("opp_skills").select("id").in("id", uniq).eq("is_active", true).in("status", ["curated", "custom"]);
      if (error) throw error;
      if ((data ?? []).length !== uniq.length) e.skills = "Unknown skill.";
      else out.skills = uniq.map((id) => ({ id, required: l.some((s) => s.id === id && s.required) }));
    }
  }
  for (const [key, table] of [["interests", "opp_interests"], ["seek_kinds", "opp_seek_kinds"]] as const) {
    if (b[key] === undefined) continue;
    const l = ids(b[key], 20);
    if (!l) { e[key] = "Invalid list."; continue; }
    if (l.length) {
      const { data, error } = await supabase.from(table).select("id").in("id", l).eq("is_active", true);
      if (error) throw error;
      if ((data ?? []).length !== l.length) { e[key] = "Unknown id."; continue; }
    }
    out[key] = l;
  }
  return { e, out };
}

async function writeRel(supabase: SupabaseClient, id: number, rel: Awaited<ReturnType<typeof parseRel>>["out"]) {
  const swap = async (table: string, col: string, rows: Record<string, unknown>[]) => {
    const d = await supabase.from(table).delete().eq("opportunity_id", id);
    if (d.error) throw d.error;
    if (rows.length) { const i = await supabase.from(table).insert(rows.map((r) => ({ opportunity_id: id, ...r }))); if (i.error) throw i.error; }
  };
  if (rel.skills) await swap("opportunity_skills", "skill_id", rel.skills.map((s) => ({ skill_id: s.id, required: s.required })));
  if (rel.interests) await swap("opportunity_interests", "interest_id", rel.interests.map((x) => ({ interest_id: x })));
  if (rel.seek_kinds) await swap("opportunity_seek_kinds", "seek_id", rel.seek_kinds.map((x) => ({ seek_id: x })));
}

async function checkMerged(supabase: SupabaseClient, m: Record<string, any>) {
  const e: Record<string, string> = {};
  if (m.opens_at && m.expires_at && !(Date.parse(m.expires_at) > Date.parse(m.opens_at))) e.expires_at = "The end date must be after the start date.";
  if (m.institution_id) {
    const { data } = await supabase.from("institutions").select("id").eq("id", m.institution_id).maybeSingle();
    if (!data) e.institution_id = "Unknown institution.";
  }
  if (m.eligible_unit_id) {
    const { data } = await supabase.from("academic_units").select("institution_id").eq("id", m.eligible_unit_id).maybeSingle();
    if (!data) e.eligible_unit_id = "Unknown academic unit.";
    else if (!m.institution_id || data.institution_id !== m.institution_id) e.eligible_unit_id = "The unit must belong to the chosen institution.";
  }
  return e;
}

function publishProblems(o: any): Record<string, string> {
  const e: Record<string, string> = {};
  if (!o.is_rolling && !o.expires_at) e.expires_at = "Set an end date, or mark it as rolling.";
  if (!o.is_rolling && o.expires_at && Date.parse(o.expires_at) <= Date.now()) e.expires_at = "The end date has already passed.";
  if (o.apply_method === "external_link" && !o.apply_url) e.apply_url = "An external-link opportunity needs an apply link.";
  if (o.source_type === "curated_external" && !o.source_url) e.source_url = "A curated external opportunity needs its source link.";
  if (o.verification === "rejected") e.verification = "A rejected opportunity cannot be published.";
  return e;
}

const SELECT_LIST = "id, kind, title, status, verification, provider_name, source_type, institution_id, eligible_unit_id, expires_at, is_rolling, published_at, created_at, updated_at";

export function registerOpportunities(app: Hono<any, any, any>) {
  app.get("/opportunities", async (c) => {
    const { supabase } = await staffCtx(c, "communities.moderate");
    const status = c.req.query("status");
    if (status && !STATUSES.includes(status)) throw new HttpError(422, "Invalid status.");
    let q = supabase.from("opportunities").select(SELECT_LIST)
      .lt("id", posInt(c.req.query("cursor")) ?? Number.MAX_SAFE_INTEGER).order("id", { ascending: false }).limit(PAGE + 1);
    if (status) q = q.eq("status", status);
    const kind = c.req.query("kind");
    if (kind) q = q.eq("kind", kind);
    const { data, error } = await q;
    if (error) throw error;
    const rows = data ?? [];
    const page = rows.slice(0, PAGE);
    return json({ data: page, next_cursor: rows.length > PAGE ? String(page[page.length - 1].id) : null });
  });

  app.get("/opportunities/:id", async (c) => {
    const { supabase } = await staffCtx(c, "communities.moderate");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const { data: o, error } = await supabase.from("opportunities").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!o) throw new HttpError(404, "Not found.");
    const [rel, users, s, a, v] = await Promise.all([
      hydrate(supabase, [id]),
      userMap(supabase, [o.verified_by, o.created_by].filter(Boolean) as number[]),
      ...["save", "apply_click", "view"].map((act) =>
        supabase.from("opportunity_interactions").select("user_id", { count: "exact", head: true }).eq("opportunity_id", id).eq("action", act)),
    ]);
    return json({
      ...o, ...rel.get(id),
      verified_by_user: o.verified_by ? liteUser(users.get(o.verified_by)) : null,
      created_by_user: o.created_by ? liteUser(users.get(o.created_by)) : null,
      counts: { saves: (s as any).count ?? 0, apply_clicks: (a as any).count ?? 0, views: (v as any).count ?? 0 },
    });
  });

  app.post("/opportunities", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.moderate");
    const b = await readBody(c);
    const { e, p } = validate(b, true);
    const r = await parseRel(supabase, b);
    Object.assign(e, r.e);
    if (!Object.keys(e).length) Object.assign(e, await checkMerged(supabase, p));
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);
    const { data, error } = await supabase.from("opportunities")
      .insert({ ...p, status: "draft", verification: "unverified", created_by: userId }).select("*").single();
    if (error) throw error;
    await writeRel(supabase, data.id, r.out);
    await audit(supabase, userId, "opportunity.create", { kind: "opportunity", id: data.id }, { title: data.title, kind: data.kind, source_type: data.source_type });
    return json(data, 201);
  });

  app.patch("/opportunities/:id", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.moderate");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const { data: before, error: be } = await supabase.from("opportunities").select("*").eq("id", id).maybeSingle();
    if (be) throw be;
    if (!before) throw new HttpError(404, "Not found.");
    if (before.status === "closed" || before.status === "withdrawn") throw new HttpError(409, "A closed opportunity can't be edited.");

    const b = await readBody(c);
    const { e, p } = validate(b, false);
    const r = await parseRel(supabase, b);
    Object.assign(e, r.e);
    if (!Object.keys(e).length) Object.assign(e, await checkMerged(supabase, { ...before, ...p }));
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);

    const relChanged = r.out.skills !== undefined || r.out.interests !== undefined || r.out.seek_kinds !== undefined;
    if (!Object.keys(p).length && !relChanged) throw new HttpError(422, "Nothing to update.");
    const material = relChanged || MATERIAL.some((k) => k in p && p[k] !== before[k]);
    const reset = material && before.verification === "verified";
    const patch = reset ? { ...p, verification: "unverified", verified_by: null, verified_at: null, verification_note: null } : p;

    let row = before;
    if (Object.keys(patch).length) {
      const { data, error } = await supabase.from("opportunities").update(patch).eq("id", id).select("*").single();
      if (error) {
        if ((error as { code?: string }).code === "23514") throw new HttpError(422, "That change would leave a published opportunity without an end date, apply link or source.");
        throw error;
      }
      row = data;
    }
    await writeRel(supabase, id, r.out);
    const changes: Record<string, unknown> = {};
    for (const k of Object.keys(p)) changes[k] = { from: before[k] ?? null, to: p[k] };
    await audit(supabase, userId, "opportunity.edit", { kind: "opportunity", id }, { changes, relations_changed: relChanged, verification_reset: reset });
    return json({ ...row, verification_reset: reset });
  });

  // Verification is a staff judgement with a recorded basis. Rejecting a live opportunity withdraws it.
  app.post("/opportunities/:id/verify", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.manage");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const b = await readBody(c);
    const verification = String(b.verification ?? "");
    const note = line(b.note, 500);
    const e: Record<string, string> = {};
    if (!VERIFICATIONS.includes(verification)) e.verification = "Choose verified, unverified, self_reported or rejected.";
    if (note.length < 10) e.note = "Record the source and how you confirmed it (at least 10 characters).";
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);

    const { data: before, error: be } = await supabase.from("opportunities").select("id, status, verification").eq("id", id).maybeSingle();
    if (be) throw be;
    if (!before) throw new HttpError(404, "Not found.");
    const ok = verification === "verified";
    const patch: Record<string, unknown> = {
      verification, verification_note: note,
      verified_by: ok ? userId : null, verified_at: ok ? new Date().toISOString() : null,
    };
    const withdrawn = verification === "rejected" && before.status === "published";
    if (withdrawn) patch.status = "withdrawn";
    const { data, error } = await supabase.from("opportunities").update(patch).eq("id", id).select("*").single();
    if (error) throw error;
    await audit(supabase, userId, "opportunity.verify", { kind: "opportunity", id }, { from: before.verification, to: verification, note, withdrawn });
    return json(data);
  });

  app.post("/opportunities/:id/publish", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.manage");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const { data: o, error: oe } = await supabase.from("opportunities").select("*").eq("id", id).maybeSingle();
    if (oe) throw oe;
    if (!o) throw new HttpError(404, "Not found.");
    if (o.status !== "draft" && o.status !== "pending_review") throw new HttpError(409, "Only a draft or pending opportunity can be published.");
    const e = publishProblems(o);
    if (Object.keys(e).length) throw new HttpError(422, "Not ready to publish.", e);
    const { data, error } = await supabase.from("opportunities")
      .update({ status: "published", published_at: new Date().toISOString() }).eq("id", id).select("*").single();
    if (error) throw error;
    await audit(supabase, userId, "opportunity.publish", { kind: "opportunity", id }, { verification: o.verification, expires_at: o.expires_at, is_rolling: o.is_rolling });
    return json(data);
  });

  app.post("/opportunities/:id/close", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.moderate");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const reason = line((await readBody(c)).reason, 300);
    const { data, error } = await supabase.from("opportunities").update({ status: "closed" }).eq("id", id).eq("status", "published").select("*").maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(409, "Only a published opportunity can be closed.");
    await audit(supabase, userId, "opportunity.close", { kind: "opportunity", id }, { reason: reason || null });
    return json(data);
  });

  // Drafts only: a draft that never went live can be discarded. Anything that was published stays on record.
  app.delete("/opportunities/:id", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.moderate");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const { data, error } = await supabase.from("opportunities").delete().eq("id", id).eq("status", "draft").select("id, title").maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(409, "Only a draft can be deleted.");
    await audit(supabase, userId, "opportunity.delete", { kind: "opportunity", id }, { title: data.title });
    return json({ ok: true });
  });
}
