/// <reference path="../_shared/deno-shim.d.ts" />
import { Hono } from "hono";
import { AuthError, requireAuth, serviceClient } from "../_shared/auth.ts";
import { resolveAvatarUrl } from "../_shared/avatar.ts";
import { json, handleCors } from "../_shared/response.ts";

// Routes (full path as the function sees it). Balances only ever change inside SQL (shishi_post / shishi_award).
//   /wallet               own balances + lifetime totals
//   /wallet/ledger        own history, cursor-paginated (?cursor=<ledger id>)
//   /wallet/leaderboard   weekly contribution ranking: names and earned totals only, never balances
//   /wallet/streak        own participation streak, derived from the ledger (display only)
//   /wallet/invite        own invite code + funnel + milestones; also advances referrals (SQL pays, idempotently)
//   /wallet/invite/open   PUBLIC: counts a link open for a code (?code=)
//   POST /wallet/invite/claim   add an invite code to a brand-new account
const app = new Hono().basePath("/wallet");

app.use("*", async (c, next) => {
  const cors = handleCors(c.req.raw);
  if (cors) return cors;
  await next();
});

app.onError((err) => {
  if (err instanceof AuthError) return json({ message: err.message }, err.status);
  console.error(err);
  return json({ message: "Something went wrong." }, 500);
});

app.notFound(() => json({ message: "Not found." }, 404));

const enabled = async (supabase: ReturnType<typeof serviceClient>) => {
  const { data } = await supabase.from("shishi_config").select("value").eq("key", "economy_enabled").maybeSingle();
  return data?.value === true;
};

const advance = async (supabase: ReturnType<typeof serviceClient>, userId: number) => {
  const { error } = await supabase.rpc("referral_advance_all", { p_user: userId });
  if (error) console.error("[referral] advance failed", error.message);
};

const CLAIM_MSG: Record<string, string> = {
  invalid_code: "That code doesn't match anyone.",
  self_referral: "You can't use your own code.",
  already_referred: "You've already added an invite code.",
  not_eligible: "Invite codes can only be added in your first few days.",
  inviter_ineligible: "That code can't be used.",
};

app.get("/", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const { data, error } = await supabase.from("shishi_wallets")
    .select("available, pending, lifetime_earned, lifetime_spent").eq("user_id", userId).maybeSingle();
  if (error) throw error;
  return json({
    economy_enabled: await enabled(supabase),
    available: data?.available ?? 0,
    pending: data?.pending ?? 0,
    lifetime_earned: data?.lifetime_earned ?? 0,
    lifetime_spent: data?.lifetime_spent ?? 0,
  });
});

app.get("/ledger", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const n = parseInt(c.req.query("cursor") ?? "", 10);
  const cursor = Number.isFinite(n) && n > 0 ? n : Number.MAX_SAFE_INTEGER;
  const { data, error } = await supabase.from("shishi_ledger")
    .select("id, kind, source, avail_delta, pend_delta, rule_key, created_at")
    .eq("user_id", userId).lt("id", cursor).order("id", { ascending: false }).limit(31);
  if (error) throw error;
  const rows = data ?? [];
  const page = rows.slice(0, 30);

  const keys = [...new Set(page.map((r: any) => r.rule_key).filter(Boolean))] as string[];
  const { data: rules } = keys.length
    ? await supabase.from("shishi_reward_rules").select("key, label").in("key", keys)
    : { data: [] as any[] };
  const label = new Map((rules ?? []).map((r: any) => [r.key, r.label]));

  return json({
    data: page.map((r: any) => ({
      id: r.id, kind: r.kind, source: r.source,
      available_change: r.avail_delta, pending_change: r.pend_delta,
      rule_key: r.rule_key ?? null,
      label: r.rule_key ? (label.get(r.rule_key) ?? null) : null,
      created_at: r.created_at,
    })),
    next_cursor: rows.length > 30 ? String(page[page.length - 1].id) : null,
  });
});

app.get("/leaderboard", async (c) => {
  const supabase = serviceClient();
  await requireAuth(c.req.raw, supabase);
  const { data: cfg } = await supabase.from("shishi_config").select("value").eq("key", "leaderboard_size").maybeSingle();
  const size = Number.isInteger(cfg?.value) && cfg!.value > 0 && cfg!.value <= 50 ? (cfg!.value as number) : 5;
  const { data, error } = await supabase.rpc("shishi_weekly_leaderboard", { p_limit: size });
  if (error) throw error;
  return json({
    economy_enabled: await enabled(supabase),
    data: (data ?? []).map((r: any) => ({
      rank: Number(r.rank), user_id: r.user_id, username: r.username, name: r.name,
      avatar: resolveAvatarUrl(r.avatar), earned: Number(r.earned),
    })),
  });
});

app.get("/streak", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  await advance(supabase, userId);
  const { data, error } = await supabase.rpc("shishi_streak", { p_user: userId });
  if (error) throw error;
  return json({ economy_enabled: await enabled(supabase), ...data });
});

app.get("/invite", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  await advance(supabase, userId);
  const { data, error } = await supabase.rpc("referral_summary", { p_user: userId });
  if (error) throw error;
  const { data: ms } = await supabase.rpc("referral_milestone_progress", { p_user: userId });
  const { data: cc } = await supabase.rpc("referral_can_claim", { p_user: userId });
  return json({
    economy_enabled: await enabled(supabase),
    ...data,
    can_claim: cc === true,
    milestones: ms ?? { retained: 0, items: [] },
    invitees: (data?.invitees ?? []).map((i: any) => ({ ...i, avatar: resolveAvatarUrl(i.avatar) })),
  });
});

app.post("/invite/claim", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const body = await c.req.json().catch(() => ({}));
  const code = String(body?.code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
  if (code.length < 4) return json({ message: "Enter a valid invite code." }, 422);
  const { data, error } = await supabase.rpc("referral_claim", { p_user: userId, p_code: code });
  if (error) throw error;
  if (data?.claimed !== true) return json({ message: CLAIM_MSG[data?.reason] ?? "That code can't be used." }, 422);
  return json({ claimed: true });
});

app.get("/invite/open", async (c) => {
  const code = (c.req.query("code") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
  if (code.length < 4) return json({ valid: false });
  const supabase = serviceClient();
  const { data, error } = await supabase.rpc("referral_open", { p_code: code });
  if (error) console.error("[referral] open failed", error.message);
  return json({ valid: data === true });
});

Deno.serve(app.fetch);
