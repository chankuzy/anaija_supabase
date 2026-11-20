/// <reference path="../_shared/deno-shim.d.ts" />
import { serviceClient, requireAuth, AuthError } from "../_shared/auth.ts";
import { json, handleCors } from "../_shared/response.ts";
import { PreferenceError, updatePreferences } from "../_shared/services/preferencesService.ts";

// Body: any subset of NotificationPreferences fields — this is a patch,
// not a full replace, so the client only sends what actually changed.
// Unknown fields are ignored; wrong types return 422.
Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;

  try {
    const supabase = serviceClient();
    const userId = await requireAuth(req, supabase);
    const body = await req.json().catch(() => ({}));

    await updatePreferences(supabase, userId, body);
    return json({ ok: true });
  } catch (err) {
    if (err instanceof AuthError) return json({ message: err.message }, err.status);
    if (err instanceof PreferenceError) return json({ message: err.message, errors: err.errors }, 422);
    console.error(err);
    return json({ message: "Something went wrong." }, 500);
  }
});
