/// <reference path="../_shared/deno-shim.d.ts" />
import type { Context, Hono } from "hono";
import { issueToken, requireAdminAuth, serviceClient, type SupabaseClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { HttpError } from "../_shared/services/communityAccess.ts";
import { loadStaffRole, type StaffRole } from "../_shared/services/platformStaff.ts";
import { audit, staffCtx } from "./core.ts";
import { posInt, readBody } from "./util.ts";

// Control-room auth. Pre-auth routes (login, password, totp) each re-check username + password, so there is no
// half-authenticated state. Success issues a separate 8-hour 'admin-console' token.
//   POST /admin/login  /admin/password  /admin/totp/setup  /admin/totp/enable  /admin/logout
//   POST /staff/:id/credentials   (staff.manage) set a temporary password, force change, reset TOTP

const ADMIN_TOKEN_NAME = "admin-console";
const ADMIN_TTL_MS = 8 * 3_600_000;
const TOTP_REQUIRED: StaffRole[] = ["super_admin", "economy_manager"];
const BAD = "Invalid credentials.";

// ── TOTP (RFC 6238, SHA-1, 6 digits, 30s) ───────────────────────────────────────────────
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xfffff; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function b32decode(s: string): Uint8Array {
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of s.replace(/=+$/, "").toUpperCase()) {
    const i = B32.indexOf(ch); if (i < 0) throw new Error("bad base32");
    value = ((value << 5) | i) & 0xfffff; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
async function hotp(secret: Uint8Array, counter: number): Promise<string> {
  const buf = new ArrayBuffer(8); const dv = new DataView(buf);
  dv.setUint32(0, Math.floor(counter / 2 ** 32)); dv.setUint32(4, counter >>> 0);
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, buf));
  const o = h[19] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
const same = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};
/** Returns the matched time step (for replay protection) or null. */
async function verifyTotp(secret: Uint8Array, code: string, lastStep: number): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(Date.now() / 30_000);
  for (const d of [-1, 0, 1]) {
    const step = now + d;
    if (step <= lastStep) continue;
    if (same(await hotp(secret, step), code)) return step;
  }
  return null;
}

// ── secret-at-rest encryption (AES-GCM, key from ADMIN_TOTP_KEY, 32 bytes base64) ───────────
async function aesKey(): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(Deno.env.get("ADMIN_TOTP_KEY") ?? ""), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("ADMIN_TOTP_KEY must be 32 bytes, base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(), new TextEncoder().encode(plain)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return btoa(String.fromCharCode(...out));
}
async function unseal(b64: string): Promise<string> {
  const all = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await aesKey(), all.slice(12));
  return new TextDecoder().decode(pt);
}

// ── shared credential check ─────────────────────────────────────────────────────────────────
type Creds = { must_change: boolean; totp_secret: string | null; totp_enabled: boolean; totp_last_step: number };
type Checked = { supabase: SupabaseClient; userId: number; role: StaffRole; creds: Creds; ip: string };

async function checkCredentials(c: Context, b: Record<string, any>): Promise<Checked> {
  const supabase = serviceClient();
  const ip = (c.req.header("x-forwarded-for") ?? "").split(",")[0].trim();
  const { data: allowed, error: te } = await supabase.rpc("platform_admin_throttle", { p_ip: ip, p_limit: 40 });
  if (te) throw te;
  if (!allowed) throw new HttpError(429, "Too many attempts. Try again later.");

  const username = String(b.username ?? "").trim().replace(/^@/, "").toLowerCase();
  const password = String(b.password ?? "");
  if (!username || !password || password.length > 128) throw new HttpError(401, BAD);

  const { data: u, error } = await supabase.from("users").select("id, account_type, is_active, deleted_at").ilike("username", username).maybeSingle();
  if (error) throw error;
  const role = u && (u.account_type ?? "person") === "person" && u.is_active && !u.deleted_at ? await loadStaffRole(supabase, u.id) : null;
  if (!u || !role) {
    await supabase.rpc("platform_admin_verify", { p_user: 0, p_password: password }); // equalise timing
    throw new HttpError(401, BAD);
  }

  const { data: v, error: ve } = await supabase.rpc("platform_admin_verify", { p_user: u.id, p_password: password });
  if (ve) throw ve;
  if (!v?.ok) throw new HttpError(401, BAD);

  const { data: creds, error: ce } = await supabase.from("platform_admin_credentials")
    .select("must_change, totp_secret, totp_enabled, totp_last_step").eq("user_id", u.id).single();
  if (ce) throw ce;
  return { supabase, userId: u.id as number, role, creds: creds as Creds, ip };
}

async function fail(supabase: SupabaseClient, userId: number, why: string): Promise<never> {
  await supabase.rpc("platform_admin_register_failure", { p_user: userId, p_why: why });
  throw new HttpError(401, BAD);
}

