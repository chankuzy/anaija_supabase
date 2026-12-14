/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient, verifyTokenOptional, type SupabaseClient } from "../_shared/auth.ts";
import { resolveAvatarUrl } from "../_shared/avatar.ts";
import { json } from "../_shared/response.ts";
import { HttpError, canManage, canRead, isStaff, loadAccess, viewerCan, type Access } from "../_shared/services/communityAccess.ts";
import { formatCommunities, getCommunityDetail, updateCommunity } from "../_shared/services/communityService.ts";
import { academicUnit, linkUnit } from "../_shared/services/academicUnits.ts";

// Course Desks: a specialization of communities (communities.kind = 'course_desk' + a 1:1 course_desks row).
// Everything else (members, chat, invites, library, reports, bans) is the existing community machinery.
// Powers inside a desk are answered in one place: desk_user_can(community, user, perm) in SQL.

// Pilot lever: while true, only admin-verified desks are recommended next to communities.
const REQUIRE_VERIFIED_FOR_RECS = true;

const int = (v: unknown) => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};
// deno-lint-ignore no-control-regex
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
function text(v: unknown, max: number, multiline = false): string {
  if (typeof v !== "string") return "";
  const s = v.replace(/\r\n?/g, "\n").replace(CTRL, "").trim();
  return (multiline ? s.replace(/\n{3,}/g, "\n\n") : s.replace(/\s+/g, " ")).slice(0, max);
}
const SEMESTERS = ["first", "second", "summer"];
const MODES = ["open", "restricted", "institutional"];
const CODE_RE = /^[A-Z]{2,6}[ -]?\d{2,4}[A-Z]?$/;
const PERMS = ["announce", "schedule", "materials", "coordinate"];
const EVENT_KINDS = ["lecture", "extra_class", "test", "revision", "deadline", "other"];
const REMINDERS = [60, 180, 1440, 4320]; // minutes before the event
const EVENT_PAGE = 30;
const normCode = (v: unknown) => text(v, 20).toUpperCase();
const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
const slugify = (name: string) => {
  const s = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "course-desk";
  return /^\d+$/.test(s) ? `c-${s}` : s;
};
const suffix = () => Math.random().toString(36).slice(2, 6);
const modeOf = (joinPolicy: string, institutionOnly: boolean) =>
  institutionOnly ? "institutional" : joinPolicy === "request" ? "restricted" : "open";

async function loadDesk(supabase: SupabaseClient, id: number) {
  const { data, error } = await supabase.from("course_desks").select("*").eq("community_id", id).maybeSingle();
  if (error) throw error;
  return data as any | null;
}
// The verification note is the admin's reason: only the owner sees it.
const shapeDesk = (d: any, c: any, owner: boolean) => ({
  course_title: d.course_title, semester: d.semester, lecturer_name: d.lecturer_name,
  institution_only: d.institution_only, access: modeOf(c.join_policy, d.institution_only),
  verification_status: d.verification_status, verified: d.verification_status === "verified", verified_at: d.verified_at,
  ...(owner ? { verification_note: d.verification_note } : {}),
});

async function deskAccess(c: any, userId: number | null) {
  const supabase = serviceClient();
  const a = await loadAccess(supabase, c.req.param("id") ?? c.req.param("ref"), userId);
  if (!a || a.community.kind !== "course_desk") throw new HttpError(404, "Not found.");
  if (a.banned) throw new HttpError(403, "You can't access this Course Desk.");
  return { supabase, a };
}

const log = (supabase: SupabaseClient, cid: number, actor: number, action: string, user: number | null, note?: string) =>
  supabase.from("community_mod_log").insert({
    community_id: cid, actor_id: actor, action, target_user_id: user, target_kind: "user", note: note?.slice(0, 200) ?? null,
  });

// ── permissions ──────────────────────────────────────────────────────────────
// Owner, admin and lecturer may hand out powers and see course insights. Moderators may not.
const isLecturer = (a: Access) => a.designations.some((d) => d.kind === "lecturer");
const canGrant = (a: Access) => !a.banned && (a.role === "owner" || a.role === "admin" || isLecturer(a));

async function rpcCan(supabase: SupabaseClient, communityId: number, userId: number, perm: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("desk_user_can", { p_community: communityId, p_user: userId, p_perm: perm });
  if (error) throw error;
  return data === true;
}

async function viewerPerms(supabase: SupabaseClient, a: Access, userId: number) {
  const [schedule, materials, coordinate] = await Promise.all(
    ["schedule", "materials", "coordinate"].map((p) => rpcCan(supabase, a.community.id, userId, p)),
  );
  return { schedule, materials, coordinate, announce: viewerCan(a).announce, insights: canGrant(a), grant: canGrant(a) };
}
const NO_PERMS = { schedule: false, materials: false, coordinate: false, announce: false, insights: false, grant: false };

