/// <reference path="../_shared/deno-shim.d.ts" />
import type { Context, Hono } from "hono";
import { serviceClient, requireAuth, verifyTokenOptional } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { resolveAvatarUrl, r2ObjectExists } from "../_shared/avatar.ts";
import { isReservedUsername } from "../_shared/services/accountGuard.ts";

const USERNAME_REGEX = /^[a-zA-Z0-9_]+$/;
// "tagline" is the short quote under the cover photo. Plain text, same shape as bio.
const ALLOWED_FIELDS = ["name", "username", "bio", "tagline", "location", "links", "institution_id", "faculty", "department", "level", "campus_role"] as const;
const TAGLINE_MAX_LEN = 80;

// "300", "Level 300" and "300L" are all stored as "300L"; postgraduate as "Postgraduate". Anything else is kept as typed.
function canonLevel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  if (/^(pg|post|msc|m\.sc|phd|ph\.d)/.test(s)) return "Postgraduate";
  const m = s.match(/\d{3}/);
  return m ? `${m[0]}L` : v.trim().slice(0, 20);
}
const short = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, max) : null;
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

type Academic = { ok: true; fields: Record<string, unknown> } | { ok: false; message: string };

// The academic selection comes from the reference tables (academic_units / academic_programmes), never typed text.
// Validated against the institution it will be saved under. The database trigger then writes the legacy faculty and
// department text from the unit, so older clients keep reading consistent values.
async function academicFields(supabase: any, userId: number, body: any, institutionId: number | undefined): Promise<Academic> {
  const has = (k: string) => body[k] !== undefined && body[k] !== null;
  if (!has("academic_unit_id") && !has("academic_programme_id")) return { ok: true, fields: {} };

  let inst = institutionId;
  let currentUnit: number | null = null;
  if (inst === undefined || !has("academic_unit_id")) {
    const { data: me } = await supabase.from("users").select("institution_id, academic_unit_id").eq("id", userId).maybeSingle();
    if (inst === undefined) inst = me?.institution_id ?? undefined;
    currentUnit = me?.academic_unit_id ?? null;
  }
  if (!inst) return { ok: false, message: "Choose your institution first." };

  const fields: Record<string, unknown> = {};
  let unitId: number | null = null;
  if (has("academic_unit_id")) {
    unitId = posInt(body.academic_unit_id);
    if (!unitId) return { ok: false, message: "Invalid faculty or department." };
    const { data: u, error } = await supabase.from("academic_units").select("id, institution_id, kind, is_active").eq("id", unitId).maybeSingle();
    if (error) throw error;
    if (!u || u.institution_id !== inst || u.is_active !== true || u.kind === "unit") {
      return { ok: false, message: "That faculty or department isn't available for this institution." };
    }
    fields.academic_unit_id = unitId;
    fields.academic_programme_id = null; // replaced below when a programme is sent; never left pointing at another department
  }

  if (has("academic_programme_id")) {
    const pid = posInt(body.academic_programme_id);
    if (!pid) return { ok: false, message: "Invalid programme." };
    const { data: p, error } = await supabase.from("academic_programmes").select("id, institution_id, unit_id, is_active").eq("id", pid).maybeSingle();
    if (error) throw error;
    const effUnit = unitId ?? currentUnit;
    if (!p || p.institution_id !== inst || p.is_active !== true || (p.unit_id !== null && p.unit_id !== effUnit)) {
      return { ok: false, message: "That programme isn't available for your department." };
    }
    fields.academic_programme_id = pid;
  }
  return { ok: true, fields };
}

function shapeProfile(user: any, institution: any, unread: number) {
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    email: user.email,
    phone: user.phone,
    bio: user.bio,
    tagline: user.tagline ?? null,
    avatar: resolveAvatarUrl(user.avatar_key ?? user.avatar),
    cover: resolveAvatarUrl(user.cover_key ?? user.cover_url),
    location: user.location,
    links: user.links ?? [],
    is_verified: user.is_verified,
    campus_verified: user.campus_verified,
    account_type: user.account_type ?? "person",
    profile_completed: user.profile_completed,
    provider: user.provider,
    institution: institution
      ? { id: institution.id, name: institution.name, short_name: institution.short_name }
      : null,
    institution_id: user.institution_id ?? null,
    faculty: user.faculty,
    department: user.department ?? null,
    academic_unit_id: user.academic_unit_id ?? null,
    academic_programme_id: user.academic_programme_id ?? null,
    level: user.level,
    campus_role: user.campus_role,
    unread_notifications: unread,
  };
}

