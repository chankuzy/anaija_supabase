import type { SupabaseClient } from "../auth.ts";
import { isStaff, loadAccess } from "./communityAccess.ts";
import { isMuted, trackDeskFirstAction } from "./deskGuard.ts";
import { background, rewardComment } from "./shishiService.ts";

const PAGE_SIZE = 20;

// Reply images exist only on Course Desk questions (comment_media). Same ownership rules as post media.
export const MAX_COMMENT_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const R2_PUBLIC_URL = Deno.env.get("R2_PUBLIC_URL") ?? Deno.env.get("CDN_BASE_URL") ?? "";
const MEDIA_COLS = "id, storage_key, width, height, aspect_ratio, sort_order";
const MEDIA_EMBED = `media:comment_media(${MEDIA_COLS})`;
const USER_EMBED = "user:users(id, name, username, avatar_key)";

// Course Desk questions only: which comment is accepted, and which authors are course staff.
type Flags = { acceptedId?: number | null; staffIds?: Set<number> };

function formatComment(c: any, cdnBase: string, likedIds: Set<number>, flags: Flags = {}) {
  const media = ((c.media ?? []) as any[])
    .slice()
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
    .map((m) => ({
      id: m.id,
      url: `${cdnBase}/${m.storage_key}`,
      width: m.width ?? null,
      height: m.height ?? null,
      aspect_ratio: m.aspect_ratio ?? null,
    }));
  return {
    id: c.id,
    body: c.body,
    likes_count: c.likes_count,
    replies_count: c.replies_count ?? 0,
    is_liked: likedIds.has(c.id),
    is_accepted: flags.acceptedId != null && Number(flags.acceptedId) === Number(c.id),
    is_staff: flags.staffIds?.has(Number(c.user.id)) ?? false,
    created_at: c.created_at,
    edited_at: c.edited_at ?? null,
    media,
    author: {
      id: c.user.id,
      name: c.user.name,
      username: c.user.username,
      avatar: c.user.avatar_key ? `${cdnBase}/${c.user.avatar_key}` : null,
    },
  };
}

async function getLikedCommentIds(supabase: SupabaseClient, viewerId: number, commentIds: number[]): Promise<Set<number>> {
  if (!commentIds.length) return new Set();
  const { data } = await supabase.from("comment_likes").select("comment_id")
    .eq("user_id", viewerId).in("comment_id", commentIds);
  return new Set((data ?? []).map((r: any) => r.comment_id));
}

// ─── Course Desk questions ────────────────────────────────────────────────

async function isDeskQuestion(
  supabase: SupabaseClient, post: { subtype?: string | null; community_id?: number | null },
): Promise<boolean> {
  if (post.subtype !== "question" || !post.community_id) return false;
  const { data, error } = await supabase.from("communities").select("kind").eq("id", post.community_id).maybeSingle();
  if (error) throw error;
  return data?.kind === "course_desk";
}

// A failed lookup only hides the badge; it never blocks the answers.
async function getStaffIds(supabase: SupabaseClient, communityId: number, userIds: number[]): Promise<Set<number>> {
  if (!userIds.length) return new Set();
  const { data, error } = await supabase.rpc("desk_staff_ids", { p_community: communityId, p_users: [...new Set(userIds)] });
  if (error) {
    console.error("desk_staff_ids failed:", error.message);
    return new Set();
  }
  return new Set(((data ?? []) as unknown[]).map(Number));
}

// ─── Course Desk guard (members only, banned and muted blocked) ───────────

type DeskGate = { desk: boolean } | { fail: "notFound" | "membersOnly" | "muted" };

async function deskGate(supabase: SupabaseClient, communityId: number | null, userId: number): Promise<DeskGate> {
  if (!communityId) return { desk: false };
  const { data: cm, error } = await supabase.from("communities").select("kind").eq("id", communityId).maybeSingle();
  if (error) throw error;
  if (cm?.kind !== "course_desk") return { desk: false };
  const a = await loadAccess(supabase, communityId, userId);
  if (!a) return { fail: "notFound" };
  if (a.banned || !a.role || a.community.status !== "active") return { fail: "membersOnly" };
  if (await isMuted(supabase, communityId, userId)) return { fail: "muted" };
  return { desk: true };
}

// ─── Reply images ─────────────────────────────────────────────────────────

interface MediaRow {
  storage_key: string; width: number | null; height: number | null; size_bytes: number | null;
  mime_type: string; aspect_ratio: number | null; sort_order: number;
}
type Clean = { ok: true; media: MediaRow[] } | { ok: false; error: string };

const posInt = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);

