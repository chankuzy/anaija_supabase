/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import type { SupabaseClient } from "../_shared/auth.ts";
import { json } from "../_shared/response.ts";
import { HttpError } from "../_shared/services/communityAccess.ts";
import { audit, staffCtx } from "./core.ts";
import { liteUser, posInt, readBody, userMap } from "./util.ts";

const STATUSES = ["pending", "unverified", "verified", "rejected"];
const PAGE = 50;
const SEL =
  "community_id, course_title, semester, institution_only, lecturer_name, verification_status, verification_requested_at, verification_note, verified_at, created_at, " +
  "community:communities!inner(id, name, slug, course_code, academic_session, department, level, institution_id, members_count, discoverability, status, is_active, creator_id)";
const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();

async function owners(supabase: SupabaseClient, ids: number[]) {
  if (!ids.length) return new Map<number, any>();
  const { data, error } = await supabase.from("community_members").select("community_id, user_id").eq("role", "owner").in("community_id", ids);
  if (error) throw error;
  const um = await userMap(supabase, (data ?? []).map((r: any) => r.user_id as number));
  return new Map((data ?? []).map((r: any) => [r.community_id as number, { id: r.user_id, ...liteUser(um.get(r.user_id)) }]));
}

// Same institution + course code + session = a likely duplicate. Flagged for review, never blocked.
async function duplicatesOf(supabase: SupabaseClient, rows: any[]) {
  const codes = [...new Set(rows.map((r) => r.community.course_code).filter(Boolean))];
  if (!codes.length) return () => [] as any[];
  const { data, error } = await supabase.from("communities")
    .select("id, name, slug, course_code, academic_session, institution_id, members_count, status")
    .eq("kind", "course_desk").in("course_code", codes).limit(500);
  if (error) throw error;
  const all = data ?? [];
  return (row: any) => all.filter((d: any) =>
    d.id !== row.community.id && d.course_code === row.community.course_code &&
    String(d.institution_id) === String(row.community.institution_id) &&
    norm(d.academic_session) === norm(row.community.academic_session));
}

const shape = (r: any, owner: any, dups: any[]) => ({
  id: r.community_id, name: r.community.name, slug: r.community.slug, course_code: r.community.course_code,
  course_title: r.course_title, academic_session: r.community.academic_session, department: r.community.department, level: r.community.level,
  institution_id: r.community.institution_id, members: r.community.members_count ?? 0, listed: r.community.discoverability === "listed",
  community_status: r.community.status, access: r.institution_only ? "institutional" : null,
  lecturer_name: r.lecturer_name, verification_status: r.verification_status, verification_requested_at: r.verification_requested_at,
  verification_note: r.verification_note, verified_at: r.verified_at, created_at: r.created_at,
  owner: owner ?? null, duplicates: dups.length,
});

