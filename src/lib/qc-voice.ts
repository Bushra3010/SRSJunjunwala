import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const VOICE_BUCKET = "qc-voice";
export const VOICE_MAX_BYTES = 5 * 1024 * 1024;
export const VOICE_TYPES = ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/aac", "audio/wav", "audio/x-m4a"];

/** Storage client with the service key (server only). The caller checks the person's role first. */
export function voiceStorage() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }).storage.from(VOICE_BUCKET);
}

export function voiceExt(mime: string) {
  if (mime.includes("webm")) return "webm";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac")) return "m4a";
  if (mime.includes("mpeg")) return "mp3";
  if (mime.includes("wav")) return "wav";
  return "audio";
}

/** Voice notes on a QC entry, oldest first, for the VoiceNotes component. */
export async function loadVoiceNotes(supabase: SupabaseClient, qcId: string, meId: string) {
  const { data } = await supabase.from("qc_voice_notes").select("id, created_at, duration_s, created_by, by_name").eq("qc_id", qcId).order("created_at");
  return (data ?? []).map((n) => ({
    id: n.id as string,
    created_at: n.created_at as string,
    duration_s: n.duration_s == null ? null : Number(n.duration_s),
    by: n.created_by === meId ? "You" : ((n.by_name as string | null) ?? "QC"),
    mine: n.created_by === meId,
  }));
}