function cleanMedia(raw: unknown, userId: number): Clean {
  if (raw === undefined || raw === null) return { ok: true, media: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "Invalid images." };
  if (raw.length > MAX_COMMENT_IMAGES) return { ok: false, error: `Attach up to ${MAX_COMMENT_IMAGES} images.` };
  const seen = new Set<string>();
  const out: MediaRow[] = [];
  for (let i = 0; i < raw.length; i++) {
    const m = raw[i];
    if (!m || typeof m !== "object") return { ok: false, error: "Invalid images." };
    const key = (m as any).storage_key;
    if (typeof key !== "string" || !key.startsWith(`${userId}/`) || key.includes("..") || key.length > 300) {
      return { ok: false, error: "One of the images does not belong to you." };
    }
    if (seen.has(key)) return { ok: false, error: "The same image was attached twice." };
    seen.add(key);
    const mime = (m as any).mime_type;
    if (typeof mime !== "string" || !mime.startsWith("image/")) return { ok: false, error: "Only images can be attached." };
    const size = posInt((m as any).size_bytes);
    if (size !== null && size > MAX_IMAGE_BYTES) return { ok: false, error: "Images can be up to 10 MB." };
    const w = posInt((m as any).width);
    const h = posInt((m as any).height);
    const ar = w && h ? w / h : (typeof (m as any).aspect_ratio === "number" && (m as any).aspect_ratio > 0 ? (m as any).aspect_ratio : null);
    out.push({ storage_key: key, width: w, height: h, size_bytes: size, mime_type: mime, aspect_ratio: ar, sort_order: i });
  }
  return { ok: true, media: out };
}

/** null = every file exists in storage; otherwise the message to show. */
async function verifyMedia(media: MediaRow[]): Promise<string | null> {
  if (!R2_PUBLIC_URL) throw new Error("R2_PUBLIC_URL is not configured — cannot verify media ownership.");
  try {
    const base = R2_PUBLIC_URL.replace(/\/+$/, "");
    const res = await Promise.all(media.map(async (m) => {
      const r = await fetch(`${base}/${m.storage_key.replace(/^\/+/, "")}`, { method: "HEAD" });
      return r.ok;
    }));
    return res.every(Boolean) ? null : "An image upload was not found. Please try again.";
  } catch {
    return "Couldn't verify the images. Please try again.";
  }
}

// ─── List top-level comments ─────────────────────────────────────────────
// Sorted by likes_count desc, id desc, so the cursor carries both values ("likes:id", base64).
// An old id-only cursor is still accepted: its likes_count is looked up once.
// On desk questions the accepted answer leads the first page and is left out of the sorted run.

type Cur = { likes: number; id: number };

async function decodeCursor(supabase: SupabaseClient, postId: number, cursor: string | null): Promise<Cur | null> {
  if (!cursor) return null;
  let raw: string;
  try { raw = atob(cursor); } catch { return null; }
  const parts = raw.split(":");
  if (parts.length === 2) {
    const likes = Number(parts[0]);
    const id = Number(parts[1]);
    return Number.isInteger(likes) && Number.isInteger(id) && id > 0 ? { likes, id } : null;
  }
  const id = Number(parts[0]);
  if (!Number.isInteger(id) || id <= 0) return null;
  const { data } = await supabase.from("comments").select("likes_count").eq("id", id).eq("post_id", postId).maybeSingle();
  return data ? { likes: data.likes_count ?? 0, id } : null;
}
const encodeCursor = (c: any) => btoa(`${c.likes_count ?? 0}:${c.id}`);

