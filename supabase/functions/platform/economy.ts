/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import type { SupabaseClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { HttpError } from "../_shared/services/communityAccess.ts";
import { staffCtx } from "./core.ts";
import { liteUser, posInt, readBody, userMap } from "./util.ts";

// Staff economy console. Mutations call the SQL functions, which write platform_audit_log themselves.
//   GET  /economy/overview   /economy/rules   /economy/holds   /economy/reconcile   /economy/ledger?user_id=
//   POST /economy/rules  /economy/config  /economy/holds/:id/release|reject  /economy/ledger/:id/reverse  /economy/adjust

const CATEGORIES = ["participation", "creation", "discovery", "commerce", "referral", "campaign"];
const SOURCES = ["contribution", "promotional", "admin", "purchased"];
const KNOWN: Record<string, [number, string]> = {
  economy_disabled: [409, "The Shishi economy is switched off."],
  reference_required: [422, "A reference is required."],
  user_ineligible: [422, "This user is not eligible."],
  insufficient_balance: [422, "The user has already spent this Shishi, so it can't be taken back."],
  hold_not_found: [404, "Pending reward not found."],
  entry_not_reversible: [422, "This entry can't be reversed."],
  reason_required: [422, "A reason is required."],
  amount_required: [422, "An amount is required."],
  idempotency_key_required: [422, "An idempotency key is required."],
};

async function rpc(supabase: SupabaseClient, fn: string, args: Record<string, unknown>) {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) {
    if ((error as any).code === "23505") throw new HttpError(409, "Already processed.");
    for (const k of Object.keys(KNOWN)) if (String(error.message).includes(k)) throw new HttpError(KNOWN[k][0], KNOWN[k][1]);
    throw error;
  }
  return data;
}

const optInt = (v: unknown, field: string) => {
  if (v === null || v === undefined || v === "") return null;
  const n = posInt(v);
  if (n === null) throw new HttpError(422, `${field} must be a positive whole number.`);
  return n;
};
const optDate = (v: unknown, field: string) => {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new HttpError(422, `${field} is not a valid date.`);
  return d.toISOString();
};

