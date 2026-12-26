"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { back, optStr, str } from "@/lib/actions";

export async function openSalesQc(fd: FormData) {
  const ticket = str(fd, "ticket_id");
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("start_qc_outbound", { p_ticket: ticket });
  if (error) back(`/sales-qc?q=${encodeURIComponent(str(fd, "q"))}`, { error });
  redirect(`/sales-qc?qc=${data}`);
}

/** Blank -> null, so an unrecorded reading stays unrecorded instead of becoming 0. */
const opt = z
  .string()
  .optional()
  .transform((v) => (v == null || v.trim() === "" ? null : Number(v)))
  .pipe(z.number().min(0).nullable());

const Entry = z.object({
  // Empty = not known yet; it is assigned later and the entry waits for it.
  so_line_id: z
    .string()
    .transform((v) => v || null)
    .pipe(z.guid().nullable()),
  bags: z.coerce.number().int().min(1, "Enter the number of bags"),
  bag_weight_kg: z.coerce.number().min(0.01, "Enter the weight of one bag"),
  loading_weight_kg: z.coerce.number().min(0, "Enter the loading weight"),
  moisture_pct: opt,
  broken_pct: opt,
  kett_value: opt,
  length_mm: opt,
});

export async function saveSalesQc(fd: FormData) {
  const id = str(fd, "id");
  const path = `/sales-qc?qc=${id}`;
  const intent = str(fd, "intent") === "draft" ? "draft" : "submit";

  const parsed = Entry.safeParse({
    so_line_id: str(fd, "so_line_id"),
    bags: str(fd, "bags") || 0,
    bag_weight_kg: str(fd, "bag_weight_kg") || 0,
    loading_weight_kg: str(fd, "loading_weight_kg") || 0,
    moisture_pct: str(fd, "moisture_pct"),
    broken_pct: str(fd, "broken_pct"),
    kett_value: str(fd, "kett_value"),
    length_mm: str(fd, "length_mm"),
  });
  if (!parsed.success) back(path, { error: parsed.error.issues[0]?.message ?? "Check the entry" });
  const e = parsed.data;

  const phone = (optStr(fd, "driver_phone") ?? "").replace(/\D/g, "");
  if (intent === "submit") {
    if (!phone) back(path, { error: "Enter the driver's number" });
    if (!/^(91)?[6-9]\d{9}$/.test(phone)) back(path, { error: "Driver's number must be a 10-digit Indian mobile" });
    if (!optStr(fd, "location_id")) back(path, { error: "Choose the loading point" });
  }

  const supabase = await createClient();
  const { data: line } = await supabase.from("qc_outbound_lines").select("variety_id").eq("qc_id", id).order("line_no").limit(1).maybeSingle();
  const { data: sauda } = e.so_line_id ? await supabase.from("so_lines").select("variety_id").eq("id", e.so_line_id).maybeSingle() : { data: null };
  const varietyId = sauda?.variety_id ?? optStr(fd, "variety_id") ?? line?.variety_id;
  if (!varietyId) back(path, { error: "Choose the sauda, or the variety being loaded" });

  const { error: hErr } = await supabase
    .from("qc_outbound")
    .update({
      location_id: optStr(fd, "location_id"),
      driver_name: optStr(fd, "driver_name"),
      driver_phone: phone || null,
      border: optStr(fd, "border"),
      loading_weight_kg: e.loading_weight_kg,
      notes: optStr(fd, "notes"),
    })
    .eq("id", id);
  if (hErr) back(path, { error: hErr });

  const { error: dErr } = await supabase.from("qc_outbound_lines").delete().eq("qc_id", id);
  if (dErr) back(path, { error: dErr });
  const { error: iErr } = await supabase.from("qc_outbound_lines").insert({
    qc_id: id,
    line_no: 1,
    variety_id: varietyId,
    so_line_id: e.so_line_id,
    bags: e.bags,
    bag_weight_kg: e.bag_weight_kg,
    moisture_pct: e.moisture_pct,
    broken_pct: e.broken_pct,
    kett_value: e.kett_value,
    length_mm: e.length_mm,
  });
  if (iErr) back(path, { error: iErr });

  if (intent === "submit") {
    const { error } = await supabase.rpc("submit_qc_outbound", { p_id: id });
    if (error) back(path, { error });
  }
  revalidatePath("/qc");
  revalidatePath("/sales-qc");
  back(path, {
    notice: intent === "submit" ? "Sales entry saved. Send the loading details to the mill group." : "Draft saved",
  });
}
