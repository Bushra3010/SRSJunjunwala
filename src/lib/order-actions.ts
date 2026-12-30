"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getPlantId } from "@/lib/auth";
import { back, optStr, str } from "@/lib/actions";
import { NEW_PARTY } from "@/lib/new-party";

const Line = z.object({
  variety_id: z.guid({ error: "choose a variety" }),
  ordered_kg: z.coerce.number().positive({ error: "quantity must be more than 0" }),
  rate_per_qtl: z
    .union([z.literal(""), z.coerce.number().min(0)])
    .transform((v) => (v === "" ? null : v)),
  // Booked as vehicles ("3 trali"): the database sets ordered_kg = count x kg_per_vehicle.
  vehicle_type: z.enum(["pickup", "trali", "trala", "truck"], { error: "choose the vehicle" }).optional(),
  vehicle_count: z.coerce.number().int({ error: "vehicles must be a whole number" }).positive({ error: "number of vehicles must be more than 0" }).optional(),
  kg_per_vehicle: z.coerce.number().positive({ error: "the estimate per vehicle must be more than 0" }).optional(),
});

/**
 * A party typed in on the order form. The same name already in the list (case and spaces
 * ignored) is reused, not added twice; a supplier who now also buys from us (or the other
 * way round) becomes "both".
 */
async function newPartyId(supabase: Awaited<ReturnType<typeof createClient>>, kind: "purchase" | "sales", fd: FormData, page: string): Promise<string> {
  const name = str(fd, "new_party_name").replace(/\s+/g, " ");
  if (!name) back(page, { error: `Type the new ${kind === "purchase" ? "party" : "customer"}'s name` });
  if (name.length > 120) back(page, { error: "The name is too long" });
  const want = kind === "purchase" ? "supplier" : "customer";
  // ilike without wildcards = case-insensitive equality; escape the wildcard characters.
  const { data: found } = await supabase
    .from("parties")
    .select("id, kind, name")
    .ilike("name", name.replace(/[\\%_]/g, (c) => `\\${c}`))
    .order("active", { ascending: false })
    .limit(1);
  const hit = found?.[0];
  if (hit) {
    if (hit.kind !== want && hit.kind !== "both") {
      const { error } = await supabase.from("parties").update({ kind: "both", active: true }).eq("id", hit.id);
      if (error) back(page, { error });
    }
    return hit.id as string;
  }
  const { data, error } = await supabase
    .from("parties")
    .insert({ name, kind: want, phone: optStr(fd, "new_party_phone"), gstin: optStr(fd, "new_party_gstin")?.toUpperCase() ?? null })
    .select("id")
    .single();
  if (error) back(page, { error });
  return data!.id as string;
}

const TERMS = ["for_place", "billing_name", "packing_kg", "cd_pct", "cd_days", "brokerage_pct", "moisture_max_pct", "daane_g", "kett", "grain_length_mm", "loading_from"] as const;

/** Sauda terms typed on a sales order; blank = not set. */
function saudaTerms(fd: FormData) {
  return Object.fromEntries(TERMS.map((k) => [k, optStr(fd, k)])) as Record<(typeof TERMS)[number], string | null>;
}

async function createOrder(kind: "purchase" | "sales", fd: FormData) {
  const base = kind === "purchase" ? "/purchase-orders" : "/sales-orders";
  // A purchase order may have no party yet (and no broker); it can be filled in later on the order.
  let partyId = str(fd, "party_id") || null;
  if (!partyId && kind === "sales") back(`${base}/new`, { error: "Choose a customer" });

  let raw: unknown;
  try {
    raw = JSON.parse(str(fd, "lines_json") || "[]");
  } catch {
    back(`${base}/new`, { error: "Could not read order lines" });
  }
  const parsed = z.array(Line).min(1).safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    back(`${base}/new`, { error: `Line ${Number(issue?.path[0] ?? 0) + 1}: ${issue?.message}` });
  }

  const supabase = await createClient();
  // A new party typed in on the form is added (or found) only once the lines are valid.
  if (partyId === NEW_PARTY) partyId = await newPartyId(supabase, kind, fd, `${base}/new`);
  const header =
    kind === "purchase"
      ? {
          plant_id: await getPlantId(),
          supplier_id: partyId,
          broker_id: optStr(fd, "broker_id"),
          order_date: optStr(fd, "order_date") ?? undefined,
          expected_by: optStr(fd, "due"),
          notes: optStr(fd, "notes"),
        }
      : {
          plant_id: await getPlantId(),
          customer_id: partyId,
          broker_id: optStr(fd, "broker_id"),
          order_date: optStr(fd, "order_date") ?? undefined,
          required_by: optStr(fd, "due"),
          notes: optStr(fd, "notes"),
          ...saudaTerms(fd),
        };

  const table = kind === "purchase" ? "purchase_orders" : "sales_orders";
  const { data: order, error } = await supabase.from(table).insert(header).select("id").single();
  if (error) back(`${base}/new`, { error });

  const fk = kind === "purchase" ? "po_id" : "so_id";
  const { error: lErr } = await supabase
    .from(kind === "purchase" ? "po_lines" : "so_lines")
    .insert(parsed.data!.map((l, i) => ({ ...l, [fk]: order.id, line_no: i + 1 })));
  if (lErr) {
    // Header without lines is useless; mark it cancelled so nothing is half-created.
    await supabase.from(table).update({ status: "cancelled", status_reason: "Line save failed" }).eq("id", order.id);
    back(`${base}/new`, { error: lErr });
  }
  revalidatePath(base);
  redirect(`${base}?id=${order.id}&notice=${encodeURIComponent("Order created")}`);
}

