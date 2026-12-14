import type { SupabaseClient } from "../auth.ts";

export type UnitCheck = { id: number | null; error?: string };

/** Validates a client-sent academic_unit_id against the institution it will be saved under. Absent = no unit, no error. */
export async function academicUnit(supabase: SupabaseClient, institutionId: number | null, raw: unknown): Promise<UnitCheck> {
  if (raw === undefined || raw === null || raw === "") return { id: null };
  const id = typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : null;
  if (!id) return { id: null, error: "Invalid faculty or department." };
  if (!institutionId) return { id: null, error: "Add your campus to your profile first." };
  const { data, error } = await supabase.from("academic_units").select("id, institution_id, kind, is_active").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data || Number(data.institution_id) !== Number(institutionId) || data.is_active !== true || data.kind === "unit") {
    return { id: null, error: "That faculty or department isn't available for this campus." };
  }
  return { id };
}

/** The communities sync trigger rewrites the legacy faculty/department text from the unit. Never blocks the create. */
export async function linkUnit(supabase: SupabaseClient, communityId: number, unitId: number | null) {
  if (!unitId) return;
  const { error } = await supabase.from("communities").update({ academic_unit_id: unitId }).eq("id", communityId);
  if (error) console.error("community academic link failed", communityId, unitId, error.message);
}
