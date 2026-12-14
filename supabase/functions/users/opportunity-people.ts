/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { resolveAvatarUrl } from "../_shared/avatar.ts";
import { declaredPeople } from "../_shared/opportunity/people.ts";

// GET /users/people-matches?limit=12  ->  people who share declared context with the viewer, each with readable reasons.
// Empty `data` with insufficient=true means "not enough declared data": the client shows honest alternatives, never filler.
export function registerOpportunityPeople(app: Hono<any, any, any>) {
  app.all("/people-matches", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const limit = Math.min(30, Math.max(1, parseInt(c.req.query("limit") ?? "12", 10) || 12));

    const { data: pz, error: pzErr } = await supabase.from("user_personalization")
      .select("personalization_enabled").eq("user_id", userId).maybeSingle();
    if (pzErr) throw pzErr;
    if (pz && pz.personalization_enabled === false) {
      return json({ data: [], personalization_enabled: false, insufficient: false });
    }

    const picked = await declaredPeople({ supabase, viewerId: userId, size: limit });
    if (!picked.length) return json({ data: [], personalization_enabled: true, insufficient: true });

    const { data: users, error } = await supabase.from("users")
      .select("id, name, username, avatar_key, avatar").in("id", picked.map((p) => p.uid));
    if (error) throw error;
    const byId = new Map((users ?? []).map((u: any) => [u.id as number, u]));

    const data = picked.filter((p) => byId.has(p.uid)).map((p) => {
      const u: any = byId.get(p.uid);
      return {
        id: u.id, name: u.name, username: u.username,
        avatar: resolveAvatarUrl(u.avatar_key ?? u.avatar),
        reason: p.reason, reasons: p.reasons,
      };
    });
    return json({ data, personalization_enabled: true, insufficient: data.length === 0 });
  });
}