export async function createPurchaseOrder(fd: FormData) {
  return createOrder("purchase", fd);
}

export async function createSalesOrder(fd: FormData) {
  return createOrder("sales", fd);
}

export async function setOrderStatus(fd: FormData) {
  const kind = str(fd, "kind") === "sales" ? "sales" : "purchase";
  const id = str(fd, "id");
  const status = str(fd, "status");
  const reason = str(fd, "reason");
  const base = kind === "purchase" ? "/purchase-orders" : "/sales-orders";
  if (!["open", "closed", "cancelled"].includes(status)) back(`${base}?id=${id}`, { error: "Invalid status" });
  if (status !== "open" && !reason) back(`${base}?id=${id}`, { error: "A reason is required" });
  const supabase = await createClient();
  const { error } = await supabase
    .from(kind === "purchase" ? "purchase_orders" : "sales_orders")
    .update({ status, status_reason: reason || null })
    .eq("id", id);
  if (error) back(`${base}?id=${id}`, { error });
  revalidatePath(base);
  back(`${base}?id=${id}`, { notice: `Order ${status === "open" ? "reopened" : status}` });
}

/** Fill in or change the party / broker of an open purchase order (e.g. once the party is known). */
export async function setOrderParty(fd: FormData) {
  const id = str(fd, "id");
  const path = `/purchase-orders?id=${id}`;
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("purchase_orders")
    .update({ supplier_id: optStr(fd, "party_id"), broker_id: optStr(fd, "broker_id"), ...(fd.has("notes") ? { notes: optStr(fd, "notes") } : {}) })
    .eq("id", id)
    .eq("status", "open")
    .select("id");
  if (error) back(path, { error });
  if (!data?.length) back(path, { error: "Only an open purchase order can be changed, by commercial / management / admin" });
  revalidatePath("/purchase-orders");
  back(path, { notice: "Party, broker and remark saved. Trucks already at QC keep what the weighbridge set; change those on the weighbridge or the slip." });
}

/** Admin only: change a sales order after it is made (details, sauda terms and lines). */
export async function editSalesOrder(fd: FormData) {
  const id = str(fd, "id");
  const path = `/sales-orders/${id}/edit`;
  let raw: unknown;
  try {
    raw = JSON.parse(str(fd, "lines_json") || "[]");
  } catch {
    back(path, { error: "Could not read order lines" });
  }
  const parsed = z.array(Line.extend({ id: z.guid().optional() })).min(1).safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    back(path, { error: `Line ${Number(issue?.path[0] ?? 0) + 1}: ${issue?.message}` });
  }
  const supabase = await createClient();
  let customer = str(fd, "party_id");
  if (customer === NEW_PARTY) customer = await newPartyId(supabase, "sales", fd, path);
  const { error } = await supabase.rpc("edit_sales_order", {
    p_id: id,
    p: { customer_id: customer, broker_id: str(fd, "broker_id"), order_date: str(fd, "order_date"), required_by: str(fd, "due"), notes: str(fd, "notes"), ...saudaTerms(fd) },
    p_lines: parsed.data!.map((l) => ({ id: l.id, variety_id: l.variety_id, ordered_kg: l.ordered_kg, rate_per_qtl: l.rate_per_qtl })),
  });
  if (error) back(path, { error });
  revalidatePath("/sales-orders");
  redirect(`/sales-orders?id=${id}&notice=${encodeURIComponent("Sales order updated")}`);
}

/** Change an open purchase order: party, broker, dates, remark, quantities, vehicles and rates. */
export async function editPurchaseOrder(fd: FormData) {
  const id = str(fd, "id");
  const path = `/purchase-orders/${id}/edit`;
  let raw: unknown;
  try {
    raw = JSON.parse(str(fd, "lines_json") || "[]");
  } catch {
    back(path, { error: "Could not read order lines" });
  }
  const parsed = z.array(Line.extend({ id: z.guid().optional() })).min(1).safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    back(path, { error: `Line ${Number(issue?.path[0] ?? 0) + 1}: ${issue?.message}` });
  }
  const supabase = await createClient();
  let party = str(fd, "party_id");
  if (party === NEW_PARTY) party = await newPartyId(supabase, "purchase", fd, path);
  const { error } = await supabase.rpc("edit_purchase_order", {
    p_id: id,
    p: { supplier_id: party, broker_id: str(fd, "broker_id"), order_date: str(fd, "order_date"), expected_by: str(fd, "due"), notes: str(fd, "notes") },
    p_lines: parsed.data,
  });
  if (error) back(path, { error });
  revalidatePath("/purchase-orders");
  revalidatePath("/dashboard");
  redirect(`/purchase-orders?id=${id}&notice=${encodeURIComponent("Purchase order updated. Slips already made keep their rate.")}`);
}

/** A truck cut on the wrong PO: put it on another one. */
export async function moveTruckPo(fd: FormData) {
  const path = `/purchase-orders/${str(fd, "po_id")}/sauda`;
  const to = optStr(fd, "to_line");
  if (!to) back(path, { error: "Choose the correct PO" });
  const supabase = await createClient();
  const { error } = await supabase.rpc("move_truck_po", { p_ticket: str(fd, "ticket_id"), p_from: str(fd, "from_line"), p_to: to });
  if (error) back(path, { error });
  for (const p of ["/purchase-orders", "/purchase-slips", "/accounts/sauda-approval", "/weighbridge", "/dashboard"]) revalidatePath(p);
  back(path, { notice: `RST ${str(fd, "rst")} is moved to the other PO.` });
}