export function registerEconomy(app: Hono<any, any, any>) {
  app.get("/economy/overview", async (c) => {
    const { supabase } = await staffCtx(c, "economy.view");
    const [{ data: cfg }, { count: rules }, { data: drift }] = await Promise.all([
      supabase.from("shishi_config").select("key, value"),
      supabase.from("shishi_reward_rules").select("key", { count: "exact", head: true }),
      supabase.rpc("shishi_wallet_reconcile"),
    ]);
    return json({
      config: Object.fromEntries((cfg ?? []).map((r: any) => [r.key, r.value])),
      rules: rules ?? 0,
      wallet_mismatches: (drift ?? []).length,
    });
  });

  app.get("/economy/rules", async (c) => {
    const { supabase } = await staffCtx(c, "economy.view");
    const { data, error } = await supabase.from("shishi_reward_rules").select("*").order("category").order("key");
    if (error) throw error;
    return json({ data: data ?? [] });
  });

  app.post("/economy/rules", async (c) => {
    const { supabase, userId } = await staffCtx(c, "economy.configure");
    const b = await readBody(c);
    const key = String(b.key ?? "");
    if (!/^[a-z0-9_.]{2,60}$/.test(key)) throw new HttpError(422, "Key must be 2-60 lowercase letters, digits, dots or underscores.");
    const label = String(b.label ?? "").trim();
    if (!label || label.length > 120) throw new HttpError(422, "Label is required (max 120 characters).");
    if (!CATEGORIES.includes(b.category)) throw new HttpError(422, "Invalid category.");
    const source = b.source ?? "contribution";
    if (!SOURCES.includes(source)) throw new HttpError(422, "Invalid source.");
    const amount = posInt(b.amount);
    if (amount === null) throw new HttpError(422, "Amount must be a positive whole number.");
    const startsAt = optDate(b.starts_at, "starts_at");
    const endsAt = optDate(b.ends_at, "ends_at");
    if (startsAt && endsAt && endsAt <= startsAt) throw new HttpError(422, "End must be after start.");
    await rpc(supabase, "shishi_rule_upsert", {
      p_actor: userId, p_key: key, p_label: label, p_category: b.category, p_amount: amount, p_source: source,
      p_active: b.active === true, p_requires_review: b.requires_review === true,
      p_daily_cap: optInt(b.daily_cap, "daily_cap"), p_weekly_cap: optInt(b.weekly_cap, "weekly_cap"),
      p_user_cap: optInt(b.user_cap, "user_cap"), p_budget_total: optInt(b.budget_total, "budget_total"),
      p_starts_at: startsAt, p_ends_at: endsAt,
    });
    return json({ ok: true });
  });

  app.post("/economy/config", async (c) => {
    const b = await readBody(c);
    if (typeof b.economy_enabled === "boolean") {
      // Switching the economy ON is owner-level. Switching it off is a safety action any economy manager may take.
      const { supabase, userId } = await staffCtx(c, b.economy_enabled ? "economy.adjust" : "economy.configure");
      await rpc(supabase, "shishi_set_config", { p_actor: userId, p_key: "economy_enabled", p_value: b.economy_enabled });
      return json({ ok: true });
    }
    if (b.leaderboard_size !== undefined) {
      const { supabase, userId } = await staffCtx(c, "economy.configure");
      const n = posInt(b.leaderboard_size);
      if (n === null || n > 50) throw new HttpError(422, "Leaderboard size must be between 1 and 50.");
      await rpc(supabase, "shishi_set_config", { p_actor: userId, p_key: "leaderboard_size", p_value: n });
      return json({ ok: true });
    }
    throw new HttpError(422, "Nothing to change.");
  });

  app.get("/economy/holds", async (c) => {
    const { supabase } = await staffCtx(c, "rewards.review");
    const { data, error } = await supabase.rpc("shishi_open_holds", { p_limit: 100 });
    if (error) throw error;
    const open = data ?? [];
    const users = await userMap(supabase, open.map((h: any) => h.user_id));
    return json({
      data: open.map((h: any) => ({
        id: h.id, user_id: h.user_id, user: liteUser(users.get(h.user_id)), amount: h.pend_delta,
        source: h.source, rule_key: h.rule_key, ref_type: h.ref_type, ref_id: h.ref_id, created_at: h.created_at,
      })),
    });
  });

  app.post("/economy/holds/:id/release", async (c) => {
    const { supabase, userId } = await staffCtx(c, "rewards.review");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    return json({ ledger_id: await rpc(supabase, "shishi_release", { p_hold: id, p_actor: userId }) });
  });

  app.post("/economy/holds/:id/reject", async (c) => {
    const { supabase, userId } = await staffCtx(c, "rewards.review");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const b = await readBody(c);
    return json({ ledger_id: await rpc(supabase, "shishi_reject", { p_hold: id, p_actor: userId, p_reason: String(b.reason ?? "") }) });
  });

  app.post("/economy/ledger/:id/reverse", async (c) => {
    const { supabase, userId } = await staffCtx(c, "rewards.review");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const b = await readBody(c);
    return json({ ledger_id: await rpc(supabase, "shishi_reverse", { p_entry: id, p_actor: userId, p_reason: String(b.reason ?? "") }) });
  });

  app.post("/economy/adjust", async (c) => {
    const { supabase, userId } = await staffCtx(c, "economy.adjust");
    const b = await readBody(c);
    const user = posInt(b.user_id);
    const amount = Number(b.amount);
    if (!user || !Number.isInteger(amount) || amount === 0) throw new HttpError(422, "user_id and a non-zero whole amount are required.");
    const idem = String(b.idempotency_key ?? "");
    if (idem.length < 8) throw new HttpError(422, "idempotency_key (8+ characters) is required.");
    return json({ ledger_id: await rpc(supabase, "shishi_admin_adjust", {
      p_actor: userId, p_user: user, p_amount: amount, p_reason: String(b.reason ?? ""), p_idem: `adjust:${idem}`,
    }) });
  });

  app.get("/economy/reconcile", async (c) => {
    const { supabase } = await staffCtx(c, "economy.view");
    const { data, error } = await supabase.rpc("shishi_wallet_reconcile");
    if (error) throw error;
    return json({ ok: (data ?? []).length === 0, mismatches: data ?? [] });
  });

  app.get("/economy/ledger", async (c) => {
    const { supabase } = await staffCtx(c, "economy.view");
    const user = posInt(c.req.query("user_id"));
    if (!user) throw new HttpError(422, "user_id is required.");
    const cursor = posInt(c.req.query("cursor")) ?? Number.MAX_SAFE_INTEGER;
    const { data, error } = await supabase.from("shishi_ledger").select("*")
      .eq("user_id", user).lt("id", cursor).order("id", { ascending: false }).limit(51);
    if (error) throw error;
    const rows = data ?? [];
    const page = rows.slice(0, 50);
    return json({ data: page, next_cursor: rows.length > 50 ? String(page[page.length - 1].id) : null });
  });
}
