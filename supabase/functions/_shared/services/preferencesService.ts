import type { SupabaseClient } from "../auth.ts";

export interface NotificationPreferences {
  push_enabled: boolean;
  likes: boolean;
  comments: boolean;
  follows: boolean;
  messages: boolean;
  hide_message_preview: boolean;
  /** Course Desks: announcements, materials, schedule changes. */
  course_updates: boolean;
  /** Course Desks: questions, answers, replies. */
  course_discussions: boolean;
  /** Course Desks: deadline and class reminders. */
  course_reminders: boolean;
  quiet_hours_enabled: boolean;
  quiet_hours_start: number | null;
  quiet_hours_end: number | null;
  timezone_offset_minutes: number;
}

const DEFAULTS: NotificationPreferences = {
  push_enabled: true,
  likes: true,
  comments: true,
  follows: true,
  messages: true,
  hide_message_preview: false,
  course_updates: true,
  course_discussions: true,
  course_reminders: true,
  quiet_hours_enabled: false,
  quiet_hours_start: null,
  quiet_hours_end: null,
  timezone_offset_minutes: 0,
};

// A user with no row yet gets full defaults (everything on) rather than
// being silently blocked — the table only needs a row once someone
// actually changes a setting.
export async function getPreferences(supabase: SupabaseClient, userId: number): Promise<NotificationPreferences> {
  const { data } = await supabase
    .from("notification_preferences")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (!data) return DEFAULTS;
  return { ...DEFAULTS, ...data };
}

export class PreferenceError extends Error {
  errors: Record<string, string>;
  constructor(errors: Record<string, string>) {
    super("Validation failed.");
    this.errors = errors;
  }
}

const BOOLEAN_KEYS = [
  "push_enabled", "likes", "comments", "follows", "messages", "hide_message_preview",
  "course_updates", "course_discussions", "course_reminders", "quiet_hours_enabled",
] as const;

/**
 * Only known settings pass, with their types checked. Anything else in the request body is ignored, so a client can never
 * write another user's row (user_id) or any column that is not a notification setting.
 */
export function cleanPatch(raw: unknown): Partial<NotificationPreferences> {
  const b: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  const errors: Record<string, string> = {};

  for (const k of BOOLEAN_KEYS) {
    if (b[k] === undefined) continue;
    if (typeof b[k] === "boolean") out[k] = b[k];
    else errors[k] = "Must be true or false.";
  }
  for (const k of ["quiet_hours_start", "quiet_hours_end"]) {
    const v = b[k];
    if (v === undefined) continue;
    if (v === null) out[k] = null;
    else if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23) out[k] = v;
    else errors[k] = "Must be an hour from 0 to 23.";
  }
  const tz = b.timezone_offset_minutes;
  if (tz !== undefined) {
    if (typeof tz === "number" && Number.isInteger(tz) && tz >= -840 && tz <= 840) out.timezone_offset_minutes = tz;
    else errors.timezone_offset_minutes = "Invalid time zone offset.";
  }

  if (Object.keys(errors).length) throw new PreferenceError(errors);
  return out as Partial<NotificationPreferences>;
}

export async function updatePreferences(supabase: SupabaseClient, userId: number, raw: unknown) {
  const patch = cleanPatch(raw);
  if (!Object.keys(patch).length) return;
  const { error } = await supabase.from("notification_preferences").upsert(
    { ...patch, user_id: userId, updated_at: new Date().toISOString() },
    { onConflict: "user_id" },
  );
  if (error) throw error;
}

// Maps a notifications.type value to the preference category that governs
// it. A type with no entry here (any future type you add) falls through
// as "always allowed" rather than being silently blocked by an unmapped
// key — a missing mapping should never be a silent notification blackhole.
const TYPE_TO_CATEGORY: Record<string, keyof NotificationPreferences> = {
  like: "likes",
  repost: "likes",
  comment: "comments",
  follow: "follows",
  message: "messages",
  course_updates: "course_updates",
  course_discussions: "course_discussions",
  course_reminders: "course_reminders",
};

function isWithinQuietHours(prefs: NotificationPreferences): boolean {
  if (!prefs.quiet_hours_enabled || prefs.quiet_hours_start == null || prefs.quiet_hours_end == null) {
    return false;
  }
  if (prefs.quiet_hours_start === prefs.quiet_hours_end) return false;

  const localMs = Date.now() + prefs.timezone_offset_minutes * 60_000;
  const localHour = new Date(localMs).getUTCHours();
  const { quiet_hours_start: start, quiet_hours_end: end } = prefs;

  // Same-day range (e.g. 1 -> 6) vs. a range crossing midnight (e.g. 22 -> 7).
  return start < end
    ? localHour >= start && localHour < end
    : localHour >= start || localHour < end;
}

// The single gate notifications-dispatch calls before sending any push.
// false = "don't push" — category muted, push disabled globally, or it's
// currently quiet hours for this user. The notifications row itself is
// never touched by this check, so it still shows up in-app regardless.
export async function shouldPush(
  supabase: SupabaseClient,
  userId: number,
  notificationType: string,
): Promise<boolean> {
  const prefs = await getPreferences(supabase, userId);
  if (!prefs.push_enabled) return false;

  const category = TYPE_TO_CATEGORY[notificationType];
  if (category && prefs[category] === false) return false;

  if (isWithinQuietHours(prefs)) return false;

  return true;
}
