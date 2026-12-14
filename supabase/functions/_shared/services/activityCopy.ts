// Server-side copy + destinations for the activity inbox. Items store structure
// (kind, counts, targets); text is rendered here so wording can change without a migration.

export type Noun = "post" | "reel" | "story" | "listing";
export interface Actor { id: number; name: string; username: string; avatar: string | null }
export interface PostInfo {
  id: number; type: string; noun: Noun; caption: string | null; thumb: string | null;
  ownerId: number; active: boolean; price: string | null; mediaCount: number;
}
export interface RenderCtx {
  meId: number; meUsername: string;
  actors: Map<number, Actor>; posts: Map<number, PostInfo>; owners: Map<number, string>;
  now: number;
}
export interface Rendered {
  title: string; preview: string | null; quote: boolean; destination: Record<string, unknown>;
  thumb: string | null; thumbCount: number; content: Record<string, unknown> | null; noun: Noun; key: string;
}

const short = (s: string, n = 18) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const nm = (a?: Actor) => (a ? short(a.name?.trim() || a.username || "Someone") : "Someone");
const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);
const plural = (n: Noun) => (n === "reel" ? "reels" : n === "listing" ? "listings" : n === "story" ? "stories" : "posts");
const QUOTED = new Set(["comment", "reply", "mention", "story_reply", "course_answer", "course_reply"]);
const MOMENT_LABEL: Record<string, string> = {
  hot_seat: "Hot Seat", verdict: "Community Verdict", confession_drop: "Confession Drop", dept_war: "Department War", one_question: "One Question",
};

// Course Desk schedule wording. Event times are stored as timestamptz and always shown in Nigerian time.
const LAGOS = "Africa/Lagos";
const EVENT_LABEL: Record<string, string> = {
  lecture: "Lecture", extra_class: "Extra class", test: "Test", revision: "Revision", deadline: "Deadline", other: "Event",
};
const eventLabel = (k: unknown) => EVENT_LABEL[String(k)] ?? "Event";
function when(iso: unknown): string {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: LAGOS, weekday: "short", day: "numeric", month: "short" }).format(d);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: LAGOS, hour: "numeric", minute: "2-digit", hour12: true }).format(d).toUpperCase();
  return `${day}, ${time}`;
}
function lead(minutes: number): string {
  if (minutes >= 1440) {
    const d = Math.round(minutes / 1440);
    return d === 1 ? "1 day" : `${d} days`;
  }
  if (minutes >= 60) {
    const h = Math.round(minutes / 60);
    return h === 1 ? "1 hour" : `${h} hours`;
  }
  return `${minutes} minutes`;
}

function names(actors: Actor[], count: number): string {
  if (count <= 1) return nm(actors[0]);
  if (count === 2) return `${nm(actors[0])} and ${nm(actors[1])}`;
  const rest = count - 2;
  return `${nm(actors[0])}, ${nm(actors[1])} and ${rest} other${rest === 1 ? "" : "s"}`;
}

function targetNouns(item: any, ctx: RenderCtx): string {
  const set = new Set(((item.targets_preview ?? []) as number[])
    .map((id) => ctx.posts.get(id)?.noun).filter(Boolean) as Noun[]);
  return set.size === 1 ? plural([...set][0]) : "posts";
}

