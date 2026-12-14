/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient, type SupabaseClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { getDiscoveries } from "../_shared/opportunity/discoveries.ts";

// Remembers the visit and what was shown, so discovery notifications stay quiet about it. Never fails the page.
async function remember(supabase: SupabaseClient, userId: number, items: { type: string; data: { id: number } }[]) {
  const opened = await supabase.from("discovery_state")
    .upsert({ user_id: userId, opened_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (opened.error) console.error("[discoveries] open not recorded:", opened.error.message);

  const rows = items.filter((i) => i.type === "person" || i.type === "opportunity")
    .map((i) => ({ user_id: userId, target_kind: i.type, target_id: i.data.id }));
  if (!rows.length) return;
  const seen = await supabase.from("discovery_seen")
    .upsert(rows, { onConflict: "user_id,target_kind,target_id", ignoreDuplicates: true });
  if (seen.error) console.error("[discoveries] seen not recorded:", seen.error.message);
}

// GET /users/discoveries?cursor=&refresh=1
// Opportunities, people and communities discovered from declared data, each with reasons.
// `status` explains an empty page honestly: personalization_off | no_declared_data | nothing_yet.
export function registerDiscoveries(app: Hono<any, any, any>) {
  app.get("/discoveries", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const body = await getDiscoveries({
      supabase, viewerId: userId, cursor: c.req.query("cursor") ?? null, refresh: c.req.query("refresh") === "1",
    });
    await remember(supabase, userId, (body.items ?? []) as { type: string; data: { id: number } }[]);
    return json(body);
  });
}
