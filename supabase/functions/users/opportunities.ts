/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { OPP_KINDS, explain, hydrate, loadMatchCtx, shapePublic } from "../_shared/opportunity/inventory.ts";

const posInt = (v: unknown) => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const ACTIONS = ["save", "unsave", "dismiss", "undismiss", "apply_click", "view"];

// GET  /users/opportunities?kind=&saved=1&limit=&offset=   live, eligible opportunities with match reasons
// GET  /users/opportunities/:id                              one live opportunity
// POST /users/opportunity-action/:id   { action }            save | unsave | dismiss | undismiss | apply_click | view
export function registerOpportunities(app: Hono<any, any, any>) {
  app.get("/opportunities", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const limit = Math.min(30, Math.max(1, parseInt(c.req.query("limit") ?? "20", 10) || 20));
    const offset = Math.max(0, parseInt(c.req.query("offset") ?? "0", 10) || 0);
    const kind = c.req.query("kind");
    if (kind && !OPP_KINDS.includes(kind)) return json({ message: "Invalid kind." }, 422);
    const savedOnly = c.req.query("saved") === "1";

    const ctx = await loadMatchCtx(supabase, userId);
    const { data: ints, error: ie } = await supabase.from("opportunity_interactions").select("opportunity_id, action")
      .eq("user_id", userId).in("action", ["save", "dismiss"]).limit(2000);
    if (ie) throw ie;
    const saved = new Set<number>(), dismissed = new Set<number>();
    for (const r of ints ?? []) (r.action === "save" ? saved : dismissed).add(r.opportunity_id as number);

    const base = { personalized: ctx.enabled && ctx.declared, personalization_enabled: ctx.enabled };
    if (savedOnly && !saved.size) return json({ data: [], has_more: false, ...base });

    let q = supabase.from("opportunities_live").select("*").order("id", { ascending: false }).limit(300);
    if (kind) q = q.eq("kind", kind);
    q = ctx.inst ? q.or(`institution_id.is.null,institution_id.eq.${ctx.inst}`) : q.is("institution_id", null);
    if (savedOnly) q = q.in("id", [...saved]);
    const { data: rows, error } = await q;
    if (error) throw error;

    const rel = await hydrate(supabase, (rows ?? []).map((r: any) => r.id as number));
    const items = (rows ?? [])
      .filter((o: any) => savedOnly || !dismissed.has(o.id))
      .map((o: any) => ({ o, ex: explain(o, rel.get(o.id)!, ctx) }))
      .filter((x) => x.ex.eligible);
    const end = (o: any) => (o.is_rolling || !o.expires_at ? Infinity : Date.parse(o.expires_at));
    items.sort((a, b) => b.ex.score - a.ex.score || end(a.o) - end(b.o) || b.o.id - a.o.id);

    const page = items.slice(offset, offset + limit);
    return json({
      data: page.map((x) => shapePublic(x.o, rel.get(x.o.id), { reasons: x.ex.reasons, saved: saved.has(x.o.id) })),
      has_more: items.length > offset + limit,
      ...base,
    });
  });

  app.get("/opportunities/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const id = posInt(c.req.param("id"));
    if (!id) return json({ message: "Not found." }, 404);
    const { data: o, error } = await supabase.from("opportunities_live").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!o) return json({ message: "Not found." }, 404);
    const ctx = await loadMatchCtx(supabase, userId);
    if (o.institution_id && ctx.inst !== o.institution_id) return json({ message: "Not found." }, 404);
    const rel = await hydrate(supabase, [id]);
    const ex = explain(o, rel.get(id)!, ctx);
    if (!ex.eligible) return json({ message: "Not found." }, 404);
    const { data: s } = await supabase.from("opportunity_interactions").select("action")
      .eq("user_id", userId).eq("opportunity_id", id).eq("action", "save").maybeSingle();
    return json(shapePublic(o, rel.get(id), { reasons: ex.reasons, saved: !!s }));
  });

  app.post("/opportunity-action/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const id = posInt(c.req.param("id"));
    const b = await c.req.json().catch(() => ({}));
    const action = String(b?.action ?? "");
    if (!id) return json({ message: "Not found." }, 404);
    if (!ACTIONS.includes(action)) return json({ message: "Invalid action." }, 422);

    const undo = action === "unsave" || action === "undismiss";
    const { data: o } = await supabase.from("opportunities_live").select("id, apply_method, apply_url").eq("id", id).maybeSingle();
    if (!o && !undo) return json({ message: "This opportunity is no longer available." }, 404);

    const del = (a: string) => supabase.from("opportunity_interactions").delete().eq("user_id", userId).eq("opportunity_id", id).eq("action", a);
    const put = (a: string) => supabase.from("opportunity_interactions")
      .upsert({ user_id: userId, opportunity_id: id, action: a }, { onConflict: "user_id,opportunity_id,action", ignoreDuplicates: true });
    const ops = {
      save: [del("dismiss"), put("save")],
      dismiss: [del("save"), put("dismiss")],
      unsave: [del("save")],
      undismiss: [del("dismiss")],
      apply_click: [put("apply_click")],
      view: [put("view")],
    }[action as "save"]!;
    for (const op of ops) { const r = await op; if (r.error) throw r.error; }
    return json({ ok: true, action, ...(action === "apply_click" && o ? { apply_method: o.apply_method, apply_url: o.apply_url } : {}) });
  });
}
