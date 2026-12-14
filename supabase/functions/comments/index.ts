/// <reference path="../_shared/deno-shim.d.ts" />
import { Hono } from "hono";
import { serviceClient, requireAuth, AuthError } from "../_shared/auth.ts";
import { json, handleCors } from "../_shared/response.ts";
import {
  acceptAnswer,
  createComment,
  deleteComment,
  editComment,
  listComments,
  listReplies,
  locateComment,
  resolveQuestion,
  toggleCommentLike,
} from "../_shared/services/commentService.ts";
import { postGate } from "../_shared/services/postAccess.ts";
import { awardDailyParticipation, background } from "../_shared/services/shishiService.ts";

const CDN_BASE = Deno.env.get("CDN_BASE_URL") ?? "";

// Routes (full path as the function sees it):
//   /comments/list/:postId        /comments/replies/:commentId
//   /comments/store/:postId       /comments/like/:commentId
//   /comments/destroy/:commentId  /comments/locate/:postId?comment_id=
//   /comments/edit/:commentId     (POST { body })
//   /comments/resolve/:postId     (POST { resolved: boolean }) Course Desk questions
//   /comments/accept/:postId      (POST { comment_id: number | null }) Course Desk questions
//   /comments/powers/:postId      ({ coordinate: boolean }) does the viewer hold 'coordinate' on this question's desk
// Legacy names (comments-list/...) are rewritten to these by the web proxy.
// app.all() keeps parity with the old functions, which never checked the HTTP method.
const app = new Hono().basePath("/comments");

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

// Visibility gate: comments follow their post's audience.
for (const route of ["list", "store", "locate", "resolve", "accept", "powers"]) {
  app.use(`/${route}/:postId`, async (c, next) => {
    const postId = parseInt(c.req.param("postId") ?? "", 10);
    if (postId) {
      const supabase = serviceClient();
      const userId = await requireAuth(c.req.raw, supabase);
      if (!(await postGate(supabase, userId, postId)).ok) return json({ message: "Not found." }, 404);
    }
    await next();
  });
}
for (const route of ["replies", "like", "edit"]) {
  app.use(`/${route}/:commentId`, async (c, next) => {
    const commentId = parseInt(c.req.param("commentId") ?? "", 10);
    if (commentId) {
      const supabase = serviceClient();
      const userId = await requireAuth(c.req.raw, supabase);
      const { data: cm } = await supabase.from("comments").select("post_id").eq("id", commentId).maybeSingle();
      if (cm && !(await postGate(supabase, userId, cm.post_id)).ok) return json({ message: "Not found." }, 404);
    }
    await next();
  });
}

app.all("/list/:postId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const postId = parseInt(c.req.param("postId"), 10);
  const cursor = c.req.query("cursor") ?? null;
  if (!postId) return json({ message: "Invalid post id." }, 422);

  const result = await listComments(supabase, postId, userId, cursor, CDN_BASE);
  if ("notFound" in result) return json({ message: "Not found." }, 404);
  if ("disabled" in result) return json({ data: [], message: "Comments are disabled." });
  return json(result);
});

app.all("/replies/:commentId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const commentId = parseInt(c.req.param("commentId"), 10);
  const cursor = c.req.query("cursor") ?? null;
  if (!commentId) return json({ message: "Invalid comment id." }, 422);

  return json(await listReplies(supabase, commentId, userId, cursor, CDN_BASE));
});

app.all("/store/:postId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const postId = parseInt(c.req.param("postId"), 10);
  if (!postId) return json({ message: "Invalid post id." }, 422);

  const body = await c.req.json().catch(() => ({}));
  if (!body.body || typeof body.body !== "string" || body.body.length > 1000) {
    return json({ message: "Comment body is required (max 1000 chars)." }, 422);
  }

  const { data: user } = await supabase.from("users").select("name").eq("id", userId).single();

  const result = await createComment(
    supabase, postId, userId, user?.name ?? "Someone", body.body, body.parent_id ?? null, CDN_BASE, body.media,
  );

  if ("notFound" in result) return json({ message: "Not found." }, 404);
  if ("storiesNotAllowed" in result) return json({ message: "Stories do not support comments." }, 422);
  if ("disabled" in result) return json({ message: "Comments are disabled on this post." }, 422);
  if ("deskMembersOnly" in result) return json({ message: "Join this Course Desk to take part in the discussion." }, 403);
  if ("deskMuted" in result) return json({ message: "You're muted in this Course Desk, so you can't reply right now." }, 403);
  if ("repliesNotAllowed" in result) return json({ message: "Answers can't be replied to. Post your own answer instead." }, 422);
  if ("parentNotFound" in result) return json({ message: "Parent comment not found." }, 404);
  if ("mediaNotAllowed" in result) return json({ message: "Images can only be added to answers on Course Desk questions." }, 422);
  if ("invalidMedia" in result) return json({ message: "Validation failed.", errors: { media: result.invalidMedia } }, 422);
  // Shishi: a real comment (15+ chars) on someone else's content counts as participation. Never blocks the response.
  if (body.body.trim().length >= 15) {
    background((async () => {
      const { data: post } = await supabase.from("posts").select("user_id").eq("id", postId).maybeSingle();
      if (post && post.user_id !== userId) await awardDailyParticipation(supabase, userId);
    })());
  }
  return json(result.comment, 201);
});

