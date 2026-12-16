"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { back, str } from "@/lib/actions";

const TICKS = ["unloaded", "freight_paid", "payment_received"] as const;
const LABEL: Record<(typeof TICKS)[number], string> = { unloaded: "Unloaded", freight_paid: "Freight paid", payment_received: "Payment received" };

/** Tick or untick one of the three boxes (Unloaded, Freight paid, Payment received). */
export async function toggleTrip(fd: FormData) {
  const id = str(fd, "id");
  const field = str(fd, "field") as (typeof TICKS)[number];
  const here = str(fd, "here") || "/transport";
  if (!TICKS.includes(field)) back(here, { error: "Unknown tick" });
  const on = str(fd, "value") === "true";
  const supabase = await createClient();
  const { error } = await supabase.rpc("update_transport_trip", { p_id: id, p: { [field]: on } });
  if (error) back(here, { error });
  revalidatePath("/transport");
  back(here, { notice: `${str(fd, "pid")}: ${LABEL[field]} ${on ? "ticked" : "unticked"}` });
}

/** Route, transporter, freight, estimated days, driver and notes of one trip. */
export async function saveTrip(fd: FormData) {
  const id = str(fd, "id");
  const here = str(fd, "here") || `/transport?id=${id}`;
  const p: Record<string, string> = {};
  for (const k of ["from_place", "to_place", "transporter", "freight_rate_per_qtl", "eta_days", "driver_name", "driver_phone", "notes", "unloaded_on"]) {
    if (fd.has(k)) p[k] = str(fd, k);
  }
  const supabase = await createClient();
  const { error } = await supabase.rpc("update_transport_trip", { p_id: id, p });
  if (error) back(here, { error });
  revalidatePath("/transport");
  back(here, { notice: `${str(fd, "pid")} saved` });
}
