"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { back, str } from "@/lib/actions";

/** Item in or out of the store room. */
export async function storeEntry(fd: FormData) {
  const here = str(fd, "here") || "/stores?tab=entry";
  const item = str(fd, "item_id");
  if (!item) back(here, { error: "Choose the item" });
  const qty = Number(str(fd, "qty"));
  if (!(qty > 0)) back(here, { error: "Quantity must be more than 0" });
  const dir = str(fd, "direction") === "in" ? "in" : "out";
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("store_entry", {
    p_item: item,
    p_direction: dir,
    p_qty: qty,
    p_taken_by: str(fd, "taken_by"),
    p_note: str(fd, "note") || null,
  });
  if (error) back(here, { error });
  revalidatePath("/stores");
  back(`/stores?tab=entry&item=${item}`, { notice: `${data}: ${qty} ${dir === "in" ? "added to" : "taken out of"} the store` });
}

/** Add an item, or change its name / number / store / box. */
export async function storeSaveItem(fd: FormData) {
  const id = str(fd, "id");
  const here = id ? `/stores?tab=item&edit=${id}` : "/stores?tab=item";
  const p: Record<string, string> = {};
  for (const k of ["id", "item_name", "item_no", "store_no", "box_no", "min_qty", "qty"]) p[k] = str(fd, k);
  const supabase = await createClient();
  const { error } = await supabase.rpc("store_save_item", { p });
  if (error) back(here, { error });
  revalidatePath("/stores");
  back(id ? "/stores" : "/stores?tab=item", { notice: id ? "Item saved" : `${p.item_name.toUpperCase()} ${p.item_no.toUpperCase()} added` });
}

const HEAD: Record<string, string> = {
  itemno: "item_no", "item no": "item_no", "item number": "item_no", number: "item_no",
  store: "store_no", "store no": "store_no", "store number": "store_no",
  box: "box_no", "box no": "box_no", "box number": "box_no",
  qty: "qty", quantity: "qty",
  "item name": "item_name", itemname: "item_name", name: "item_name", item: "item_name",
};

/** Paste rows copied from the Google Sheet (ItemNo, Store, Box, Qty, Item Name). */
export async function storeImport(fd: FormData) {
  const text = str(fd, "rows");
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  if (!lines.length) back("/stores?tab=import", { error: "Paste the rows first" });
  const split = (l: string) => (l.includes("\t") ? l.split("\t") : l.split(",")).map((c) => c.trim());
  let cols = ["item_no", "store_no", "box_no", "qty", "item_name"];
  const first = split(lines[0]!).map((c) => HEAD[c.toLowerCase()] ?? "");
  if (first.filter(Boolean).length >= 2) {
    cols = first;
    lines.shift();
  }
  const rows = lines.map((l) => {
    const cells = split(l);
    const r: Record<string, string> = {};
    cols.forEach((k, i) => k && (r[k] = cells[i] ?? ""));
    return r;
  });
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("store_import", { p_rows: rows });
  if (error) back("/stores?tab=import", { error });
  revalidatePath("/stores");
  const d = data as { added: number; already_there: number; not_read: number };
  back("/stores", {
    notice: `${d.added} item(s) added${d.already_there ? `, ${d.already_there} already in the list` : ""}${d.not_read ? `, ${d.not_read} row(s) without item name or number skipped` : ""}`,
  });
}
