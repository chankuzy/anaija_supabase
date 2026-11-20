/// <reference path="../_shared/deno-shim.d.ts" />
import type { Hono } from "hono";
import { requireAuth, serviceClient } from "../_shared/auth.ts";
import { resolveAvatarUrl } from "../_shared/avatar.ts";
import { json } from "../_shared/response.ts";

// "What's happening" across the communities the viewer belongs to. Every row is real; nothing is synthesised.
// The community set comes from the viewer's own memberships, so this can never reveal a community they are not in.
const DAY = 86_400_000;
const EMPTY = { sessions: [], announcements: [], events: [], discussions: [], resources: [] };

export function registerPulse(app: Hono<any, any, any>) {
  app.get("/pulse", async (c) => {
    const supabase = serviceClient();
    const userId = await requireAuth(c.req.raw, supabase);

    const mem = await supabase.from("community_members").select("community_id").eq("user_id", userId).limit(100);
    if (mem.error) throw mem.error;
    const ids = (mem.data ?? []).map((m: any) => m.community_id as number);
    if (!ids.length) return json(EMPTY);

    const coms = await supabase.from("communities").select("id, name, slug, avatar_key")
      .in("id", ids).eq("is_active", true).eq("status", "active");
    if (coms.error) throw coms.error;
    const byId = new Map((coms.data ?? []).map((x: any) => [x.id as number, x]));
    const act = [...byId.keys()];
    if (!act.length) return json(EMPTY);
    const tag = (id: number) => {
      const x: any = byId.get(id);
      return { id: x.id, name: x.name, slug: x.slug, avatar: resolveAvatarUrl(x.avatar_key) };
    };

    const posts = () => supabase.from("posts")
      .select("id, caption, subtype, created_at, community_id, community_pinned_at, comments_count, content")
      .in("community_id", act).eq("community_feed", true).eq("is_active", true).is("deleted_at", null).eq("processing_status", "ready");
    const since = new Date(Date.now() - 7 * DAY).toISOString();

    const [sess, ann, disc, res] = await Promise.all([
      supabase.from("community_sessions")
        .select("id, code, title, status, starts_at, ends_at, posts_count, participants_count, community_id")
        .in("community_id", act).eq("is_archived", false).in("status", ["live", "scheduled"])
        .order("id", { ascending: false }).limit(12),
      posts().eq("subtype", "announcement").order("created_at", { ascending: false }).limit(30),
      posts().or("subtype.is.null,subtype.not.in.(announcement,document)")
        .gte("created_at", since).gt("comments_count", 0).order("comments_count", { ascending: false }).limit(15),
      supabase.from("library_resources").select("id, post_id, title, doc_type, course_code, community_id, created_at")
        .in("community_id", act).eq("is_active", true).order("id", { ascending: false }).limit(6),
    ]);
    for (const r of [sess, ann, disc, res]) if (r.error) throw r.error;

    const now = Date.now();
    // Status is evaluated on read, like the sessions endpoints: cron may lag.
    const sessions = (sess.data ?? [])
      .filter((s: any) => !(s.ends_at && Date.parse(s.ends_at) <= now))
      .map((s: any) => ({
        id: s.id, code: s.code, title: s.title,
        status: s.status === "scheduled" && (!s.starts_at || Date.parse(s.starts_at) <= now) ? "live" : s.status,
        starts_at: s.starts_at, ends_at: s.ends_at,
        posts_count: s.posts_count, participants_count: s.participants_count, community: tag(s.community_id),
      })).slice(0, 6);

    const title = (p: any) => String(p.content?.title ?? p.caption ?? "Announcement");
    const announcements = (ann.data ?? []).slice(0, 8).map((p: any) => ({
      id: p.id, title: title(p), created_at: p.created_at, pinned: !!p.community_pinned_at, community: tag(p.community_id),
    }));
    const events = (ann.data ?? [])
      .map((p: any) => ({ p, t: Date.parse(p.content?.event_at ?? "") }))
      .filter((x: any) => Number.isFinite(x.t) && x.t > now)
      .sort((a: any, b: any) => a.t - b.t).slice(0, 4)
      .map((x: any) => ({ id: x.p.id, title: title(x.p), event_at: new Date(x.t).toISOString(), community: tag(x.p.community_id) }));
    const discussions = (disc.data ?? [])
      .filter((p: any) => String(p.caption ?? "").trim())
      .slice(0, 5).map((p: any) => ({
        id: p.id, title: String(p.caption).trim().slice(0, 140), created_at: p.created_at,
        comments: p.comments_count, community: tag(p.community_id),
      }));
    const resources = (res.data ?? []).map((r: any) => ({
      id: r.id, post_id: r.post_id, title: r.title, doc_type: r.doc_type, course_code: r.course_code,
      created_at: r.created_at, community: tag(r.community_id),
    }));

    return json({ sessions, announcements, events, discussions, resources });
  });
}