function parsePerms(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out = [...new Set(v.map(String))];
  return out.every((p) => PERMS.includes(p)) ? out : null;
}

// ── schedule helpers ─────────────────────────────────────────────────────────────
function isoOf(v: unknown): string | null | undefined {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

/** Validates before the RPC so constraint failures come back as field errors, not 500s. */
function eventPayload(b: any, partial: boolean) {
  const p: Record<string, unknown> = {};
  const e: Record<string, string> = {};
  const has = (k: string) => b[k] !== undefined;

  if (!partial || has("kind")) {
    if (EVENT_KINDS.includes(b.kind)) p.kind = b.kind; else e.kind = "Choose what kind of event this is.";
  }
  if (!partial || has("title")) {
    const t = text(b.title, 140);
    if (t.length < 3) e.title = "Give the event a title (3 to 140 characters)."; else p.title = t;
  }
  if (has("description")) p.description = text(b.description, 1000, true) || null;

  let starts: string | null = null;
  if (!partial || has("starts_at")) {
    const s = isoOf(b.starts_at);
    if (!s) e.starts_at = "Choose a valid start time."; else { p.starts_at = s; starts = s; }
  }
  if (has("ends_at")) {
    const s = isoOf(b.ends_at);
    if (s === undefined) e.ends_at = "Choose a valid end time.";
    else {
      p.ends_at = s;
      if (s && starts && Date.parse(s) <= Date.parse(starts)) e.ends_at = "The end must be after the start.";
    }
  }
  if (has("venue")) p.venue = text(b.venue, 120) || null;
  if (has("meeting_url")) {
    const u = text(b.meeting_url, 300);
    if (!u) p.meeting_url = null;
    else {
      let good = false;
      try { const x = new URL(u); good = x.protocol === "https:" || x.protocol === "http:"; } catch { /* invalid */ }
      if (good) p.meeting_url = u; else e.meeting_url = "Use a link that starts with https://";
    }
  }
  if (has("remind_minutes")) {
    const raw = Array.isArray(b.remind_minutes) ? b.remind_minutes.map(Number) : null;
    if (!raw || raw.some((n: number) => !REMINDERS.includes(n))) {
      e.remind_minutes = "Choose from 1 hour, 3 hours, 1 day or 3 days before.";
    } else {
      const u = [...new Set<number>(raw)];
      if (u.length > 3) e.remind_minutes = "Choose up to 3 reminders."; else p.remind_minutes = u;
    }
  }
  return { p, e };
}

function shapeEvent(r: any, canEdit: boolean) {
  return {
    id: r.id, kind: r.kind, title: r.title, description: r.description,
    starts_at: r.starts_at, ends_at: r.ends_at, venue: r.venue, meeting_url: r.meeting_url,
    status: r.status, cancel_reason: r.cancel_reason, cancelled_at: r.cancelled_at,
    change_kind: r.change_kind, previous_starts_at: r.previous_starts_at, changed_at: r.changed_at,
    remind_minutes: r.remind_minutes ?? [], version: r.version, can_edit: canEdit,
  };
}

async function loadEvent(supabase: SupabaseClient, communityId: number, eventId: number) {
  const { data, error } = await supabase.from("desk_events").select("*").eq("id", eventId).eq("community_id", communityId).maybeSingle();
  if (error) throw error;
  return data as any | null;
}

function failEvent(error: { message?: string }): never {
  const m = String(error.message ?? "");
  if (m.includes("desk_events_end_chk")) throw new HttpError(422, "Validation failed.", { ends_at: "The end must be after the start." });
  throw error;
}

/** null = carry on (ok / no_change / already_cancelled); a Response = return it; anything else throws. */
function eventOutcome(r: any): Response | null {
  switch (r?.result) {
    case "ok": case "no_change": case "already_cancelled": return null;
    case "not_found": case "not_a_desk": throw new HttpError(404, "Not found.");
    case "forbidden": throw new HttpError(403, "You can't manage this schedule.");
    case "cancelled": throw new HttpError(409, "This event was cancelled. Create a new one instead.");
    case "limit": throw new HttpError(422, "This Course Desk already has the maximum number of upcoming events.");
    case "in_the_past": throw new HttpError(422, "Validation failed.", { starts_at: "Choose a time in the future." });
    case "bad_reminder": throw new HttpError(422, "Validation failed.", { remind_minutes: "Choose from 1 hour, 3 hours, 1 day or 3 days before." });
    case "conflict":
      return json({ message: "Someone else changed this event. Reload and try again.", version: r.version }, 409);
    default: throw new HttpError(500, "Something went wrong.");
  }
}

/** Records a member's first meaningful action in a desk (once). Never throws; call from post/comment paths. */
export async function trackFirstAction(supabase: SupabaseClient, communityId: number, userId: number) {
  try {
    await supabase.rpc("community_track", { p_community: communityId, p_user: userId, p_kind: "first_action" });
  } catch { /* analytics must never break the action */ }
}

// Course team: owner/admin/moderators plus anyone designated lecturer or assistant, even with the plain member role.
async function leaders(supabase: SupabaseClient, cid: number) {
  const { data: ds, error: dErr } = await supabase.from("community_designations").select("user_id, kind")
    .eq("community_id", cid).is("revoked_at", null).in("kind", ["lecturer", "course_assistant"]).limit(60);
  if (dErr) throw dErr;
  const kinds = new Map<number, string[]>();
  for (const d of ds ?? []) kinds.set(d.user_id, [...(kinds.get(d.user_id) ?? []), d.kind]);
  const ids = [...kinds.keys()];

  let q = supabase.from("community_members")
    .select("role, user:users!community_members_user_id_fkey(id, name, username, avatar_key, avatar)")
    .eq("community_id", cid);
  q = ids.length ? q.or(`role.neq.member,user_id.in.(${ids.join(",")})`) : q.neq("role", "member");
  const { data, error } = await q.limit(40);
  if (error) throw error;

  const rank = (x: any) => (x.lecturer ? 0 : x.role === "owner" ? 1 : x.role === "admin" ? 2 : x.assistant ? 3 : 4);
  return (data ?? []).filter((r: any) => r.user).map((r: any) => ({
    id: r.user.id, name: r.user.name, username: r.user.username,
    avatar: resolveAvatarUrl(r.user.avatar_key ?? r.user.avatar), role: r.role,
    lecturer: (kinds.get(r.user.id) ?? []).includes("lecturer"),
    assistant: (kinds.get(r.user.id) ?? []).includes("course_assistant"),
  })).sort((x: any, y: any) => rank(x) - rank(y));
}

export function registerDesks(app: Hono<any, any, any>) {
  // ── create ───────────────────────────────────────────────────────────────
  app.post("/desk-create", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const b: any = await c.req.json().catch(() => ({}));

    const { data: user } = await supabase.from("users")
      .select("id, institution_id, profile_completed, username").eq("id", userId).maybeSingle();
    if (!user || !(user.profile_completed || user.username)) throw new HttpError(403, "Finish setting up your profile first.");

    const since = new Date(Date.now() - 86_400_000).toISOString();
    const { count: recent } = await supabase.from("communities").select("id", { count: "exact", head: true })
      .eq("creator_id", userId).eq("kind", "course_desk").gte("created_at", since);
    if ((recent ?? 0) >= 5) throw new HttpError(429, "You can create up to 5 Course Desks a day.");

    const inst = user.institution_id ? Number(user.institution_id) : null;
    const e: Record<string, string> = {};
    const code = normCode(b.course_code);
    if (!CODE_RE.test(code)) e.course_code = "Use a course code like MTH 201.";
    const title = text(b.course_title, 120);
    if (title.length < 3) e.course_title = "Add the course title (3 to 120 characters).";
    const mode = b.access === undefined ? "open" : String(b.access);
    if (!MODES.includes(mode)) e.access = "Choose open, restricted or institutional access.";
    else if (mode === "institutional" && !inst) e.access = "Add your campus to your profile to use institutional access.";
    const semester = b.semester ? String(b.semester) : null;
    if (semester && !SEMESTERS.includes(semester)) e.semester = "Invalid semester.";
    if (b.institution_id != null && inst !== Number(b.institution_id)) e.institution_id = "You can only link your own campus.";
    const unit = await academicUnit(supabase, inst, b.academic_unit_id);
    if (unit.error) e.academic_unit_id = unit.error;
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);

    const session = text(b.academic_session, 20) || null;
    let dupQ = supabase.from("communities").select("id", { count: "exact", head: true }).eq("kind", "course_desk").eq("course_code", code);
    dupQ = inst ? dupQ.eq("institution_id", inst) : dupQ.is("institution_id", null);
    if (session) dupQ = dupQ.eq("academic_session", session);
    const { count: similar } = await dupQ;

    const p = {
      name: `${code} · ${title}`.slice(0, 60),
      description: text(b.description, 500, true) || null,
      category: "class", kind: "course_desk", institution_id: inst,
      faculty: unit.id ? null : text(b.faculty, 60) || null, department: unit.id ? null : text(b.department, 60) || null,
      level: text(b.level, 20) || null, course_code: code, academic_session: session,
      join_policy: mode === "restricted" ? "request" : "open",
      desk: { course_title: title, semester, institution_only: mode === "institutional", lecturer_name: text(b.lecturer_name, 80) || null },
    };

    const base = slugify(`${code} ${title}`);
    let id: number | null = null;
    for (let i = 0; i < 6 && !id; i++) {
      const slug = i === 0 ? base : `${base}-${suffix()}`;
      const { data, error } = await supabase.rpc("community_create", { p_creator: userId, p: { ...p, slug } });
      if (!error) { id = data as number; break; }
      if (String(error.message).includes("desk_limit")) throw new HttpError(429, "You've reached the Course Desk limit.");
      if ((error as { code?: string }).code !== "23505") throw error;
    }
    if (!id) throw new HttpError(409, "Couldn't find a free link for that course. Try again.");
    await linkUnit(supabase, id, unit.id);

    const desk = await loadDesk(supabase, id);
    const detail = await getCommunityDetail(supabase, id, userId);
    return json({ community: detail, desk: desk ? shapeDesk(desk, { join_policy: p.join_policy }, true) : null, similar: similar ?? 0 }, 201);
  });

  // ── update (owner / admins) ────────────────────────────────────────────────
  app.post("/desk-update/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!canManage(a)) throw new HttpError(403, "Only the Community Leader can change this Course Desk.");
    const b: any = await c.req.json().catch(() => ({}));
    const desk = await loadDesk(supabase, a.community.id);
    if (!desk) throw new HttpError(404, "Not found.");

    const e: Record<string, string> = {};
    const patch: Record<string, unknown> = {};
    const shared: Record<string, unknown> = {};
    if (b.course_title !== undefined) {
      const t = text(b.course_title, 120);
      if (t.length < 3) e.course_title = "Add the course title (3 to 120 characters)."; else patch.course_title = t;
    }
    if (b.semester !== undefined) {
      if (!b.semester) patch.semester = null;
      else if (SEMESTERS.includes(String(b.semester))) patch.semester = String(b.semester);
      else e.semester = "Invalid semester.";
    }
    if (b.lecturer_name !== undefined) patch.lecturer_name = text(b.lecturer_name, 80) || null;
    if (b.access !== undefined) {
      const mode = String(b.access);
      if (!MODES.includes(mode)) e.access = "Choose open, restricted or institutional access.";
      else if (mode === "institutional" && !a.community.institution_id) e.access = "This desk isn't linked to a campus.";
      else {
        patch.institution_only = mode === "institutional";
        shared.join_policy = mode === "restricted" ? "request" : "open";
      }
    }
    if (b.course_code !== undefined) {
      const code = normCode(b.course_code);
      if (!CODE_RE.test(code)) e.course_code = "Use a course code like MTH 201.";
      else if (code !== a.community.course_code) {
        if (desk.verification_status === "verified") e.course_code = "A verified Course Desk's code can only be changed by an Anaija admin.";
        else shared.course_code = code;
      }
    }
    for (const k of ["description", "faculty", "department", "academic_unit_id", "level", "academic_session", "rules", "links", "permissions", "discoverability", "read_policy", "cover_key", "avatar_key"]) {
      if (b[k] !== undefined) shared[k] = b[k];
    }
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);
    if (!Object.keys(patch).length && !Object.keys(shared).length) throw new HttpError(422, "Nothing to update.");

    if (Object.keys(shared).length) await updateCommunity(supabase, a, userId, shared);
    if (Object.keys(patch).length) {
      const { error } = await supabase.from("course_desks").update(patch).eq("community_id", a.community.id);
      if (error) throw error;
    }
    const fresh = await loadDesk(supabase, a.community.id);
    const detail = await getCommunityDetail(supabase, a.community.id, userId);
    return json({ community: detail, desk: shapeDesk(fresh, { join_policy: (detail as any)?.join_policy ?? a.community.join_policy }, a.role === "owner") });
  });

  // ── lecturer verification request (owner) ────────────────────────────────────
  app.post("/desk-verify/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    const b: any = await c.req.json().catch(() => ({}));
    const name = text(b.lecturer_name, 80);
    const note = text(b.note, 500, true);
    const e: Record<string, string> = {};
    if (name.length < 3) e.lecturer_name = "Enter the lecturer's full name.";
    if (note.length < 10) e.note = "Tell us how we can confirm you teach this course.";
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);
    const { data, error } = await supabase.rpc("desk_request_verification", {
      p_community: a.community.id, p_actor: userId, p_lecturer_name: name, p_note: note,
    });
    if (error) throw error;
    const r = String(data);
    if (r === "forbidden") throw new HttpError(403, "Only the Community Leader can request verification.");
    if (r === "not_a_desk") throw new HttpError(404, "Not found.");
    if (r.startsWith("already_")) throw new HttpError(409, r === "already_verified" ? "This Course Desk is already verified." : "A verification request is already pending.");
    return json({ verification_status: r });
  });

  // ── assistants: a designation with scoped powers. It never changes the member's role. ─────────────
  app.post("/desk-assistant/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!canGrant(a)) throw new HttpError(403, "Only the Community Leader, an admin or the lecturer can manage assistants.");
    const b: any = await c.req.json().catch(() => ({}));
    const uid = int(b.user_id);
    if (!uid || typeof b.assistant !== "boolean") return json({ message: "user_id and assistant are required." }, 422);
    const { data: m } = await supabase.from("community_members").select("role")
      .eq("community_id", a.community.id).eq("user_id", uid).maybeSingle();
    if (!m) throw new HttpError(404, "Not a member.");
    if (m.role === "owner" || m.role === "admin") throw new HttpError(422, "They already lead this Course Desk.");

    if (b.assistant) {
      const given = b.permissions === undefined ? (b.can_announce === true ? ["announce"] : []) : parsePerms(b.permissions);
      if (!given) throw new HttpError(422, "Validation failed.", { permissions: "Unknown permission." });
      const { data: cur, error: cErr } = await supabase.from("community_designations").select("id")
        .eq("community_id", a.community.id).eq("user_id", uid).eq("kind", "course_assistant").is("revoked_at", null).maybeSingle();
      if (cErr) throw cErr;
      if (cur) {
        const { error } = await supabase.from("community_designations").update({ permissions: given }).eq("id", cur.id);
        if (error) throw error;
      } else {
        const { error } = await supabase.from("community_designations")
          .insert({ community_id: a.community.id, user_id: uid, kind: "course_assistant", permissions: given, granted_by: userId });
        if (error) throw error;
      }
      await log(supabase, a.community.id, userId, "desk_assistant_add", uid, given.join(","));
      return json({ ok: true, assistant: true, permissions: given });
    }

    await supabase.from("community_designations").update({ revoked_at: new Date().toISOString(), revoked_by: userId })
      .eq("community_id", a.community.id).eq("user_id", uid).eq("kind", "course_assistant").is("revoked_at", null);
    await log(supabase, a.community.id, userId, "desk_assistant_remove", uid);
    return json({ ok: true, assistant: false });
  });

  // ── representative permissions (any designation except lecturer) ───────────────────────────────────
  app.post("/desk-permissions/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!canGrant(a)) throw new HttpError(403, "Only the Community Leader, an admin or the lecturer can change permissions.");
    const b: any = await c.req.json().catch(() => ({}));
    const did = int(b.designation_id);
    const perms = parsePerms(b.permissions);
    if (!did) return json({ message: "designation_id is required." }, 422);
    if (!perms) throw new HttpError(422, "Validation failed.", { permissions: "Unknown permission." });

    const { data: d, error } = await supabase.from("community_designations").select("id, user_id, kind")
      .eq("id", did).eq("community_id", a.community.id).is("revoked_at", null).maybeSingle();
    if (error) throw error;
    if (!d) throw new HttpError(404, "Designation not found.");
    if (d.kind === "lecturer") throw new HttpError(422, "Lecturers already have every permission.");

    const { error: uErr } = await supabase.from("community_designations").update({ permissions: perms }).eq("id", did);
    if (uErr) throw uErr;
    await log(supabase, a.community.id, userId, "set_permissions", d.user_id, perms.join(",") || "none");
    return json({ ok: true, permissions: perms });
  });

  app.get("/desk-team/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!canGrant(a)) throw new HttpError(403, "Only the Community Leader, an admin or the lecturer can see this.");
    const { data, error } = await supabase.from("community_designations")
      .select("id, user_id, kind, scope_label, permissions")
      .eq("community_id", a.community.id).is("revoked_at", null).order("id").limit(100);
    if (error) throw error;
    const rows = data ?? [];
    const ids = [...new Set(rows.map((r: any) => r.user_id as number))];
    const { data: us } = ids.length
      ? await supabase.from("users").select("id, name, username, avatar_key, avatar").in("id", ids)
      : { data: [] as any[] };
    const by = new Map((us ?? []).map((u: any) => [u.id, u]));
    return json({
      data: rows.filter((r: any) => by.has(r.user_id)).map((r: any) => {
        const u: any = by.get(r.user_id);
        return {
          id: r.id, kind: r.kind, scope_label: r.scope_label, permissions: r.permissions ?? [],
          user: { id: u.id, name: u.name, username: u.username, avatar: resolveAvatarUrl(u.avatar_key ?? u.avatar) },
        };
      }),
    });
  });

  // ── overview: one payload for the landing tab ────────────────────────────────────
  app.get("/desk/:ref", async (c) => {
    const supabase = serviceClient();
    const viewer = await verifyTokenOptional(c.req.raw, supabase);
    const { a } = await deskAccess(c, viewer);
    const cm = a.community;
    const desk = await loadDesk(supabase, cm.id);
    if (!desk) throw new HttpError(404, "Not found.");

    const readable = canRead(a);
    const [inst, req, perms] = await Promise.all([
      cm.institution_id
        ? supabase.from("institutions").select("name, short_name").eq("id", cm.institution_id).maybeSingle()
        : Promise.resolve({ data: null as any }),
      viewer && !a.role
        ? supabase.from("community_join_requests").select("id").eq("community_id", cm.id).eq("user_id", viewer).eq("status", "pending").maybeSingle()
        : Promise.resolve({ data: null as any }),
      viewer && a.role ? viewerPerms(supabase, a, viewer) : Promise.resolve(NO_PERMS),
    ]);
    const identity = {
      id: cm.id, name: cm.name, slug: cm.slug, description: readable ? cm.description : null,
      avatar: resolveAvatarUrl(cm.avatar_key), cover: resolveAvatarUrl(cm.cover_key),
      course_code: cm.course_code, academic_session: cm.academic_session, faculty: cm.faculty, department: cm.department, level: cm.level,
      institution: inst.data ? { name: inst.data.name, short_name: inst.data.short_name } : null,
      members_count: cm.members_count ?? 0,
    };
    const base = {
      identity, desk: shapeDesk(desk, cm, a.role === "owner"), can: viewerCan(a), perms,
      is_member: !!a.role, my_role: a.role, request_status: req.data ? "pending" : null,
    };
    if (!readable) return json({ ...base, leaders: [], announcements: [], upcoming: [], materials: [] });

    const nowIso = new Date().toISOString();
    const [lead, ann, mats, evs] = await Promise.all([
      leaders(supabase, cm.id),
      supabase.from("posts").select("id, caption, content, created_at, community_pinned_at")
        .eq("community_id", cm.id).eq("subtype", "announcement").eq("community_feed", true)
        .eq("is_active", true).is("deleted_at", null).eq("processing_status", "ready")
        .order("created_at", { ascending: false }).limit(20),
      a.role
        ? supabase.from("library_resources").select("id, post_id, title, doc_type, course_code, uploader_id, created_at")
          .eq("community_id", cm.id).eq("is_active", true).order("id", { ascending: false }).limit(5)
        : Promise.resolve({ data: [] as any[], error: null }),
      // Real schedule, members only (it carries venues and meeting links).
      a.role
        ? supabase.from("desk_events").select("*").eq("community_id", cm.id).eq("status", "scheduled")
          .or(`starts_at.gte.${nowIso},ends_at.gte.${nowIso}`).order("starts_at", { ascending: true }).limit(5)
        : Promise.resolve({ data: [] as any[], error: null }),
    ]);
    if (ann.error) throw ann.error;
    if (mats.error) throw mats.error;
    if (evs.error) throw evs.error;

    const shaped = (ann.data ?? []).map((p: any) => ({
      id: p.id, title: String(p.content?.title ?? p.caption ?? "Announcement"), priority: p.content?.priority === "important" ? "important" : "normal",
      pinned: !!p.community_pinned_at, created_at: p.created_at, event_at: p.content?.event_at ?? null, deadline_at: p.content?.deadline_at ?? null,
    }));
    const latest = [...shaped].sort((x, y) => Number(y.pinned) - Number(x.pinned) || Date.parse(y.created_at) - Date.parse(x.created_at)).slice(0, 3);
    // `title` and `event_at` keep the shape the web already reads; the rest is the full event.
    const upcoming = (evs.data ?? []).map((e: any) => ({ ...shapeEvent(e, perms.schedule), event_at: e.starts_at }));

    const uploaderIds = [...new Set((mats.data ?? []).map((m: any) => m.uploader_id as number))];
    const { data: ups } = uploaderIds.length
      ? await supabase.from("users").select("id, name, username").in("id", uploaderIds)
      : { data: [] as any[] };
    const by = new Map((ups ?? []).map((u: any) => [u.id, u]));
    const materials = (mats.data ?? []).map((m: any) => ({
      id: m.id, post_id: m.post_id, title: m.title, doc_type: m.doc_type, course_code: m.course_code, created_at: m.created_at,
      uploader: by.get(m.uploader_id) ? { name: (by.get(m.uploader_id) as any).name, username: (by.get(m.uploader_id) as any).username } : null,
    }));
    return json({ ...base, leaders: lead, announcements: latest, upcoming, materials });
  });

  // ── schedule ──────────────────────────────────────────────────────────────────────
  app.get("/desk-events/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!a.role) throw new HttpError(403, "Join this Course Desk to see its schedule.");
    const canEdit = await rpcCan(supabase, a.community.id, userId, "schedule");
    const nowIso = new Date().toISOString();

    if (c.req.query("range") === "past") {
      let q = supabase.from("desk_events").select("*").eq("community_id", a.community.id).lt("starts_at", nowIso);
      const before = isoOf(c.req.query("before"));
      if (before) q = q.lt("starts_at", before);
      const { data, error } = await q.order("starts_at", { ascending: false }).limit(EVENT_PAGE + 1);
      if (error) throw error;
      const rows = data ?? [];
      return json({ data: rows.slice(0, EVENT_PAGE).map((e: any) => shapeEvent(e, canEdit)), has_more: rows.length > EVENT_PAGE, can_edit: canEdit });
    }

    // Upcoming includes cancelled events so students see the cancellation, and events that are under way.
    const { data, error } = await supabase.from("desk_events").select("*").eq("community_id", a.community.id)
      .or(`starts_at.gte.${nowIso},ends_at.gte.${nowIso}`).order("starts_at", { ascending: true }).limit(100);
    if (error) throw error;
    return json({ data: (data ?? []).map((e: any) => shapeEvent(e, canEdit)), has_more: false, can_edit: canEdit });
  });

  app.get("/desk-event/:id/:eid", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!a.role) throw new HttpError(403, "Join this Course Desk to see its schedule.");
    const ev = await loadEvent(supabase, a.community.id, int(c.req.param("eid")) ?? 0);
    if (!ev) throw new HttpError(404, "Event not found.");
    return json({ event: shapeEvent(ev, await rpcCan(supabase, a.community.id, userId, "schedule")) });
  });

  app.post("/desk-event-create/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!a.role) throw new HttpError(403, "Join this Course Desk first.");
    const b: any = await c.req.json().catch(() => ({}));
    const { p, e } = eventPayload(b, false);
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);

    const { data, error } = await supabase.rpc("desk_event_create", { p_community: a.community.id, p_actor: userId, p });
    if (error) failEvent(error);
    const out = eventOutcome(data);
    if (out) return out;
    const ev = await loadEvent(supabase, a.community.id, Number((data as any).id));
    return json({ event: ev ? shapeEvent(ev, true) : null }, 201);
  });

  app.post("/desk-event-update/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!a.role) throw new HttpError(403, "Join this Course Desk first.");
    const b: any = await c.req.json().catch(() => ({}));
    const eid = int(b.event_id);
    if (!eid) return json({ message: "event_id is required." }, 422);
    if (!(await loadEvent(supabase, a.community.id, eid))) throw new HttpError(404, "Event not found.");

    const { p, e } = eventPayload(b, true);
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);
    if (!Object.keys(p).length) throw new HttpError(422, "Nothing to update.");
    const expected = b.expected_version === undefined || b.expected_version === null ? null : int(b.expected_version);

    const { data, error } = await supabase.rpc("desk_event_update", { p_event: eid, p_actor: userId, p, p_expected_version: expected });
    if (error) failEvent(error);
    const out = eventOutcome(data);
    if (out) return out;
    const ev = await loadEvent(supabase, a.community.id, eid);
    return json({ event: ev ? shapeEvent(ev, true) : null, changed: (data as any).result === "ok" });
  });

  app.post("/desk-event-cancel/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!a.role) throw new HttpError(403, "Join this Course Desk first.");
    const b: any = await c.req.json().catch(() => ({}));
    const eid = int(b.event_id);
    if (!eid) return json({ message: "event_id is required." }, 422);
    if (!(await loadEvent(supabase, a.community.id, eid))) throw new HttpError(404, "Event not found.");

    const { data, error } = await supabase.rpc("desk_event_cancel", { p_event: eid, p_actor: userId, p_reason: text(b.reason, 200) || null });
    if (error) throw error;
    const out = eventOutcome(data);
    if (out) return out;
    const ev = await loadEvent(supabase, a.community.id, eid);
    return json({ event: ev ? shapeEvent(ev, true) : null });
  });

  // ── contextual discovery: Institution -> Department/Faculty -> Level, never a blind top list ─────────
  app.get("/related/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const a = await loadAccess(supabase, c.req.param("id"), userId);
    if (!a || a.banned) throw new HttpError(404, "Not found.");
    if (!canRead(a)) throw new HttpError(403, "Join to see related spaces.");

    const { data: me } = await supabase.from("users").select("institution_id, faculty, level").eq("id", userId).maybeSingle();
    const src = a.community;
    const inst = src.institution_id ?? me?.institution_id ?? null;
    if (!inst) return json({ communities: [], desks: [] });
    const dept = norm(src.department), fac = norm(src.faculty ?? me?.faculty), lvl = norm(src.level ?? me?.level);

    const { data, error } = await supabase.from("communities").select("*")
      .eq("is_active", true).eq("status", "active").eq("discoverability", "listed")
      .eq("institution_id", inst).neq("id", src.id)
      .order("members_count", { ascending: false }).limit(80);
    if (error) throw error;
    const rows = data ?? [];
    const formatted = await formatCommunities(supabase, rows, userId);
    const raw = new Map(rows.map((r: any) => [r.id as number, r]));

    const deskIds = rows.filter((r: any) => r.kind === "course_desk").map((r: any) => r.id as number);
    const { data: dd } = deskIds.length
      ? await supabase.from("course_desks").select("community_id, course_title, verification_status").in("community_id", deskIds)
      : { data: [] as any[] };
    const deskBy = new Map((dd ?? []).map((d: any) => [d.community_id as number, d]));

    const scored: { f: any; score: number; reason: string; desk: boolean }[] = [];
    for (const f of formatted) {
      if (f.is_member || f.request_status === "pending" || f.join_policy === "invite") continue;
      const r: any = raw.get(f.id);
      const isDesk = r.kind === "course_desk";
      const d: any = deskBy.get(f.id);
      if (isDesk && REQUIRE_VERIFIED_FOR_RECS && d?.verification_status !== "verified") continue;
      const dm = !!dept && norm(r.department) === dept;
      const fm = !!fac && norm(r.faculty) === fac;
      const lm = !!lvl && norm(r.level) === lvl;
      if (dept || fac ? !(dm || fm) : !lm) continue; // a level match alone is only meaningful when the source has no department or faculty
      const score = (dm ? 40 : 0) + (fm ? 15 : 0) + (lm ? 30 : 0) + (isDesk && d?.verification_status === "verified" ? 10 : 0) + Math.log10((r.members_count ?? 0) + 1) * 3;
      const reason = dm && lm ? "Your department · your level" : dm ? "Your department" : lm ? "Your level" : "Your faculty";
      scored.push({ f: { ...f, kind: r.kind, ...(isDesk ? { course_title: d?.course_title ?? null, verified: d?.verification_status === "verified" } : {}), reason }, score, reason, desk: isDesk });
    }
    scored.sort((x, y) => y.score - x.score);
    return json({
      communities: scored.filter((s) => !s.desk).slice(0, 4).map((s) => s.f),
      desks: scored.filter((s) => s.desk).slice(0, 4).map((s) => s.f),
    });
  });

  // ── analytics: members only. The RPC keeps one row per user, target and day and counts repeat views in `hits`. ───────
  app.post("/desk-track/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!a.role) throw new HttpError(403, "Join this Course Desk first.");
    const b: any = await c.req.json().catch(() => ({}));

    if (b.kind === "desk_open") {
      await supabase.rpc("community_track", { p_community: a.community.id, p_user: userId, p_kind: "desk_open" });
      return json({ ok: true });
    }
    if (b.kind === "material_open") {
      const rid = int(b.resource_id);
      if (!rid) return json({ message: "resource_id is required." }, 422);
      const { data: r } = await supabase.from("library_resources").select("id")
        .eq("id", rid).eq("community_id", a.community.id).eq("is_active", true).maybeSingle();
      if (!r) throw new HttpError(404, "Resource not found.");
      await supabase.rpc("community_track", { p_community: a.community.id, p_user: userId, p_kind: "material_open", p_target: rid });
      return json({ ok: true });
    }
    if (b.kind === "announcement_open") {
      const pid = int(b.post_id);
      if (!pid) return json({ message: "post_id is required." }, 422);
      const { data: p } = await supabase.from("posts").select("id")
        .eq("id", pid).eq("community_id", a.community.id).eq("subtype", "announcement").eq("is_active", true).is("deleted_at", null).maybeSingle();
      if (!p) throw new HttpError(404, "Announcement not found.");
      await supabase.rpc("community_track", { p_community: a.community.id, p_user: userId, p_kind: "announcement_open", p_target: pid });
      return json({ ok: true });
    }
    return json({ message: "kind must be desk_open, material_open or announcement_open." }, 422);
  });

  // ── course insights: owner, admin and lecturer only; every figure is counted from real rows ──────────────
  app.get("/desk-insights/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!canGrant(a)) throw new HttpError(403, "Only the Community Leader and the lecturer can see course insights.");
    const days = int(c.req.query("days")) ?? 7;
    const { data, error } = await supabase.rpc("desk_insights", { p_community: a.community.id, p_days: Math.min(days, 90) });
    if (error) throw error;
    if (!data) throw new HttpError(404, "Not found.");
    return json(data);
  });

  // ── pilot numbers: the funnel from link to first action ────────────────────────────────────
  app.get("/desk-stats/:id", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);
    const { a } = await deskAccess(c, userId);
    if (!isStaff(a) && !canGrant(a)) throw new HttpError(403, "Only the Community Leader and assistants can see this.");
    const id = a.community.id;
    const ev = (kind: string) => supabase.from("community_events").select("id", { count: "exact", head: true }).eq("community_id", id).eq("kind", kind);
    const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const [joins, viaInvite, newUsers, firsts, opens, invites] = await Promise.all([
      ev("join"), ev("join").not("invite_id", "is", null), ev("join").eq("meta->>new_user", "true"),
      ev("first_action"), ev("material_open").gte("created_at", week),
      supabase.from("community_invites").select("views, uses").eq("community_id", id),
    ]);
    const views = (invites.data ?? []).reduce((n: number, i: any) => n + (i.views ?? 0), 0);
    const j = joins.count ?? 0;
    return json({
      members: a.community.members_count ?? 0, invite_views: views, joins: j, joins_via_invite: viaInvite.count ?? 0,
      new_accounts: newUsers.count ?? 0, first_actions: firsts.count ?? 0,
      activation_rate: j > 0 ? Math.round(((firsts.count ?? 0) / j) * 100) : null, material_opens_7d: opens.count ?? 0,
    });
  });
}

export type { Access };