function unreadQuery(supabase: any, userId: number) {
  return supabase
    .from("notifications")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("read_at", null);
}

// Reserved handles are blocked for new claims only: someone who already holds a name may keep re-saving it.
async function usernameBlocked(supabase: any, userId: number | null, username: string): Promise<boolean> {
  if (userId) {
    const { data } = await supabase.from("users").select("username").eq("id", userId).maybeSingle();
    if (data?.username === username) return false;
  }
  return isReservedUsername(supabase, username);
}

// Presigned-upload-then-confirm flow: the client gets a key from storage-sign-upload,
// PUTs the file to R2 directly, then calls this to attach the key to the user row.
function imageRoute(column: "avatar_key" | "cover_key", resultKey: "avatar_url" | "cover_url") {
  return async (c: Context) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const body = await c.req.json();

    if (column === "cover_key" && body?.remove === true) {
      const { data: row, error: re } = await supabase.from("users").select("*").eq("id", userId).single();
      if (re) throw re;
      const patch: Record<string, unknown> = { cover_key: null };
      if (row && "cover_url" in row) patch.cover_url = null;
      const { error: ue } = await supabase.from("users").update(patch).eq("id", userId);
      if (ue) throw ue;
      return json({ cover_url: null });
    }
    if (!body.storage_key || typeof body.storage_key !== "string") {
      return json({ message: "storage_key is required." }, 422);
    }
    // Ownership check, same pattern as post media verification.
    if (!body.storage_key.startsWith(`${userId}/`)) {
      return json({ message: "File does not belong to this user." }, 422);
    }
    // R2 is the upload backend (not Supabase Storage), so HEAD-check R2 directly.
    if (!(await r2ObjectExists(body.storage_key))) {
      return json({ message: "File not found in storage." }, 422);
    }

    const { error } = await supabase.from("users").update({ [column]: body.storage_key }).eq("id", userId);
    if (error) throw error;

    return json({ [resultKey]: resolveAvatarUrl(body.storage_key) });
  };
}

