import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { voiceStorage } from "@/lib/qc-voice";

async function load(id: string) {
  const session = await getSession();
  if (!session?.profile?.active) return { error: NextResponse.json({ error: "Sign in" }, { status: 401 }) };
  if (!/^[0-9a-f-]{36}$/.test(id)) return { error: NextResponse.json({ error: "Not found" }, { status: 404 }) };
  // RLS: only people who may hear voice notes get the row.
  const { data } = await session.supabase.from("qc_voice_notes").select("id, storage_path, created_by").eq("id", id).maybeSingle();
  if (!data) return { error: NextResponse.json({ error: "Not found" }, { status: 404 }) };
  return { session, note: data as { id: string; storage_path: string; created_by: string } };
}

/** GET /api/qc/voice/:id — plays the note (redirects to a short-lived signed link). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const r = await load((await params).id);
  if ("error" in r) return r.error;
  const storage = voiceStorage();
  if (!storage) return NextResponse.json({ error: "Voice notes are not set up on the server" }, { status: 503 });
  const { data, error } = await storage.createSignedUrl(r.note.storage_path, 600);
  if (error || !data) return NextResponse.json({ error: error?.message ?? "Not found" }, { status: 404 });
  return NextResponse.redirect(data.signedUrl, 302);
}

/** DELETE /api/qc/voice/:id — removes your own note (the admin may remove any). */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const r = await load((await params).id);
  if ("error" in r) return r.error;
  const { data, error } = await r.session.supabase.from("qc_voice_notes").delete().eq("id", r.note.id).select("id");
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  if (!data?.length) return NextResponse.json({ error: "You can only remove your own voice note" }, { status: 403 });
  await voiceStorage()?.remove([r.note.storage_path]);
  return NextResponse.json({ ok: true });
}
