/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { json } from "../_shared/response.ts";
import { HttpError } from "../_shared/services/communityAccess.ts";
import { audit, staffCtx } from "./core.ts";
import { posInt, readBody } from "./util.ts";

const VERIF = ["verified", "unverified", "conflicting"];
const KEY_RE = /^[a-z0-9_]{2,30}$/;
const PAGE = 50;

export function registerAcademic(app: Hono<any, any, any>) {
  // Units, programmes and their official communities for one institution, with open-discrepancy counts.
  app.get("/academic-units", async (c) => {
    const { supabase } = await staffCtx(c, "communities.moderate");
    const inst = posInt(c.req.query("institution_id"));
    if (!inst) throw new HttpError(422, "institution_id is required.");
    const [u, p, d] = await Promise.all([
      supabase.from("academic_units")
        .select("id, parent_id, kind, name, aliases, sort_order, is_active, source_url, verification, last_verified_at, note")
        .eq("institution_id", inst).order("sort_order", { ascending: true }).order("id", { ascending: true }).limit(1000),
      supabase.from("academic_programmes")
        .select("id, unit_id, tier, award, name, is_active, verification, source_url, note").eq("institution_id", inst).order("id").limit(1000),
      supabase.from("reference_discrepancies").select("entity_kind, entity_id").eq("institution_id", inst).eq("status", "open").limit(2000),
    ]);
    if (u.error) throw u.error;
    if (p.error) throw p.error;
    if (d.error) throw d.error;
    const units = u.data ?? [];
    const ids = units.map((x: any) => x.id as number);

    const { data: comms, error: ce } = ids.length
      ? await supabase.from("communities").select("id, slug, academic_unit_id, discoverability, members_count")
        .in("academic_unit_id", ids).not("academic_origin", "is", null)
      : { data: [] as any[], error: null };
    if (ce) throw ce;
    const commBy = new Map((comms ?? []).map((x: any) => [x.academic_unit_id as number, x]));
    const open = new Map<number, number>();
    for (const r of d.data ?? []) if (r.entity_kind === "unit" && r.entity_id) open.set(r.entity_id, (open.get(r.entity_id) ?? 0) + 1);
    return json({
      units: units.map((x: any) => ({ ...x, community: commBy.get(x.id) ?? null, open_discrepancies: open.get(x.id) ?? 0 })),
      programmes: p.data ?? [],
      open_total: (d.data ?? []).length,
    });
  });

  // Correct or verify a unit. Renames keep the old name as an alias so existing text still resolves.
  app.patch("/academic-units/:id", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.manage");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const b = await readBody(c);
    const { data: before, error: be } = await supabase.from("academic_units").select("*").eq("id", id).maybeSingle();
    if (be) throw be;
    if (!before) throw new HttpError(404, "Not found.");

    const e: Record<string, string> = {};
    const patch: Record<string, unknown> = {};
    const note = String(b.note ?? "").trim().slice(0, 500);
    if (b.verification !== undefined) {
      if (!VERIF.includes(String(b.verification))) e.verification = "Choose verified, unverified or conflicting.";
      else {
        patch.verification = b.verification;

        patch.verified_by = userId;
        patch.last_verified_at = new Date().toISOString();
        if (b.verification === "verified" && note.length < 10) e.note = "Record the source and how you confirmed it.";
      }
    }
    if (b.note !== undefined && !e.note) patch.note = note || null;
    if (b.is_active !== undefined) {
      if (typeof b.is_active !== "boolean") e.is_active = "is_active must be true or false."; else patch.is_active = b.is_active;
    }
    if (b.name !== undefined) {
      const n = String(b.name ?? "").trim().replace(/\s+/g, " ");
      if (n.length < 2 || n.length > 120) e.name = "Name must be 2 to 120 characters.";
      else if (n !== before.name) {
        patch.name = n;
        patch.aliases = [...new Set([...(before.aliases ?? []), before.name])];
      }
    }
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);
    if (!Object.keys(patch).length) throw new HttpError(422, "Nothing to update.");

    const { data, error } = await supabase.from("academic_units").update(patch).eq("id", id).select("*").single();
    if (error) {
      if ((error as { code?: string }).code === "23505") throw new HttpError(409, "Another unit already has that name here.");
      throw error;
    }
    if (patch.is_active === false) {
      await supabase.from("communities").update({ discoverability: "unlisted" }).eq("academic_unit_id", id).not("academic_origin", "is", null);
    }
    const changes: Record<string, unknown> = {};
    for (const k of Object.keys(patch)) changes[k] = { from: (before as any)[k] ?? null, to: patch[k] };
    await audit(supabase, userId, "academic.unit.edit", { kind: "academic_unit", id }, { changes });
    return json(data);

  });

  // List or unlist the official community of a unit. Only verified, active units may be listed.
  app.post("/academic-units/:id/listing", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.manage");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const listed = (await readBody(c)).listed;
    if (typeof listed !== "boolean") throw new HttpError(422, "listed must be true or false.");
    const { data: unit } = await supabase.from("academic_units").select("id, is_active, verification").eq("id", id).maybeSingle();
    if (!unit) throw new HttpError(404, "Not found.");
    if (listed && !(unit.is_active && unit.verification === "verified")) throw new HttpError(409, "Only a verified, active unit can be listed.");
    const { data, error } = await supabase.from("communities")
      .update({ discoverability: listed ? "listed" : "unlisted", updated_at: new Date().toISOString() })
      .eq("academic_unit_id", id).not("academic_origin", "is", null).select("id, slug, discoverability").maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(404, "This unit has no official community yet. Provision first.");
    await audit(supabase, userId, listed ? "academic.community.list" : "academic.community.unlist", { kind: "community", id: data.id }, { unit_id: id });
    return json(data);
  });

  app.get("/academic-discrepancies", async (c) => {
    const { supabase } = await staffCtx(c, "communities.moderate");
    const status = c.req.query("status") ?? "open";
    if (!["open", "resolved", "dismissed"].includes(status)) throw new HttpError(422, "Invalid status.");
    const inst = posInt(c.req.query("institution_id"));
    let q = supabase.from("reference_discrepancies").select("*").eq("status", status)
      .lt("id", posInt(c.req.query("cursor")) ?? Number.MAX_SAFE_INTEGER).order("id", { ascending: false }).limit(PAGE + 1);
    if (inst) q = q.eq("institution_id", inst);
    const { data, error } = await q;
    if (error) throw error;
    const rows = data ?? [];

    const page = rows.slice(0, PAGE);
    return json({ data: page, next_cursor: rows.length > PAGE ? String(page[page.length - 1].id) : null });
  });

  app.post("/academic-discrepancies/:id", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.manage");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const b = await readBody(c);
    const status = String(b.status ?? "");
    const resolution = String(b.resolution ?? "").trim().slice(0, 500);
    const e: Record<string, string> = {};
    if (!["resolved", "dismissed"].includes(status)) e.status = "Choose resolved or dismissed.";
    if (resolution.length < 5) e.resolution = "Record what was decided and why.";
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);
    const { data, error } = await supabase.from("reference_discrepancies")
      .update({ status, resolution, resolved_by: userId, resolved_at: new Date().toISOString() })
      .eq("id", id).eq("status", "open").select("*").maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(409, "This item is already closed or doesn't exist.");
    await audit(supabase, userId, "academic.discrepancy." + status, { kind: "discrepancy", id }, { resolution });
    return json(data);
  });

  // Creates the missing official communities (unlisted) and unlists discontinued ones. Idempotent.
  app.post("/academic-provision", async (c) => {
    const { supabase, userId } = await staffCtx(c, "communities.manage");
    const b = await readBody(c);
    const inst = posInt(b.institution_id);
    const key = String(b.account_key ?? "anaija");
    if (!inst) throw new HttpError(422, "institution_id is required.");
    if (!KEY_RE.test(key)) throw new HttpError(422, "Invalid account key.");

    const { data, error } = await supabase.rpc("academic_provision", { p_institution: inst, p_account_key: key, p_actor: userId });
    if (error) {
      const m = String(error.message ?? "");
      if (m.includes("official_account_not_active")) throw new HttpError(409, "That official account isn't active.");
      if (m.includes("institution_not_found")) throw new HttpError(404, "Institution not found.");
      console.error("[academic-provision]", JSON.stringify({ code: (error as any).code, message: m, details: (error as any).details, hint: (error as any).hint }));
      throw new HttpError(500, `Provisioning failed${(error as any).code ? ` (${(error as any).code})` : ""}: ${m.slice(0, 300)}`);
      throw error;
    }
    return json(data);
  });
}
