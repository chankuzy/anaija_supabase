import type { SupabaseClient } from "../auth.ts";
import { sendPushToUser, type PushPayload } from "./pushService.ts";
import { pushBlock, getPreferences } from "./preferencesService.ts";
import { isViewingEntity } from "./presenceService.ts";
import { isRateLimited, recordPushSent } from "./rateLimitService.ts";
import { buildCtx } from "./activityService.ts";
import { renderActivity, type Noun, type PostInfo } from "./activityCopy.ts";

const MAX_ATTEMPTS = 5;
const BACKOFF_MIN = [1, 2, 4, 8, 16];
// One sweep claims up to SWEEP_LIMIT outbox rows and works through them SWEEP_CONCURRENCY at a time.
// dispatchOne claims each row atomically (status update), so overlapping sweeps never send a push twice.
const SWEEP_LIMIT = 200;
const SWEEP_CONCURRENCY = 10;

type Outcome = { status: "sent" | "suppressed" | "retry" | "dead"; reason?: string; error?: string; holdUntil?: string };
const supp = (reason: string): Outcome => ({ status: "suppressed", reason });
// A hold is not a failure: it keeps the row for later and does not use up an attempt.
const hold = (reason: string, holdUntil: string): Outcome => ({ status: "retry", reason, holdUntil });
const HOLD_REASONS = new Set(["quiet_hours", "rate_limited"]);
const RATE_HOLD_MS = 60 * 60_000;
const MAX_HOLD_AGE_MS = 48 * 60 * 60_000;
const LIVE_HOLD_AGE_MS = 60 * 60_000;

// Notification kind -> the preference category that governs its push.
const PREF_TYPE: Record<string, string> = {
  like: "like", story_like: "like", milestone: "like", repost: "repost",
  comment: "comment", reply: "comment", mention: "comment",
  follow: "follow", follow_back: "follow", message: "message",
  course_announcement: "course_updates", course_material: "course_updates", course_material_update: "course_updates",
  course_event: "course_updates", course_event_change: "course_updates",
  course_question: "course_discussions", course_answer: "course_discussions", course_reply: "course_discussions",
  course_accepted: "course_discussions",
  course_deadline: "course_reminders",
  community_request: "community_updates", community_decision: "community_updates",
  community_announcement: "community_updates", community_moderation: "community_updates",
  session_live: "community_updates",
  moment_live: "community_updates", moment_soon: "community_updates", moment_reveal: "community_updates",
  moment_ended: "community_updates", moment_answer: "community_updates", moment_challenge: "community_updates",
  moment_mod: "community_updates",
  discovery: "discoveries",
};

// Moderation and join decisions: no category switch, quiet hours or rate limit.
const ALWAYS_PUSH = new Set(["community_moderation", "community_decision", "moment_mod"]);
// Only useful while it is happening.
const LIVE_KINDS = new Set(["session_live", "moment_live", "moment_soon"]);

// Important announcements and cancellations may interrupt quiet hours.
function isUrgent(item: any): boolean {
  const p = (item.last_payload ?? {}) as Record<string, unknown>;
  if (item.kind === "course_announcement" || item.kind === "community_announcement") return !!p.important;
  return item.kind === "course_event_change" && p.change === "cancelled";
}

// activity_items timestamps can come back without a zone; they are UTC.
const utcMs = (s: string) => Date.parse(/(Z|[+-]\d\d(:?\d\d)?)$/i.test(s) ? s : `${s}Z`);

// A held push that is no longer worth sending.
function staleAfterHold(row: any, item: any): boolean {
  if (!HOLD_REASONS.has(row.reason)) return false;
  const age = Date.now() - utcMs(item.last_event_at);
  if (age > MAX_HOLD_AGE_MS) return true;
  if (LIVE_KINDS.has(item.kind) && age > LIVE_HOLD_AGE_MS) return true;
  if (item.kind !== "course_deadline") return false;
  const startsAt = Date.parse(String(item.last_payload?.starts_at ?? ""));
  return Number.isFinite(startsAt) && startsAt <= Date.now();
}