/** Checks the 6-digit code against the stored secret and records the step so a code can't be replayed. */
async function requireCode(k: Checked, code: unknown) {
  if (!k.creds.totp_enabled || !k.creds.totp_secret) return;
  const step = await verifyTotp(b32decode(await unseal(k.creds.totp_secret)), String(code ?? "").replace(/\s/g, ""), Number(k.creds.totp_last_step));
  if (step === null) await fail(k.supabase, k.userId, "bad_totp");
  await k.supabase.from("platform_admin_credentials").update({ totp_last_step: step }).eq("user_id", k.userId);
}

const strong = (pw: string, username: string) =>
  pw.length >= 12 && pw.length <= 128 && pw.toLowerCase() !== username.toLowerCase();

export function registerAdminAuth(app: Hono<any, any, any>) {
  app.post("/admin/login", async (c) => {
    const b = await readBody(c);
    const k = await checkCredentials(c, b);
    if (k.creds.must_change) return json({ message: "Password change required.", code: "must_change" }, 403);
    if (TOTP_REQUIRED.includes(k.role) && !k.creds.totp_enabled) {
      return json({ message: "Authenticator setup required.", code: "needs_totp_setup" }, 403);
    }
    if (k.creds.totp_enabled) {
      if (!b.code) return json({ message: "Enter your authenticator code.", code: "totp_required" }, 401);
      await requireCode(k, b.code);
    }
    await k.supabase.rpc("platform_admin_success", { p_user: k.userId });
    const token = await issueToken(k.supabase, k.userId, ADMIN_TOKEN_NAME, ADMIN_TTL_MS);
    await audit(k.supabase, k.userId, "admin.login", { kind: "user", id: k.userId }, { ip: k.ip });
    return json({ token, role: k.role, expires_in: ADMIN_TTL_MS / 1000 });
  });

  app.post("/admin/password", async (c) => {
    const b = await readBody(c);
    const k = await checkCredentials(c, b);
    await requireCode(k, b.code);
    const next = String(b.new_password ?? "");
    if (!strong(next, String(b.username ?? ""))) throw new HttpError(422, "New password must be 12-128 characters and not your username.");
    if (next === String(b.password)) throw new HttpError(422, "New password must be different.");
    const { error } = await k.supabase.rpc("platform_admin_set_password", {
      p_user: k.userId, p_password: next, p_must_change: false, p_actor: k.userId, p_reset_totp: false,
    });
    if (error) throw error;
    return json({ ok: true });
  });

  app.post("/admin/totp/setup", async (c) => {
    const k = await checkCredentials(c, await readBody(c));
    if (k.creds.must_change) return json({ message: "Password change required.", code: "must_change" }, 403);
    if (k.creds.totp_enabled) throw new HttpError(409, "Already enabled. Ask a super admin to reset it.");
    const secret = b32encode(crypto.getRandomValues(new Uint8Array(20)));
    const { error } = await k.supabase.from("platform_admin_credentials")
      .update({ totp_secret: await seal(secret), totp_enabled: false, totp_last_step: 0 }).eq("user_id", k.userId);
    if (error) throw error;
    const label = encodeURIComponent(`Anaija Admin:${String((await readBody(c)).username ?? "")}`);
    return json({ secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Anaija%20Admin&digits=6&period=30` });
  });

  app.post("/admin/totp/enable", async (c) => {
    const b = await readBody(c);
    const k = await checkCredentials(c, b);
    if (k.creds.totp_enabled || !k.creds.totp_secret) throw new HttpError(409, "Start setup first.");
    const step = await verifyTotp(b32decode(await unseal(k.creds.totp_secret)), String(b.code ?? "").replace(/\s/g, ""), 0);
    if (step === null) await fail(k.supabase, k.userId, "bad_totp_enable");
    const { error } = await k.supabase.from("platform_admin_credentials")
      .update({ totp_enabled: true, totp_last_step: step }).eq("user_id", k.userId);
    if (error) throw error;
    await audit(k.supabase, k.userId, "admin.totp_enabled", { kind: "user", id: k.userId });
    return json({ ok: true });
  });

  app.post("/admin/logout", async (c) => {
    const supabase = serviceClient();
    await requireAdminAuth(c.req.raw, supabase);
    const id = (c.req.header("Authorization") ?? "").slice(7).split("|")[0];
    await supabase.from("personal_access_tokens").delete().eq("id", id).eq("name", ADMIN_TOKEN_NAME);
    return json({ ok: true });
  });

  // Super admin: set a temporary password (forces change at next login) and reset the authenticator.
  app.post("/staff/:id/credentials", async (c) => {
    const { supabase, userId } = await staffCtx(c, "staff.manage");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    if (!(await loadStaffRole(supabase, id))) throw new HttpError(404, "Not found.");
    const pw = String((await readBody(c)).password ?? "");
    if (pw.length < 12 || pw.length > 128) throw new HttpError(422, "Temporary password must be 12-128 characters.");
    const { error } = await supabase.rpc("platform_admin_set_password", {
      p_user: id, p_password: pw, p_must_change: true, p_actor: userId, p_reset_totp: true,
    });
    if (error) throw error;
    return json({ ok: true });
  });
}