export async function listComments(supabase: SupabaseClient, postId: number, viewerId: number, cursor: string | null, cdnBase: string) {
  const { data: post, error: postErr } = await supabase.from("posts")
    .select("allow_comments, subtype, community_id, accepted_comment_id").eq("id", postId).maybeSingle();
  if (postErr) throw postErr;
  if (!post) return { notFound: true as const };
  if (!post.allow_comments) return { disabled: true as const };

  const question = await isDeskQuestion(supabase, post);
  const acceptedId: number | null = question ? (post.accepted_comment_id ?? null) : null;
  const cur = await decodeCursor(supabase, postId, cursor);

  const base = () => supabase
    .from("comments")
    .select(`*, ${USER_EMBED}, replies:comments!parent_id(count), ${MEDIA_EMBED}`)
    .eq("post_id", postId)
    .is("parent_id", null)
    .is("deleted_at", null)
    .is("replies.deleted_at", null);

  let q = base();
  if (acceptedId) q = q.neq("id", acceptedId);
  if (cur) q = q.or(`likes_count.lt.${cur.likes},and(likes_count.eq.${cur.likes},id.lt.${cur.id})`);

  const { data: comments, error } = await q
    .order("likes_count", { ascending: false })
    .order("id", { ascending: false })
    .limit(PAGE_SIZE + 1);
  if (error) throw error;

  const withCount = (c: any) => ({ ...c, replies_count: c.replies?.[0]?.count ?? 0 });
  const all = (comments ?? []).map(withCount);
  const hasMore = all.length > PAGE_SIZE;
  const rows = all.slice(0, PAGE_SIZE);

  let list = rows;
  if (acceptedId && !cur) {
    const { data: acc, error: accErr } = await base().eq("id", acceptedId).maybeSingle();
    if (accErr) throw accErr;
    if (acc) list = [withCount(acc), ...rows];
  }

  const likedIds = await getLikedCommentIds(supabase, viewerId, list.map((c: any) => c.id));
  const staffIds = question
    ? await getStaffIds(supabase, post.community_id, list.map((c: any) => c.user.id))
    : new Set<number>();

  return {
    data: list.map((c: any) => formatComment(c, cdnBase, likedIds, { acceptedId, staffIds })),
    next_cursor: hasMore ? encodeCursor(rows[rows.length - 1]) : null,
    has_more: hasMore,
  };
}

// ─── Create comment / reply ──────────────────────────────────────────────

export async function createComment(
  supabase: SupabaseClient,
  postId: number,
  userId: number,
  _userName: string,
  body: string,
  parentId: number | null,
  cdnBase: string,
  mediaInput: unknown = undefined,
) {
  const { data: post, error: postErr } = await supabase
    .from("posts").select("id, user_id, type, subtype, allow_comments, comments_count, community_id").eq("id", postId).maybeSingle();
  if (postErr) throw postErr;
  if (!post) return { notFound: true as const };
  if (post.type === "story") return { storiesNotAllowed: true as const };
  if (!post.allow_comments) return { disabled: true as const };

  // Posts outside a community and posts in ordinary communities skip the desk rules entirely.
  const gate = await deskGate(supabase, post.community_id, userId);
  if ("fail" in gate) {
    if (gate.fail === "notFound") return { notFound: true as const };
    return gate.fail === "muted" ? { deskMuted: true as const } : { deskMembersOnly: true as const };
  }
  const deskId: number | null = gate.desk ? post.community_id : null;
  const question = deskId !== null && post.subtype === "question";

  // Desk questions take answers only.
  if (question && parentId) return { repliesNotAllowed: true as const };

  let parentOwner: number | null = null;
  if (parentId) {
    const { data: p } = await supabase.from("comments").select("id, user_id")
      .eq("id", parentId).eq("post_id", postId).is("parent_id", null).is("deleted_at", null).maybeSingle();
    if (!p) return { parentNotFound: true as const };
    parentOwner = p.user_id;
  }

  // Images: only on answers to a Course Desk question. Verified before anything is written.
  const wantsMedia = Array.isArray(mediaInput) ? mediaInput.length > 0 : mediaInput !== undefined && mediaInput !== null;
  let media: MediaRow[] = [];
  if (wantsMedia) {
    if (!question) return { mediaNotAllowed: true as const };
    const clean = cleanMedia(mediaInput, userId);
    if (!clean.ok) return { invalidMedia: clean.error };
    const bad = await verifyMedia(clean.media);
    if (bad) return { invalidMedia: bad };
    media = clean.media;
  }

  const { data: comment, error } = await supabase
    .from("comments")
    .insert({ user_id: userId, post_id: postId, parent_id: parentId, body })
    .select(`*, ${USER_EMBED}`)
    .single();
  if (error) throw error;

  let savedMedia: any[] = [];
  if (media.length) {
    const { data: mrows, error: mErr } = await supabase.from("comment_media")
      .insert(media.map((m) => ({ comment_id: comment.id, ...m })))
      .select(MEDIA_COLS);
    if (mErr) {
      // Never leave a text-only ghost of an image reply: soft-delete (the comments trigger retracts its notifications).
      await supabase.from("comments").update({ deleted_at: new Date().toISOString() }).eq("id", comment.id);
      if ((mErr as { code?: string }).code === "23505") return { invalidMedia: "One of these images was already used." };
      throw mErr;
    }
    savedMedia = mrows ?? [];
  }

  if (!parentId) {
    await supabase.from("posts").update({ comments_count: (post.comments_count ?? 0) + 1 }).eq("id", postId);
  }

  if (deskId) await trackDeskFirstAction(supabase, deskId, userId);

  // Shishi: a meaningful comment/answer counts as participation (never on your own content). No-op while the economy is off.
  background(rewardComment(supabase, userId, { id: comment.id, body, postOwnerId: post.user_id, parentOwnerId: parentOwner }));

  // Comment / reply / mention notifications are produced by the comments trigger (activity_events).

  const staffIds = question ? await getStaffIds(supabase, post.community_id, [userId]) : new Set<number>();
  return { comment: formatComment({ ...comment, media: savedMedia }, cdnBase, new Set(), { staffIds }) };
}