export function renderActivity(item: any, ctx: RenderCtx): Rendered {
  const actors = ((item.actors_preview ?? []) as number[])
    .map((id) => ctx.actors.get(id)).filter(Boolean) as Actor[];
  const count = Math.max(item.actor_count ?? 0, actors.length, 1);
  const targets = (item.targets_preview ?? []) as number[];
  // A like item may cover several posts; the most recent one drives thumbnail + single-target destination.
  const postId: number | null = item.kind === "like" && targets.length ? targets[0] : (item.content_id ?? null);
  const post = postId ? ctx.posts.get(postId) : undefined;
  const p = (item.last_payload ?? {}) as Record<string, any>;
  const noun: Noun = post?.noun ?? "post";
  const who = names(actors, count);
  const first = actors[0];
  const expired = !!item.expires_at && new Date(item.expires_at).getTime() < ctx.now;

  const postDest = (): Record<string, unknown> =>
    noun === "listing" ? { kind: "listing", post_id: postId } : { kind: "post", post_id: postId };
  const commentDest = (): Record<string, unknown> =>
    noun === "listing"
      ? { kind: "listing", post_id: postId }
      : { kind: "comment", post_id: postId, comment_id: item.last_comment_id };
  const profileDest = (): Record<string, unknown> =>
    first ? { kind: "profile", username: first.username } : { kind: "none" };
  const convDest = (): Record<string, unknown> => ({
    kind: "conversation", conversation_id: p.conversation_id,
    title: first ? nm(first) : "Conversation", username: first?.username,
    user_id: first?.id, avatar: first?.avatar,
  });
  // Course Desk destinations: a post in the desk, or a tab of the desk page.
  const deskPostId = Number(p.post_id ?? postId ?? 0) || null;
  const deskPostDest = (): Record<string, unknown> => (deskPostId ? { kind: "post", post_id: deskPostId } : { kind: "none" });
  const deskTabDest = (tab: string): Record<string, unknown> => (p.slug ? { kind: "community", slug: String(p.slug), tab } : { kind: "none" });

  let title = "";
  let preview: string | null = null;
  let dest: Record<string, unknown> = { kind: "none" };

  switch (item.kind) {
    case "like": {
      const tc = item.target_count ?? 1;
      if (count === 1 && tc > 1) {
        title = `${who} liked ${tc} of your ${targetNouns(item, ctx)}`;
        dest = { kind: "posts_list", item_id: item.id };
      } else {
        title = `${who} liked your ${noun}`; dest = postDest();
      }
      break;
    }
    case "repost":
      title = `${who} reposted your post`; dest = postDest(); break;
    case "story_like":
      if (expired) {
        title = `This story has expired. ${people(count)} liked it.`;
        dest = { kind: "story_summary", item_id: item.id };
      } else {
        title = `${who} liked your story`; dest = { kind: "story", post_id: item.content_id };
      }
      break;
    case "story_reply":
      preview = p.preview || null;
      if (expired) {
        title = `Your story has expired. ${people(count)} replied.`;
        dest = { kind: "story_summary", item_id: item.id };
      } else {
        title = `${who} replied to your story`;
        dest = count === 1 ? convDest() : { kind: "chats" };
      }
      break;
    case "comment": {
      const n = item.event_count ?? 1;
      title = count === 1 && n > 1
        ? `${who} commented ${n} times on your ${noun}`
        : `${who} commented on your ${noun}`;
      preview = p.preview || null; dest = commentDest(); break;
    }
    case "reply": {
      const owner = post && post.ownerId !== ctx.meId ? ctx.owners.get(post.ownerId) : null;
      title = `${who} replied to your comment${owner ? ` on ${short(owner)}'s ${noun}` : ""}`;
      preview = p.preview || null; dest = commentDest(); break;
    }
    case "mention":
      title = p.where === "comment" ? `${who} mentioned you in a comment` : `${who} mentioned you in a ${noun}`;
      preview = p.preview || null;
      dest = p.where === "comment" ? commentDest() : postDest(); break;
    case "follow":
      if (count > 1) {
        title = `${people(count)} followed you`;
        preview = `${who} are now following you.`;
        dest = { kind: "followers" };
      } else {
        title = `${who} started following you`; dest = profileDest();
      }
      break;
    case "follow_back":
      if (count > 1) {
        title = `${people(count)} followed you back`;
        preview = `${who} are now following you.`;
        dest = { kind: "followers" };
      } else {
        title = `${who} followed you back`; dest = profileDest();
      }
      break;
    case "inquiry":
      title = `${who} asked about your listing`;
      preview = (p.message && String(p.message).trim()) || (post?.price ? `₦${post.price}` : null);
      dest = p.conversation_id ? convDest() : postDest(); break;
    case "post_new":
      title = noun === "listing" ? `${who} posted a new listing` : `${who} shared a new ${noun}`;
      dest = postDest(); break;
    case "milestone":
      if (p.metric === "followers") {
        title = `You now have ${Number(p.n).toLocaleString()} followers`; dest = { kind: "followers" };
      } else if (p.question) {
        title = `Your question just passed ${Number(p.n).toLocaleString()} upvotes`; dest = postDest();
      } else {
        title = `Your ${noun} just passed ${Number(p.n).toLocaleString()} likes`; dest = postDest();
      }
      break;
    case "community_request": {
      const where = p.community ? String(p.community) : "your community";
      title = count > 1 ? `${people(count)} asked to join ${where}` : `${who} asked to join ${where}`;
      dest = p.slug ? { kind: "community", slug: String(p.slug), tab: "about" } : { kind: "none" };
      break;
    }
    case "community_decision": {
      const where = p.community ? String(p.community) : "the community";
      title = p.approved ? `Your request to join ${where} was approved` : `Your request to join ${where} wasn't approved`;
      dest = p.approved && p.slug ? { kind: "community", slug: String(p.slug) } : { kind: "none" };
      break;
    }
    case "community_announcement": {
      const where = p.community ? String(p.community) : "your community";
      title = `New announcement in ${where}`;
      preview = p.title ? String(p.title) : null;
      dest = p.post_id ? { kind: "post", post_id: Number(p.post_id) } : { kind: "none" };
      break;
    }
    case "community_moderation": {
      const where = p.community ? String(p.community) : "the community";
      const msg: Record<string, string> = {
        post_removed: `A moderator removed your post in ${where}`,
        comment_removed: `A moderator removed your comment in ${where}`,
        removed: `You were removed from ${where}`,
        banned: `You were banned from ${where}`,
        muted: `You were muted in ${where}`,
      };
      title = msg[String(p.action)] ?? `Moderation update in ${where}`;
      preview = p.reason ? String(p.reason) : null;
      dest = p.slug && p.action !== "banned" && p.action !== "removed" ? { kind: "community", slug: String(p.slug) } : { kind: "none" };
      break;
    }
    case "session_live": {
      const where = p.community ? String(p.community) : "your community";
      title = `${where} started a live session`;
      preview = p.title ? String(p.title) : null;
      dest = p.code ? { kind: "session", code: String(p.code) } : { kind: "none" };
      break;
    }
    case "moment_live": case "moment_soon": case "moment_reveal": case "moment_ended":
    case "moment_answer": case "moment_challenge": case "moment_mod": {
      const where = p.community ? String(p.community) : "your community";
      const label = MOMENT_LABEL[String(p.type)] ?? "Moment";
      preview = p.title ? String(p.title) : null;
      dest = p.code ? { kind: "moment", code: String(p.code) } : { kind: "none" };
      if (item.kind === "moment_live") title = `${label} is live in ${where}`;
      else if (item.kind === "moment_soon") title = `${label} starts soon in ${where}`;
      else if (item.kind === "moment_reveal") title = `The reveal has begun in ${where}`;
      else if (item.kind === "moment_ended") title = p.type === "verdict" || p.type === "dept_war" ? `Results are in: ${label} in ${where}` : `${label} in ${where} has ended`;
      else if (item.kind === "moment_answer") title = "Your Hot Seat question was answered";
      else if (item.kind === "moment_challenge") title = `${where} challenged your community`;
      else {
        title = `A moderator ${p.action === "cancelled" ? "cancelled" : "ended"} your ${label}`;
        if (p.reason) preview = String(p.reason);
      }
      break;
    }

    // ── Course Desks ─────────────────────────────────────────────────────────
    case "course_announcement": {
      const where = p.community ? String(p.community) : "your Course Desk";
      title = p.important ? `Important announcement in ${where}` : `New announcement in ${where}`;
      preview = p.title ? String(p.title) : null;
      dest = deskPostDest();
      break;
    }
    case "course_question": {
      const where = p.community ? String(p.community) : "your Course Desk";
      const n = item.event_count ?? 1;
      if (n > 1) {
        title = `${n} new questions in ${where}`;
        dest = deskTabDest("posts");
      } else {
        title = `${who} asked a question in ${where}`;
        dest = deskPostDest();
      }
      preview = p.title ? String(p.title) : null;
      break;
    }
    case "course_answer": {
      const n = item.event_count ?? 1;
      title = count === 1 && n > 1 ? `${who} answered your question ${n} times` : `${who} answered your question`;
      preview = p.preview || null;
      dest = deskPostId_comment();
      break;
    }
    case "course_accepted":
      title = "Your answer was accepted";
      preview = p.title ? String(p.title) : null;
      dest = deskPostId_comment();
      break;
    case "course_reply":
      title = `${who} replied to your answer`;
      preview = p.preview || null;
      dest = deskPostId_comment();
      break;
    case "course_material": {
      const where = p.community ? String(p.community) : "your Course Desk";
      const n = item.event_count ?? 1;
      title = n > 1 ? `${n} new materials in ${where}` : `${who} shared new material in ${where}`;
      preview = p.title ? String(p.title) : null;
      dest = deskTabDest("materials");
      break;
    }
    case "course_material_update": {
      const where = p.community ? String(p.community) : "your Course Desk";
      title = `${who} updated a material in ${where}`;
      preview = p.title ? `${String(p.title)}${p.version ? ` · version ${Number(p.version)}` : ""}` : null;
      dest = deskTabDest("materials");
      break;
    }
    case "course_event": {
      const where = p.community ? String(p.community) : "your Course Desk";
      const n = item.event_count ?? 1;
      const label = eventLabel(p.event_kind);
      title = n > 1 ? `${n} new events in ${where}` : `New ${label.toLowerCase()} in ${where}`;
      preview = n > 1 ? null : [p.title ? String(p.title) : "", when(p.starts_at)].filter(Boolean).join(" · ") || null;
      dest = deskTabDest("overview");
      break;
    }
    case "course_event_change": {
      const where = p.community ? String(p.community) : "your Course Desk";
      const label = eventLabel(p.event_kind);
      const name = p.title ? String(p.title) : "";
      if (p.change === "cancelled") {
        title = `${label} cancelled in ${where}`;
        preview = [name, p.reason ? String(p.reason) : ""].filter(Boolean).join(" · ") || null;
      } else if (p.change === "rescheduled") {
        title = `${label} moved in ${where}`;
        const w = when(p.starts_at);
        preview = [name, w ? `now ${w}` : ""].filter(Boolean).join(" · ") || null;
      } else {
        title = `${label} updated in ${where}`;
        preview = [name, when(p.starts_at)].filter(Boolean).join(" · ") || null;
      }
      dest = deskTabDest("overview");
      break;
    }
    case "course_deadline": {
      const name = p.title ? short(String(p.title), 60) : eventLabel(p.event_kind);
      const l = lead(Number(p.offset) || 60);
      title = p.event_kind === "deadline" ? `${name} is due in ${l}` : `${name} starts in ${l}`;
      preview = [when(p.starts_at), p.venue ? String(p.venue) : ""].filter(Boolean).join(" · ") || null;
      dest = deskTabDest("overview");
      break;
    }

    // ── Discoveries: the whole sentence is the title, and it states only what was declared ──
    case "discovery": {
      if (p.target === "opportunity") {
        title = `${short(String(p.title ?? "Opportunity"), 80)}. ${String(p.reason ?? "")}`.trim();
        dest = { kind: "discoveries" };
      } else {
        const name = short(String(p.name ?? "Someone"));
        const list = Array.isArray(p.items) ? p.items.map(String).join(", ") : "";
        const line: Record<string, string> = {
          teaches_what_you_learn: `${name} says they can help with ${list}. Someone to learn from.`,
          offers_what_you_seek: `${name} offers ${list}, which fits what you're looking for.`,
          shares_skill: `${name} also lists ${list}.`,
          shares_interest: `${name} also lists an interest in ${list}.`,
        };
        title = line[String(p.code)] ?? `${name} is on Discoveries`;
        dest = profileDest();
      }
      break;
    }

    case "system":
      title = p.title || "Anaija"; preview = p.body || null; break;
    default:
      title = "New activity";
  }

  const storyGone = String(item.kind).startsWith("story") && expired;
  const quote = !!preview && (QUOTED.has(item.kind) || (item.kind === "inquiry" && !!String(p.message ?? "").trim()));
  const showThumb = !(storyGone || item.kind === "follow" || item.kind === "follow_back");
  const thumb = showThumb ? (post?.thumb ?? null) : null;
  // Where the thumbnail itself leads: the content, independent of the row's own destination.
  const content: Record<string, unknown> | null = !thumb || !postId ? null
    : noun === "story" ? { kind: "story", post_id: postId }
    : postDest();
  return {
    title, preview, quote, destination: dest, noun,
    thumb, thumbCount: thumb ? (post?.mediaCount ?? 1) : 0, content,
    key: `${item.kind}${count > 1 ? ".many" : ""}`,
  };

  // An answer or reply on a desk question opens the post at that comment.
  function deskPostId_comment(): Record<string, unknown> {
    return deskPostId ? { kind: "comment", post_id: deskPostId, comment_id: item.last_comment_id } : { kind: "none" };
  }
}
