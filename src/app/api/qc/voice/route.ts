import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getSession } from "@/lib/auth";
import { hasAnyRole } from "@/lib/roles";
import { VOICE_MAX_BYTES, VOICE_TYPES, voiceExt, voiceStorage } from "@/lib/qc-voice";

const RECORDERS = ["admin", "qc_unloading", "qc_head"] as const;

/** POST /api/qc/voice — multipart: qc_id, file (audio), duration (seconds). Saves a voice note on a purchase QC. */
export async function POST(req: Request) {
  const session = await getSession();
  if (!session?.profile?.active || !hasAnyRole(session.profile, RECORDERS)) return NextResponse.json({ error: "Only QC can record voice notes" }, { status: 403 });
  const fd = await req.formData().catch(() => null);
  const qcId = String(fd?.get("qc_id") ?? "");
  const file = fd?.get("file");
  if (!/^[0-9a-f-]{36}$/.test(qcId) || !(file instanceof Blob)) return NextResponse.json({ error: "Send qc_id and the recording" }, { status: 400 });
  if (file.size === 0) return NextResponse.json({ error: "The recording is empty" }, { status: 400 });
  if (file.size > VOICE_MAX_BYTES) return NextResponse.json({ error: "The recording is too long (max 5 MB, about 5 minutes)" }, { status: 413 });
  const mime = (file.type || "audio/webm").split(";")[0]!.toLowerCase();
  if (!VOICE_TYPES.includes(mime)) return NextResponse.json({ error: `This audio type is not supported (${mime})` }, { status: 415 });

  const { supabase } = session;
  // The person must be able to see this QC entry (RLS) — and it must be a purchase QC.
  const { data: qc } = await supabase.from("qc_inbound").select("id").eq("id", qcId).maybeSingle();
  if (!qc) return NextResponse.json({ error: "QC entry not found" }, { status: 404 });

  const storage = voiceStorage();
  if (!storage) return NextResponse.json({ error: "Voice notes are not set up on the server (service key missing)" }, { status: 503 });
  const path = `${qcId}/${randomUUID()}.${voiceExt(mime)}`;
  const up = await storage.upload(path, file, { contentType: mime, upsert: false });
  if (up.error) return NextResponse.json({ error: `Upload failed: ${up.error.message}` }, { status: 502 });

  const duration = Number(fd?.get("duration"));
  const { data, error } = await supabase
    .from("qc_voice_notes")
    .insert({ qc_id: qcId, by_name: session.profile.full_name || session.profile.email, storage_path: path, mime_type: mime, size_bytes: file.size, duration_s: Number.isFinite(duration) && duration >= 0 ? Math.round(duration * 10) / 10 : null })
    .select("id, created_at, duration_s")
    .single();
  if (error) {
    await storage.remove([path]);
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  return NextResponse.json({ ok: true, note: data }, { status: 201 });
}