export function registerProfile(app: Hono<any, any, any>) {
  app.all("/me", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);

    const { data: user, error } = await supabase
      .from("users")
      .select("*, institution:institutions(id, name, short_name, slug)")
      .eq("id", userId)
      .single();
    if (error) throw error;

    const { count, error: countError } = await unreadQuery(supabase, userId);
    if (countError) throw countError;

    return json(shapeProfile(user, user.institution, count ?? 0));
  });

  app.all("/me/update", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const body = await c.req.json();

    if (body.username !== undefined && body.username !== null) {
      const u = body.username;
      if (typeof u !== "string" || u.length < 3 || u.length > 30 || !USERNAME_REGEX.test(u)) {
        return json({ message: "Invalid username." }, 422);
      }
      if (await usernameBlocked(supabase, userId, u)) return json({ message: "Username is taken." }, 409);
      const { data: taken, error: takenErr } = await supabase
        .from("users").select("id").eq("username", u).neq("id", userId).maybeSingle();
      if (takenErr) throw takenErr;
      if (taken) return json({ message: "Username is taken." }, 409);
    }

    if (body.links !== undefined && body.links !== null) {
      if (!Array.isArray(body.links) || body.links.length > 5) {
        return json({ message: "Links must be an array of up to 5 URLs." }, 422);
      }
    }

    if (body.tagline !== undefined && body.tagline !== null) {
      if (typeof body.tagline !== "string" || body.tagline.length > TAGLINE_MAX_LEN) {
        return json({ message: `Tagline must be ${TAGLINE_MAX_LEN} characters or fewer.` }, 422);
      }
    }

    // Allowed fields only, nulls dropped (matches array_filter in the old PHP).
    const updates: Record<string, unknown> = {};
    for (const field of ALLOWED_FIELDS) {
      if (body[field] !== undefined && body[field] !== null) updates[field] = body[field];
    }
    if ("level" in updates) updates.level = canonLevel(updates.level);
    if ("faculty" in updates) updates.faculty = short(updates.faculty, 60);
    if ("department" in updates) updates.department = short(updates.department, 60);

    const academic = await academicFields(supabase, userId, body, updates.institution_id !== undefined ? Number(updates.institution_id) : undefined);
    if (!academic.ok) return json({ message: academic.message }, 422);
    Object.assign(updates, academic.fields);
    // A reference unit is the authority: the database writes the legacy text from it.
    if (academic.fields.academic_unit_id) {
      delete updates.faculty;
      delete updates.department;
    }

    if (Object.keys(updates).length === 0) return json({ message: "Nothing to update." }, 422);

    const { data: updated, error: updateError } = await supabase
      .from("users").update(updates).eq("id", userId).select().single();
    if (updateError) throw updateError;

    let finalUser = updated;
    if (!updated.profile_completed && updated.name && updated.username) {
      const { data: completed, error: completeErr } = await supabase
        .from("users").update({ profile_completed: true }).eq("id", userId).select().single();
      if (completeErr) throw completeErr;
      finalUser = completed;
    }

    const { data: institution } = finalUser.institution_id
      ? await supabase.from("institutions").select("id, name, short_name").eq("id", finalUser.institution_id).single()
      : { data: null };
    const { count } = await unreadQuery(supabase, finalUser.id);

    return json(shapeProfile(finalUser, institution, count ?? 0));
  });

  app.all("/me/complete", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const body = await c.req.json();

    if (!body.name || typeof body.name !== "string") return json({ message: "name is required." }, 422);
    if (!body.username || typeof body.username !== "string" || body.username.length < 3 || body.username.length > 30 || !USERNAME_REGEX.test(body.username)) {
      return json({ message: "Invalid username." }, 422);
    }

    if (await usernameBlocked(supabase, userId, body.username)) return json({ message: "Username is taken." }, 409);
    const { data: taken } = await supabase.from("users").select("id").eq("username", body.username).neq("id", userId).maybeSingle();
    if (taken) return json({ message: "Username is taken." }, 409);

    const patch: Record<string, unknown> = {
      name: body.name,
      username: body.username,
      bio: body.bio ?? null,
      profile_completed: true,
    };
    // Campus fields are written only when the client actually sends them, so completing the profile
    // can never wipe a campus that was saved earlier (or by the invite flow).
    if (body.institution_id !== undefined) patch.institution_id = body.institution_id;
    if (body.faculty !== undefined) patch.faculty = short(body.faculty, 60);
    if (body.department !== undefined) patch.department = short(body.department, 60);
    if (body.level !== undefined) patch.level = canonLevel(body.level);
    if (body.campus_role !== undefined) patch.campus_role = body.campus_role;

    const academic = await academicFields(supabase, userId, body, body.institution_id !== undefined && body.institution_id !== null ? Number(body.institution_id) : undefined);
    if (!academic.ok) return json({ message: academic.message }, 422);
    Object.assign(patch, academic.fields);
    if (academic.fields.academic_unit_id) {
      delete patch.faculty;
      delete patch.department;
    }

    const { data: updated, error } = await supabase
      .from("users")
      .update(patch)
      .eq("id", userId)
      .select("*, institution:institutions(id, name, short_name)")
      .single();
    if (error) throw error;

    return json({
      message: "Profile completed.",
      user: {
        id: updated.id, name: updated.name, username: updated.username, bio: updated.bio,
        profile_completed: updated.profile_completed,
        institution: updated.institution
          ? { id: updated.institution.id, name: updated.institution.name, short_name: updated.institution.short_name }
          : null,
        faculty: updated.faculty, department: updated.department ?? null, level: updated.level, campus_role: updated.campus_role,
        academic_unit_id: updated.academic_unit_id ?? null, academic_programme_id: updated.academic_programme_id ?? null,
      },
    });
  });

  app.all("/me/avatar", imageRoute("avatar_key", "avatar_url"));
  app.all("/me/cover", imageRoute("cover_key", "cover_url"));

  // Guests allowed: the token is optional here.
  app.all("/username-check", async (c) => {
    const username = c.req.query("username");
    if (!username || username.length < 3 || username.length > 30 || !USERNAME_REGEX.test(username)) {
      return json({ message: "Invalid username." }, 422);
    }

    const supabase = serviceClient();
    const userId = await verifyTokenOptional(c.req.raw, supabase); // null if no/invalid token

    if (await usernameBlocked(supabase, userId, username)) return json({ message: "Username is taken." }, 409);

    let query = supabase.from("users").select("id", { count: "exact", head: true }).eq("username", username);
    if (userId) query = query.neq("id", userId);

    const { count, error } = await query;
    if (error) throw error;

    if ((count ?? 0) > 0) return json({ message: "Username is taken." }, 409);
    return json({ available: true });
  });
}