// After a hold, several rows for the same item or chat can come due together: only the newest one sends.
async function superseded(supabase: SupabaseClient, row: any): Promise<boolean> {
  if (!HOLD_REASONS.has(row.reason)) return false;
  let q = supabase.from("push_outbox").select("id", { count: "exact", head: true })
    .eq("recipient_id", row.recipient_id).gt("id", row.id).in("status", ["pending", "retry", "sending", "sent"]);
  q = row.kind === "message"
    ? q.eq("kind", "message").eq("conversation_id", row.conversation_id)
    : q.eq("collapse_key", row.collapse_key);
  const { count, error } = await q;
  if (error) {
    console.error("superseded lookup failed", row.id, error.message);
    return false;
  }
  return (count ?? 0) > 0;
}

const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const display = (a?: { name?: string | null; username?: string | null }) =>
  a?.name?.trim() || a?.username || "Someone";
const A_NOUN: Record<Noun, string> = { reel: "a reel", post: "a post", listing: "a listing", story: "a story" };

function listingLine(p: PostInfo): string {
  return [clip(p.caption, 48), p.price ? `₦${p.price}` : ""].filter(Boolean).join(" · ");
}

export async function sweep(supabase: SupabaseClient) {
  const nowIso = new Date().toISOString();
  const stale = new Date(Date.now() - 120_000).toISOString();
  const { data } = await supabase.from("push_outbox").select("id")
    .or(`and(status.in.(pending,retry),next_attempt_at.lte.${nowIso}),and(status.eq.sending,claimed_at.lt.${stale})`)
    .order("id").limit(SWEEP_LIMIT);
  const ids = (data ?? []).map((r: { id: number }) => r.id);
  let next = 0;
  let n = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        await dispatchOne(supabase, id);
      } catch (e) {
        console.error("sweep: dispatch threw", id, e);
      }
      n++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, ids.length) }, worker));
  return { ok: true, processed: n };
}

export async function dispatchOne(supabase: SupabaseClient, id: number) {
  const stale = new Date(Date.now() - 120_000).toISOString();
  const { data: row } = await supabase.from("push_outbox")
    .update({ status: "sending", claimed_at: new Date().toISOString() })
    .eq("id", id)
    .or(`status.in.(pending,retry),and(status.eq.sending,claimed_at.lt.${stale})`)
    .select("*").maybeSingle();
  if (!row) return { ok: true, skipped: true };

  let out: Outcome;
  try {
    out = row.kind === "message" ? await processMessage(supabase, row) : await processActivity(supabase, row);
  } catch (e) {
    console.error("dispatch failed", id, e);
    out = { status: "retry", error: String((e as any)?.message ?? e) };
  }

  const held = !!out.holdUntil;
  const attempts = (row.attempts ?? 0) + (held ? 0 : 1);
  let status = out.status;
  if (status === "retry" && !held && attempts >= MAX_ATTEMPTS) status = "dead";
  let nextAttempt = row.next_attempt_at;
  if (held) nextAttempt = out.holdUntil;
  else if (status === "retry") {
    nextAttempt = new Date(Date.now() + BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)] * 60_000).toISOString();
  }
  await supabase.from("push_outbox").update({
    status, attempts, reason: out.reason ?? null, last_error: out.error ?? null,
    sent_at: status === "sent" ? new Date().toISOString() : null,
    next_attempt_at: nextAttempt,
  }).eq("id", id);
  return { ok: true, status, reason: out.reason };
}

async function gates(
  supabase: SupabaseClient, userId: number, prefType: string,
  viewing: { entityType: string; entityId: number | null } | null,
  opts: { ignoreCategory?: boolean; ignoreQuietHours?: boolean; ignoreRateLimit?: boolean } = {},
): Promise<Outcome | null> {
  const block = await pushBlock(supabase, userId, prefType, opts);
  if (block) return block.reason === "quiet_hours" ? hold("quiet_hours", block.until) : supp("preferences");
  const { data: pres } = await supabase.from("user_presence")
    .select("screen, entity_type, entity_id, updated_at").eq("user_id", userId).maybeSingle();
  if (pres && Date.now() - new Date(pres.updated_at).getTime() < 45_000) {
    if (pres.entity_type === "activity" || pres.screen === "activity") return supp("viewing_activity");
  }
  if (viewing?.entityId && await isViewingEntity(supabase, userId, viewing.entityType, viewing.entityId)) {
    return supp("recipient_viewing_entity");
  }
  if (!opts.ignoreRateLimit && await isRateLimited(supabase, userId, prefType)) {
    return hold("rate_limited", new Date(Date.now() + RATE_HOLD_MS).toISOString());
  }
  return null;
}

