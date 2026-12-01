"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Mic, Square, Trash2, Upload } from "lucide-react";

export type VoiceNote = { id: string; created_at: string; duration_s: number | null; by: string; mine: boolean };

const MAX_SECONDS = 180;
const when = (iso: string) =>
  new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** A type the browser can record: Chrome / Android give webm, iPhone Safari gives mp4. */
function pickType() {
  if (typeof MediaRecorder === "undefined") return null;
  for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return "";
}

/**
 * Voice notes on a purchase QC: record (up to 3 minutes), listen back, then save. Saved notes
 * play here and on the purchase slip. `canRecord` is false on the slip (listen only).
 */
export function VoiceNotes({ qcId, notes, canRecord, title = "Voice note" }: { qcId: string; notes: VoiceNote[]; canRecord: boolean; title?: string }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "recording" | "review" | "saving">("idle");
  const [secs, setSecs] = useState(0);
  const [clip, setClip] = useState<{ blob: Blob; url: string; secs: number } | null>(null);
  const [error, setError] = useState("");
  const rec = useRef<MediaRecorder | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const started = useRef(0);

  useEffect(
    () => () => {
      if (timer.current) clearInterval(timer.current);
      rec.current?.stream.getTracks().forEach((t) => t.stop());
    },
    [],
  );
  useEffect(() => () => (clip ? URL.revokeObjectURL(clip.url) : undefined), [clip]);

  const stop = () => {
    if (timer.current) clearInterval(timer.current);
    if (rec.current?.state === "recording") rec.current.stop();
  };

  const start = async () => {
    setError("");
    const type = pickType();
    if (type === null || !navigator.mediaDevices?.getUserMedia) {
      setError("This phone's browser cannot record audio. Open the ERP in Chrome or Safari.");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError("Microphone permission was refused. Allow the microphone for this site and try again.");
      return;
    }
    const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const parts: Blob[] = [];
    r.ondataavailable = (e) => e.data.size && parts.push(e.data);
    r.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(parts, { type: (r.mimeType || type || "audio/webm").split(";")[0] });
      const took = (Date.now() - started.current) / 1000;
      setClip({ blob, url: URL.createObjectURL(blob), secs: took });
      setState("review");
    };
    rec.current = r;
    started.current = Date.now();
    setSecs(0);
    r.start(1000);
    setState("recording");
    timer.current = setInterval(() => {
      const s = (Date.now() - started.current) / 1000;
      setSecs(s);
      if (s >= MAX_SECONDS) stop();
    }, 250);
  };

  const save = async () => {
    if (!clip) return;
    setState("saving");
    setError("");
    const fd = new FormData();
    fd.set("qc_id", qcId);
    fd.set("duration", String(clip.secs));
    fd.set("file", clip.blob, `note.${clip.blob.type.includes("mp4") ? "m4a" : "webm"}`);
    const res = await fetch("/api/qc/voice", { method: "POST", body: fd }).catch(() => null);
    const out = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok) {
      setError(out.error ?? "Could not save the voice note. Check the internet and try again.");
      setState("review");
      return;
    }
    setClip(null);
    setState("idle");
    router.refresh();
  };

  const remove = async (id: string) => {
    if (!confirm("Remove this voice note?")) return;
    const res = await fetch(`/api/qc/voice/${id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) setError(((res && (await res.json().catch(() => ({})))) as { error?: string })?.error ?? "Could not remove it.");
    else router.refresh();
  };

  return (
    <section className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
      <div>
        <p className="text-[15px] font-extrabold text-ink">{title}</p>
        {canRecord && <p className="text-[13px] text-[#475569]">Not sure about a deduction or claim? Record a note for the accountant.</p>}
      </div>

      {notes.length > 0 ? (
        <ul className="space-y-2">
          {notes.map((n) => (
            <li key={n.id} className="rounded-xl bg-[#f6f7fa] p-2">
              <p className="mb-1 flex items-center justify-between gap-2 text-[12px] font-semibold text-[#475569]">
                <span>
                  {n.by} · {when(n.created_at)}
                  {n.duration_s != null ? ` · ${mmss(Number(n.duration_s))}` : ""}
                </span>
                {n.mine && canRecord && (
                  <button type="button" onClick={() => remove(n.id)} className="text-[#a11a1a]" aria-label="Remove voice note">
                    <Trash2 className="size-4" />
                  </button>
                )}
              </p>
              <audio controls preload="none" src={`/api/qc/voice/${n.id}`} className="h-10 w-full" />
            </li>
          ))}
        </ul>
      ) : (
        !canRecord && <p className="text-[13px] text-muted">No voice note on this truck.</p>
      )}

      {canRecord && (
        <div className="space-y-2">
          {state === "idle" && (
            <button type="button" onClick={start} className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#13284b] text-[15px] font-extrabold text-white">
              <Mic className="size-5" /> Record voice note
            </button>
          )}
          {state === "recording" && (
            <button type="button" onClick={stop} className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#d10b0b] text-[15px] font-extrabold text-white">
              <Square className="size-5" /> Stop · {mmss(secs)} <span className="text-[12px] font-semibold opacity-80">(max {mmss(MAX_SECONDS)})</span>
            </button>
          )}
          {(state === "review" || state === "saving") && clip && (
            <div className="space-y-2 rounded-xl border-2 border-[#13284b] p-2">
              <p className="text-[12px] font-bold text-[#475569]">Listen, then save — {mmss(clip.secs)}</p>
              <audio controls src={clip.url} className="h-10 w-full" />
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={state === "saving"}
                  onClick={() => {
                    setClip(null);
                    setState("idle");
                  }}
                  className="min-h-11 rounded-xl border border-line text-[14px] font-bold"
                >
                  Discard
                </button>
                <button type="button" disabled={state === "saving"} onClick={save} className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-[#1f6b32] text-[14px] font-extrabold text-white">
                  <Upload className="size-4" /> {state === "saving" ? "Saving…" : "Save note"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {error && <p className="text-[13px] font-semibold text-[#a11a1a]">{error}</p>}
    </section>
  );
}