// ─── Edit (own comments only) ─────────────────────────────────────────────

export async function editComment(supabase: SupabaseClient, commentId: number, userId: number, body: string, cdnBase: string) {
  const { data: cm, error } = await supabase.from("comments")
    .select("id, user_id, post_id, parent_id, body, deleted_at").eq("id", commentId).maybeSingle();
  if (error) throw error;
  if (!cm || cm.deleted_at) return { notFound: true as const };
  if (cm.user_id !== userId) return { unauthorized: true as const };

  const { data: post, error: pErr } = await supabase.from("posts")
    .select("community_id, is_active, subtype, accepted_comment_id").eq("id", cm.post_id).maybeSingle();
  if (pErr) throw pErr;
  if (!post || post.is_active !== true) return { notFound: true as const };

  const gate = await deskGate(supabase, post.community_id, userId);
  if ("fail" in gate) {
    if (gate.fail === "notFound") return { notFound: true as const };
    return gate.fail === "muted" ? { deskMuted: true as const } : { deskMembersOnly: true as const };
  }
  const question = gate.desk && post.subtype === "question";
  // Replies left over from before answers-only are read-only.
  if (question && cm.parent_id) return { readOnly: true as const };

  if (cm.body !== body) {
    const { error: uErr } = await supabase.from("comments")
      .update({ body, edited_at: new Date().toISOString() }).eq("id", commentId);
    if (uErr) throw uErr;
  }

  const { data: fresh, error: fErr } = await supabase.from("comments")
    .select(`*, ${USER_EMBED}, replies:comments!parent_id(count), ${MEDIA_EMBED}`)
    .is("replies.deleted_at", null)
    .eq("id", commentId).single();
  if (fErr) throw fErr;
  const liked = await getLikedCommentIds(supabase, userId, [commentId]);
  const flags: Flags = question
    ? { acceptedId: post.accepted_comment_id, staffIds: await getStaffIds(supabase, post.community_id, [userId]) }
    : {};
  return { comment: formatComment({ ...fresh, replies_count: fresh.replies?.[0]?.count ?? 0 }, cdnBase, liked, flags) };
}

// ─── Resolve / reopen a Course Desk question (author or 'coordinate') ─────

export async function resolveQuestion(supabase: SupabaseClient, postId: number, userId: number, resolved: boolean) {
  const { data, error } = await supabase.rpc("desk_question_resolve", { p_post: postId, p_actor: userId, p_resolved: resolved });
  if (error) throw error;
  return String(data) as "ok" | "not_found" | "forbidden";
}

// ─── Accept an answer (author or 'coordinate'); null clears it ────────────

export async function acceptAnswer(supabase: SupabaseClient, postId: number, userId: number, commentId: number | null) {
  const { data, error } = await supabase.rpc("desk_answer_accept", { p_post: postId, p_actor: userId, p_comment: commentId });
  if (error) throw error;
  return String(data) as "ok" | "not_found" | "forbidden" | "bad_comment";
}

// ─── Replies ──────────────────────────────────────────────────────────────

export async function listReplies(supabase: SupabaseClient, commentId: number, viewerId: number, cursor: string | null, cdnBase: string) {
  const cursorId = cursor ? parseInt(atob(cursor), 10) : 0;

  const { data: replies, error } = await supabase
    .from("comments")
    .select(`*, ${USER_EMBED}, ${MEDIA_EMBED}`)
    .eq("parent_id", commentId)
    .is("deleted_at", null)
    .gt("id", Number.isFinite(cursorId) ? cursorId : 0)
    .order("id", { ascending: true })
    .limit(PAGE_SIZE + 1);

  if (error) throw error;

  const all = replies ?? [];
  const hasMore = all.length > PAGE_SIZE;
  const rows = all.slice(0, PAGE_SIZE);
  const likedIds = await getLikedCommentIds(supabase, viewerId, rows.map((r: any) => r.id));

  return {
    data: rows.map((r: any) => formatComment(r, cdnBase, likedIds)),
    next_cursor: hasMore ? btoa(String(rows[rows.length - 1].id)) : null,
    has_more: hasMore,
  };
}