app.post("/edit/:commentId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const commentId = parseInt(c.req.param("commentId"), 10);
  if (!commentId) return json({ message: "Invalid comment id." }, 422);

  const body = await c.req.json().catch(() => ({}));
  const text = typeof body.body === "string" ? body.body.trim() : "";
  if (!text || text.length > 1000) return json({ message: "Comment body is required (max 1000 chars)." }, 422);

  const result = await editComment(supabase, commentId, userId, text, CDN_BASE);
  if ("notFound" in result) return json({ message: "Not found." }, 404);
  if ("unauthorized" in result) return json({ message: "You can only edit your own replies." }, 403);
  if ("deskMembersOnly" in result) return json({ message: "Join this Course Desk to take part in the discussion." }, 403);
  if ("deskMuted" in result) return json({ message: "You're muted in this Course Desk, so you can't edit right now." }, 403);
  if ("readOnly" in result) return json({ message: "Replies on questions are read-only." }, 403);
  return json(result.comment);
});

app.post("/resolve/:postId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const postId = parseInt(c.req.param("postId"), 10);
  if (!postId) return json({ message: "Invalid post id." }, 422);

  const body = await c.req.json().catch(() => ({}));
  if (typeof body.resolved !== "boolean") return json({ message: "resolved (true or false) is required." }, 422);

  const result = await resolveQuestion(supabase, postId, userId, body.resolved);
  if (result === "not_found") return json({ message: "Not found." }, 404);
  if (result === "forbidden") return json({ message: "Only the author or a course team member can do that." }, 403);
  return json({ resolved: body.resolved });
});

app.post("/accept/:postId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const postId = parseInt(c.req.param("postId"), 10);
  if (!postId) return json({ message: "Invalid post id." }, 422);

  const body = await c.req.json().catch(() => ({}));
  const commentId = body.comment_id;
  if (commentId !== null && !(Number.isInteger(commentId) && commentId > 0)) {
    return json({ message: "comment_id (a number, or null to clear) is required." }, 422);
  }

  const result = await acceptAnswer(supabase, postId, userId, commentId);
  if (result === "not_found") return json({ message: "Not found." }, 404);
  if (result === "forbidden") return json({ message: "Only the author or a course team member can do that." }, 403);
  if (result === "bad_comment") return json({ message: "That answer isn't available." }, 422);
  return json({ accepted_comment_id: commentId, ...(commentId ? { resolved: true } : {}) });
});

// Only decides which buttons to show; resolve and accept check permissions again themselves.
app.all("/powers/:postId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const postId = parseInt(c.req.param("postId"), 10);
  if (!postId) return json({ message: "Invalid post id." }, 422);

  const { data: post, error } = await supabase.from("posts").select("subtype, community_id").eq("id", postId).maybeSingle();
  if (error) throw error;
  if (!post || post.subtype !== "question" || !post.community_id) return json({ coordinate: false });

  const { data: cm, error: cErr } = await supabase.from("communities").select("kind").eq("id", post.community_id).maybeSingle();
  if (cErr) throw cErr;
  if (cm?.kind !== "course_desk") return json({ coordinate: false });

  const { data: staff, error: sErr } = await supabase.rpc("desk_staff_ids", { p_community: post.community_id, p_users: [userId] });
  if (sErr) throw sErr;
  return json({ coordinate: ((staff ?? []) as unknown[]).length > 0 });
});

app.all("/like/:commentId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const commentId = parseInt(c.req.param("commentId"), 10);
  if (!commentId) return json({ message: "Invalid comment id." }, 422);

  const result = await toggleCommentLike(supabase, userId, commentId);
  if ("notFound" in result) return json({ message: "Not found." }, 404);
  return json(result);
});

app.all("/destroy/:commentId", async (c) => {
  const supabase = serviceClient();
  const userId = await requireAuth(c.req.raw, supabase);
  const commentId = parseInt(c.req.param("commentId"), 10);
  if (!commentId) return json({ message: "Invalid comment id." }, 422);

  const result = await deleteComment(supabase, commentId, userId);
  if ("notFound" in result) return json({ message: "Not found." }, 404);
  if ("unauthorized" in result) return json({ message: "Unauthorized." }, 403);
  return json({ message: "Deleted." });
});

app.all("/locate/:postId", async (c) => {
  const supabase = serviceClient();
  await requireAuth(c.req.raw, supabase);
  const postId = parseInt(c.req.param("postId"), 10);
  const commentId = parseInt(c.req.query("comment_id") ?? "", 10);
  if (!postId || !commentId) return json({ message: "postId and comment_id are required." }, 422);

  const result = await locateComment(supabase, postId, commentId);
  if ("notFound" in result) return json({ message: "Comment not found." }, 404);
  return json(result);
});

Deno.serve(app.fetch);