export function registerDesks(app: Hono<any, any, any>) {
  app.get("/desks", async (c) => {
    const { supabase } = await staffCtx(c, "desks.view");
    const status = c.req.query("status") ?? "pending";
    if (status !== "all" && !STATUSES.includes(status)) throw new HttpError(422, "Invalid status.");
    let q = supabase.from("course_desks").select(SEL);
    if (status !== "all") q = q.eq("verification_status", status);
    if (status === "pending") {
      q = q.order("verification_requested_at", { ascending: true });
    } else {
      q = q.lt("community_id", posInt(c.req.query("cursor")) ?? Number.MAX_SAFE_INTEGER).order("community_id", { ascending: false });
    }
    const { data, error } = await q.limit(PAGE + 1);
    if (error) throw error;
    const rows = data ?? [];
    const page = rows.slice(0, PAGE);
    const [own, dupOf] = await Promise.all([owners(supabase, page.map((r: any) => r.community_id)), duplicatesOf(supabase, page)]);
    return json({
      data: page.map((r: any) => shape(r, own.get(r.community_id), dupOf(r))),
      next_cursor: status !== "pending" && rows.length > PAGE ? String(page[page.length - 1].community_id) : null,
    });
  });

  app.get("/desks/:id", async (c) => {
    const { supabase } = await staffCtx(c, "desks.view");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const { data, error } = await supabase.from("course_desks").select(SEL).eq("community_id", id).maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(404, "Not found.");
    const [own, dupOf, inst, lec] = await Promise.all([
      owners(supabase, [id]), duplicatesOf(supabase, [data]),
      (data as any).community.institution_id
        ? supabase.from("institutions").select("name, short_name").eq("id", (data as any).community.institution_id).maybeSingle()
        : Promise.resolve({ data: null as any }),
      supabase.from("community_designations").select("user_id")
        .eq("community_id", id).eq("kind", "lecturer").is("revoked_at", null).limit(1).maybeSingle(),
    ]);
    if (lec.error) throw lec.error;
    const dups = dupOf(data);
    const dupOwners = await owners(supabase, dups.map((d: any) => d.id));
    const lecId = (lec.data?.user_id as number | undefined) ?? null;
    const lecUser = lecId ? (await userMap(supabase, [lecId])).get(lecId) : null;
    return json({
      ...shape(data, own.get(id), dups),
      institution: inst.data ?? null,
      lecturer: lecId ? { id: lecId, ...liteUser(lecUser) } : null,
      duplicate_desks: dups.map((d: any) => ({ id: d.id, name: d.name, slug: d.slug, members: d.members_count, status: d.status, owner: dupOwners.get(d.id) ?? null })),
    });
  });

  // Approval names the lecturer's ACCOUNT (lecturer_username; defaults to the desk owner) and grants the designation to it.
  // The SQL function does that, writes the audit row (with the owner's original request) and returns in one transaction.
  app.post("/desks/:id/verify", async (c) => {
    const { supabase, userId } = await staffCtx(c, "desks.verify");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const b = await readBody(c);
    const status = String(b.status ?? "");
    const note = String(b.note ?? "").trim().slice(0, 500);

    const e: Record<string, string> = {};
    if (!["verified", "rejected", "unverified"].includes(status)) e.status = "Choose verified, rejected or unverified.";
    if (status === "verified" && note.length < 10) e.note = "Record how you confirmed the lecturer: the source, the method and the date.";
    if ((status === "rejected" || status === "unverified") && note.length < 5) e.note = "Tell the owner why.";

    const uname = String(b.lecturer_username ?? "").trim().replace(/^@/, "");
    let lecturer: number | null = null;
    if (status === "verified" && uname) {
      const { data: u, error } = await supabase.from("users").select("id")
        .ilike("username", uname.replace(/[\\%_]/g, "\\$&")).maybeSingle();
      if (error) throw error;
      if (!u) e.lecturer_username = "No one has that username."; else lecturer = u.id as number;
    }
    if (Object.keys(e).length) throw new HttpError(422, "Validation failed.", e);

    const lname = status === "verified" ? String(b.lecturer_name ?? "").trim().slice(0, 80) : "";
    const { data, error } = await supabase.rpc("desk_set_verification", {
      p_community: id, p_staff: userId, p_status: status, p_note: note,
      p_lecturer: lecturer, p_lecturer_name: lname || null,
    });
    if (error) throw error;
    if (data === "not_a_desk") throw new HttpError(404, "Not found.");
    if (data === "lecturer_not_member") {
      throw new HttpError(422, "Validation failed.", { lecturer_username: "They need to join this Course Desk first." });
    }
    return json({ verification_status: data });
  });

  // Abuse handling: suspend hides the desk everywhere (loadAccess treats suspended as not found).
  app.post("/desks/:id/status", async (c) => {
    const { supabase, userId } = await staffCtx(c, "desks.verify");
    const id = posInt(c.req.param("id"));
    if (!id) throw new HttpError(404, "Not found.");
    const b = await readBody(c);
    if (!["active", "suspended"].includes(String(b.status))) throw new HttpError(422, "Validation failed.", { status: "Choose active or suspended." });
    const reason = String(b.reason ?? "").trim().slice(0, 300);
    if (b.status === "suspended" && reason.length < 5) throw new HttpError(422, "Validation failed.", { reason: "Record why." });
    const { data, error } = await supabase.from("communities")
      .update({ status: b.status, updated_at: new Date().toISOString() }).eq("id", id).eq("kind", "course_desk").select("id").maybeSingle();
    if (error) throw error;
    if (!data) throw new HttpError(404, "Not found.");
    await audit(supabase, userId, `desk.${b.status}`, { kind: "community", id }, { reason });
    return json({ status: b.status });
  });
}