// ─── Delete ───────────────────────────────────────────────────────────────
// Own comment, or staff removal. On ordinary posts the post's author may also delete; on Course Desks they may not
// (answers belong to their authors; moderation goes through staff).

export async function deleteComment(supabase: SupabaseClient, commentId: number, userId: number) {
  const { data: comment, error } = await supabase
    .from("comments").select("id, user_id, post_id, parent_id, deleted_at").eq("id", commentId).maybeSingle();
  if (error) throw error;
  if (!comment || comment.deleted_at) return { notFound: true as const };

  const { data: post } = await supabase.from("posts").select("user_id, comments_count, community_id").eq("id", comment.post_id).maybeSingle();

  if (comment.user_id !== userId) {
    const a = post?.community_id ? await loadAccess(supabase, post.community_id, userId) : null;
    const desk = a?.community?.kind === "course_desk";
    const postOwner = !desk && post?.user_id === userId;
    if (!postOwner && !(a && isStaff(a))) return { unauthorized: true as const };
  }

  if (!comment.parent_id && post) {
    await supabase.from("posts").update({ comments_count: Math.max(0, (post.comments_count ?? 1) - 1) }).eq("id", comment.post_id);
  }

  await supabase.from("comments").update({ deleted_at: new Date().toISOString() }).eq("id", commentId);
  return { ok: true as const };
}

// ─── Like ─────────────────────────────────────────────────────────────────

export async function toggleCommentLike(supabase: SupabaseClient, userId: number, commentId: number) {
  const { data: comment, error } = await supabase.from("comments").select("id, likes_count").eq("id", commentId).maybeSingle();
  if (error) throw error;
  if (!comment) return { notFound: true as const };

  const { data: existing } = await supabase.from("comment_likes").select("id")
    .eq("user_id", userId).eq("comment_id", commentId).maybeSingle();

  if (existing) {
    await supabase.from("comment_likes").delete().eq("id", existing.id);
    const newCount = Math.max(0, (comment.likes_count ?? 1) - 1);
    await supabase.from("comments").update({ likes_count: newCount }).eq("id", commentId);
    return { liked: false, likes_count: newCount };
  }

  await supabase.from("comment_likes").insert({ user_id: userId, comment_id: commentId });
  const newCount = (comment.likes_count ?? 0) + 1;
  await supabase.from("comments").update({ likes_count: newCount }).eq("id", commentId);
  return { liked: true, likes_count: newCount };
}

// ─── Locate ───────────────────────────────────────────────────────────────
// Given any comment id (top-level or a reply), resolves which top-level comment should be scrolled-to/highlighted
// (a reply resolves to its parent), and its 0-indexed rank in the sheet's sort order
// (accepted answer first, then likes_count desc, id desc).
export async function locateComment(supabase: SupabaseClient, postId: number, commentId: number) {
  const { data: target, error } = await supabase
    .from("comments").select("id, parent_id, likes_count, deleted_at").eq("id", commentId).maybeSingle();
  if (error) throw error;
  if (!target || target.deleted_at) return { notFound: true as const };

  let topLevel = target;
  if (target.parent_id) {
    const { data: parent, error: pErr } = await supabase
      .from("comments").select("id, likes_count, deleted_at").eq("id", target.parent_id).maybeSingle();
    if (pErr) throw pErr;
    if (!parent || parent.deleted_at) return { notFound: true as const };
    topLevel = parent;
  }

  const { data: post, error: postErr } = await supabase
    .from("posts").select("subtype, community_id, accepted_comment_id").eq("id", postId).maybeSingle();
  if (postErr) throw postErr;
  const acceptedId: number | null = post && (await isDeskQuestion(supabase, post)) ? (post.accepted_comment_id ?? null) : null;
  if (acceptedId === topLevel.id) return { top_level_id: topLevel.id, position: 0, is_reply: !!target.parent_id };

  let q = supabase
    .from("comments")
    .select("*", { count: "exact", head: true })
    .eq("post_id", postId)
    .is("parent_id", null)
    .is("deleted_at", null)
    .or(`likes_count.gt.${topLevel.likes_count},and(likes_count.eq.${topLevel.likes_count},id.gt.${topLevel.id})`);
  if (acceptedId) q = q.neq("id", acceptedId);
  const { count, error: cErr } = await q;
  if (cErr) throw cErr;

  return { top_level_id: topLevel.id, position: (count ?? 0) + (acceptedId ? 1 : 0), is_reply: !!target.parent_id };
}