async function deliver(
  supabase: SupabaseClient, row: any, prefType: string, payload: PushPayload, tag: string,
): Promise<Outcome> {
  const res = await sendPushToUser(supabase, row.recipient_id, payload, { tag });
  if (res.devices === 0) return supp("no_device");
  if (res.delivered > 0) { await recordPushSent(supabase, row.recipient_id, prefType); return { status: "sent" }; }
  if (res.retryable > 0) return { status: "retry", error: "temporary_failure" };
  return { status: "dead", reason: "delivery_failed" };
}

function previewOf(m: any): string {
  const t = (m.body ?? "").trim();
  if (t) return t.length > 100 ? `${t.slice(0, 100).trimEnd()}…` : t;
  switch (m.type) {
    case "image": return "Photo";
    case "video": return "Video";
    case "audio": return "Voice message";
    case "post_share": return "Shared a post";
    case "listing_share": return "Shared a listing";
    default: return "Sent a message";
  }
}

async function describeShare(supabase: SupabaseClient, msg: any, recipientId: number) {
  const postId = Number(msg.shared_post_id);
  const ctx = await buildCtx(supabase, { id: recipientId, username: "" }, [
    { actors_preview: [msg.sender_id], content_id: postId, targets_preview: [] },
  ]);
  const post = ctx.posts.get(postId);
  if (!post || !post.active) return null;
  const isReply = post.noun === "story" && post.ownerId === recipientId;
  return {
    postId,
    noun: post.noun,
    thumb: post.thumb,
    verb: isReply ? "replied to your story" : `sent you ${A_NOUN[post.noun]}`,
    detail: post.noun === "listing" ? listingLine(post) : post.noun === "story" ? "" : clip(post.caption, 90),
  };
}

async function processMessage(supabase: SupabaseClient, row: any): Promise<Outcome> {
  const { data: msg } = await supabase.from("messages")
    .select("id, conversation_id, sender_id, type, body, shared_post_id, created_at, deleted_at, sender:users!messages_sender_id_foreign(id, name, username, avatar_key, avatar)")
    .eq("id", row.message_id).maybeSingle();
  if (!msg || msg.deleted_at) return supp("message_gone");

  const { data: part } = await supabase.from("conversation_participants")
    .select("is_muted, request_status, last_read_at")
    .eq("conversation_id", row.conversation_id).eq("user_id", row.recipient_id).maybeSingle();
  if (!part) return supp("not_participant");
  if (part.is_muted) return supp("muted");
  if (part.request_status === "declined") return supp("declined");
  if (part.last_read_at && new Date(part.last_read_at + "Z") >= new Date(msg.created_at + "Z")) return supp("already_read");
  if (await superseded(supabase, row)) return supp("superseded");

  const blocked = await gates(supabase, row.recipient_id, "message", { entityType: "conversations", entityId: row.conversation_id });
  if (blocked) return blocked;

  const { count } = await supabase.from("messages").select("id", { count: "exact", head: true })
    .eq("conversation_id", row.conversation_id).neq("sender_id", row.recipient_id)
    .is("deleted_at", null).gt("created_at", part.last_read_at ?? "1970-01-01T00:00:00");
  const unread = Math.max(1, count ?? 1);

  const { resolveAvatarUrl } = await import("../avatar.ts");
  const sender = msg.sender as any;
  const name = sender?.name || sender?.username || "New message";
  const prefs: any = await getPreferences(supabase, row.recipient_id);
  const hide = prefs.hide_message_preview === true;

  let body: string;
  if (part.request_status === "pending") body = "sent you a message request";
  else if (unread > 1) body = `${unread} new messages`;
  else body = hide ? "sent you a message" : previewOf(msg);

  let web: PushPayload["web"];
  const extra: Record<string, string> = {};
  const isShare = (msg.type === "post_share" || msg.type === "listing_share") && msg.shared_post_id;
  if (isShare && !hide && part.request_status !== "pending" && unread === 1) {
    const s = await describeShare(supabase, msg, row.recipient_id);
    if (s) {
      const note = clip(msg.body, 100);
      body = note || s.verb;
      web = { title: `${name} ${s.verb}`, body: note ? `“${note}”` : s.detail };
      extra.share_kind = s.noun;
      extra.post_id = String(s.postId);
      if (s.thumb) extra.image = s.thumb;
    }
  }

  const avatar = sender ? resolveAvatarUrl(sender.avatar_key ?? sender.avatar) : null;
  const data: Record<string, string> = {
    type: "message", dest: "conversation",
    conversation_id: String(row.conversation_id), title: name,
    username: String(sender?.username ?? ""), actor_username: String(sender?.username ?? ""),
    user_id: String(sender?.id ?? ""),
    ...extra,
  };
  if (avatar) data.avatar = avatar;
  return await deliver(supabase, row, "message", { title: name, body, data, web }, `chat:${row.conversation_id}`);
}

