/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { HttpError, canManage, loadAccess } from "../_shared/services/communityAccess.ts";

// Community Insights. Read access: the Community Leader and admins (canManage), checked on every request before
// anything is served from cache. All numbers come from the community_insights* RPCs and are counted from real rows.
const TTL = 60_000;
const PAGE = 20;
const TYPES = ["announcement", "post", "poll", "document", "article", "question"];
const cache = new Map<string, { at: number; body: unknown }>();
const hit = (k: string) => {
  const e = cache.get(k);
  return e && Date.now() - e.at < TTL ? e.body : null;
};
const keep = (k: string, body: unknown) => {
  if (cache.size > 300) cache.clear();
  cache.set(k, { at: Date.now(), body });
  return body;
};
const int = (v: unknown) => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

async function leaderAccess(c: any) {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const a = await loadAccess(supabase, int(c.req.param("id")) ?? 0, userId);
  if (!a) throw new HttpError(404, "Not found.");
  if (!canManage(a)) throw new HttpError(403, "Only the Community Leader and admins can see community insights.");
  return { supabase, a };
}

export function registerInsights(app: Hono<any, any, any>) {
  app.get("/insights/:id", async (c) => {
    const { supabase, a } = await leaderAccess(c);
    const key = `ins:${a.community.id}`;
    const cached = hit(key);
    if (cached) return json(cached);
    const { data, error } = await supabase.rpc("community_insights", { p_community: a.community.id });
    if (error) throw error;
    if (!data) throw new HttpError(404, "Not found.");
    return json(keep(key, data));
  });

  app.get("/insights-content/:id", async (c) => {
    const { supabase, a } = await leaderAccess(c);
    const sort = c.req.query("sort") === "recent" ? "recent" : "top";
    const t = c.req.query("type") ?? "";
    const type = TYPES.includes(t) ? t : null;
    const page = Math.min(Math.max(int(c.req.query("page")) ?? 1, 1), 6);
    const key = `insc:${a.community.id}:${sort}:${type ?? ""}:${page}`;
    const cached = hit(key);
    if (cached) return json(cached);
    const { data, error } = await supabase.rpc("community_insights_content", {
      p_community: a.community.id, p_sort: sort, p_type: type, p_limit: PAGE, p_offset: (page - 1) * PAGE,
    });
    if (error) throw error;
    return json(keep(key, data ?? { items: [], has_more: false }));
  });

  // Members only. Never errors for non-members: analytics must not break a read.
  app.post("/track/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const a = await loadAccess(supabase, int(c.req.param("id")) ?? 0, userId);
    if (!a || !a.role || a.banned || a.community.status !== "active") return json({ ok: true, tracked: false });
    const b: any = await c.req.json().catch(() => ({}));
    const cid = a.community.id;

    if (b.kind === "community_open") {
      await supabase.rpc("community_track", { p_community: cid, p_user: userId, p_kind: "community_open" });
      return json({ ok: true, tracked: true });
    }
    if (b.kind === "post_open" && Array.isArray(b.post_ids)) {
      const ids = [...new Set(b.post_ids.map((x: unknown) => int(x)).filter((x: number | null): x is number => x !== null))].slice(0, 20);
      if (!ids.length) return json({ ok: true, tracked: false });
      const { data } = await supabase.from("posts").select("id")
        .eq("community_id", cid).eq("is_active", true).is("deleted_at", null).in("id", ids);
      await Promise.all((data ?? []).map((p: any) =>
        supabase.rpc("community_track", { p_community: cid, p_user: userId, p_kind: "post_open", p_target: p.id })));
      return json({ ok: true, tracked: true });
    }
    return json({ message: "kind must be community_open or post_open." }, 422);
  });
}
