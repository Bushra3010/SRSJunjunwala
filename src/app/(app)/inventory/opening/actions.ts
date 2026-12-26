"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { back, optNum, optStr, str } from "@/lib/actions";

const page = (fd: FormData) => `/inventory/opening?kind=${str(fd, "kind") === "rice" ? "rice" : "paddy"}`;

function refresh() {
  revalidatePath("/inventory", "layout");
  revalidatePath("/production", "layout");
}

/** One quantity per variety, typed in quintals; empty rows are skipped. */
export async function addOpening(fd: FormData) {
  const path = page(fd);
  const lines: { variety_id: string; qty_kg: number; tank_id: string | null }[] = [];
  for (const id of fd.getAll("variety_id").map(String)) {
    const q = optNum(fd, `q_${id}`);
    if (q === null || q === 0) continue;
    if (Number.isNaN(q) || q < 0) back(path, { error: "Quantities must be numbers in quintals" });
    lines.push({ variety_id: id, qty_kg: Math.round(q * 10000) / 100, tank_id: optStr(fd, `tank_${id}`) });
  }
  if (!lines.length) back(path, { error: "Enter the quantity of at least one variety" });
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("add_opening_stock", {
    p_kind: str(fd, "kind"),
    p_location: optStr(fd, "location_id"),
    p_lines: lines,
    p_as_of: optStr(fd, "as_of"),
    p_note: optStr(fd, "note"),
    p_request: optStr(fd, "request_id"),
  });
  if (error) back(path, { error });
  refresh();
  back(path, { notice: `Opening stock saved for ${data} ${Number(data) === 1 ? "variety" : "varieties"}` });
}

export async function cancelOpening(fd: FormData) {
  const path = page(fd);
  const supabase = await createClient();
  const { error } = await supabase.rpc("cancel_opening_stock", { p_id: str(fd, "id"), p_reason: str(fd, "reason") });
  if (error) back(path, { error });
  refresh();
  back(path, { notice: `${str(fd, "lot_no")} cancelled` });
}