async function processActivity(supabase: SupabaseClient, row: any): Promise<Outcome> {
  const { data: item } = await supabase.from("activity_items").select("*").eq("id", row.item_id).maybeSingle();
  if (!item || item.retracted_at || item.dismissed_at) return supp("item_unavailable");
  if (item.read_at) return supp("already_read");
  if (item.expires_at && new Date(item.expires_at).getTime() < Date.now()) return supp("expired");
  if (staleAfterHold(row, item)) return supp("stale");
  if (await superseded(supabase, row)) return supp("superseded");
  if (row.event_id) {
    const { data: ev } = await supabase.from("activity_events").select("retracted_at").eq("id", row.event_id).maybeSingle();
    if (ev?.retracted_at) return supp("event_retracted");
  }

  const { data: me } = await supabase.from("users").select("id, username").eq("id", row.recipient_id).maybeSingle();
  if (!me) return supp("recipient_gone");
  const ctx = await buildCtx(supabase, { id: me.id, username: me.username ?? "" }, [item]);
  const post = item.content_id ? ctx.posts.get(item.content_id) : undefined;
  const always = ALWAYS_PUSH.has(item.kind);
  // A removal notice is about content that is gone by definition.
  if (!always && item.content_id && post && !post.active && !String(item.kind).startsWith("story")) return supp("content_gone");

  const prefType = PREF_TYPE[item.kind] ?? "other";
  const blocked = await gates(supabase, row.recipient_id, prefType,
    item.content_id ? { entityType: "posts", entityId: item.content_id } : null,
    { ignoreCategory: always, ignoreQuietHours: always || isUrgent(item), ignoreRateLimit: always });
  if (blocked) return blocked;

  const view = renderActivity(item, ctx);
  const first = item.actors_preview?.length ? ctx.actors.get(item.actors_preview[0]) : undefined;
  const data: Record<string, string> = {
    type: item.kind, dest: String(view.destination.kind), item_id: String(item.id),
    viewer_username: me.username ?? "",
  };
  for (const [k, v] of Object.entries(view.destination)) {
    if (k !== "kind" && v != null) data[k] = String(v);
  }
  if (first?.username) data.actor_username = first.username;
  if (first?.avatar) data.avatar = first.avatar;
  if (view.thumb) data.image = view.thumb;

  const who = display(first);
  // Existing kinds keep their quoted previews; Course Desk kinds quote only real quotes (an answer), not event lines.
  const quoted = view.quote || !String(item.kind).startsWith("course_");
  const shown = (s: string, n: number) => (quoted ? `“${clip(s, n)}”` : clip(s, n));
  let web: PushPayload["web"];
  if (item.kind === "post_new" && post) {
    web = post.noun === "listing"
      ? { title: `${who} listed something new`, body: listingLine(post) }
      : {
          title: post.noun === "reel" ? `${who} posted a new reel` : `${who} shared a new post`,
          body: clip(post.caption, 90),
        };
  } else {
    web = { title: view.title, body: view.preview ? shown(view.preview, 120) : "" };
  }

  const body = view.preview ? `${view.title}: ${quoted ? `“${view.preview}”` : view.preview}` : view.title;
  return await deliver(supabase, row, prefType, { title: "Anaija", body, data, web }, `item:${item.id}`);
}
