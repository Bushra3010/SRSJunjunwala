"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { back, optNum, optStr, str } from "@/lib/actions";

const day = (fd: FormData) => `/labour?date=${str(fd, "date")}`;
const refresh = () => {
  revalidatePath("/labour");
  revalidatePath("/labour/gangs");
};

/** Save one row of the daily register (gang, work, bags, remarks). "confirm" also confirms it. */
export async function saveEntry(fd: FormData) {
  const here = day(fd);
  const id = str(fd, "id");
  const bags = optNum(fd, "bags");
  if (bags === null || Number.isNaN(bags) || bags <= 0) back(here, { error: "Enter the number of bags" });
  const supabase = await createClient();
  const { error } = await supabase.rpc("labour_save_entry", {
    p_id: id,
    p: { gang_id: str(fd, "gang_id"), work_type_id: str(fd, "work_type_id"), bags, remarks: str(fd, "remarks") },
  });
  if (error) back(here, { error });
  if (str(fd, "intent") === "confirm") {
    const { error: cErr } = await supabase.rpc("labour_confirm", { p_ids: [id] });
    if (cErr) back(here, { error: cErr });
  }
  refresh();
  back(here, { notice: str(fd, "intent") === "confirm" ? "Saved and confirmed" : "Saved" });
}

/** Extra work not recorded anywhere else (transfers, stacking, packing …). */
export async function addExtraWork(fd: FormData) {
  const here = day(fd);
  const bags = optNum(fd, "bags");
  if (bags === null || Number.isNaN(bags) || bags <= 0) back(here, { error: "Enter the number of bags" });
  const supabase = await createClient();
  const { error } = await supabase.rpc("labour_save_entry", {
    p_id: null,
    p: {
      work_date: str(fd, "work_date") || str(fd, "date"),
      work_type_id: str(fd, "work_type_id"),
      gang_id: str(fd, "gang_id"),
      bags,
      from_place: str(fd, "from_place"),
      to_place: str(fd, "to_place"),
      remarks: str(fd, "remarks"),
    },
  });
  if (error) back(here, { error });
  refresh();
  back(here, { notice: "Work added" });
}

/** Give every pending entry of the day without a gang to one gang. */
export async function assignGangToAll(fd: FormData) {
  const here = day(fd);
  const gang = str(fd, "gang_id");
  if (!gang) back(here, { error: "Choose the gang" });
  const supabase = await createClient();
  const { data: rows } = await supabase.from("labour_entries").select("id").eq("work_date", str(fd, "date")).eq("status", "pending").is("gang_id", null);
  for (const r of rows ?? []) {
    const { error } = await supabase.rpc("labour_save_entry", { p_id: r.id, p: { gang_id: gang } });
    if (error) back(here, { error });
  }
  refresh();
  back(here, { notice: `${rows?.length ?? 0} entries given to the gang` });
}

/** Confirm every pending entry of the day that has its gang and work. */
export async function confirmReady(fd: FormData) {
  const here = day(fd);
  const supabase = await createClient();
  const { data: rows } = await supabase
    .from("labour_entries")
    .select("id")
    .eq("work_date", str(fd, "date"))
    .eq("status", "pending")
    .not("gang_id", "is", null)
    .not("work_type_id", "is", null);
  if (!rows?.length) back(here, { error: "No entry is ready: choose the gang and the work first" });
  const { data, error } = await supabase.rpc("labour_confirm", { p_ids: rows.map((r) => r.id) });
  if (error) back(here, { error });
  refresh();
  back(here, { notice: `${data} entries confirmed` });
}

export async function approveDay(fd: FormData) {
  const here = day(fd);
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("labour_approve_day", { p_date: str(fd, "date") });
  if (error) back(here, { error });
  refresh();
  back(here, { notice: `${data} entries approved and locked` });
}

export async function cancelEntry(fd: FormData) {
  const here = day(fd);
  const supabase = await createClient();
  const { error } = await supabase.rpc("labour_cancel_entry", { p_id: str(fd, "id"), p_reason: str(fd, "reason") });
  if (error) back(here, { error });
  refresh();
  back(here, { notice: "Entry cancelled" });
}

// ---------------------------------------------------------------------------
// Rate card
// ---------------------------------------------------------------------------
export async function setRate(fd: FormData) {
  const here = "/labour/rates";
  const rate = optNum(fd, "rate");
  if (rate === null || Number.isNaN(rate) || rate < 0) back(here, { error: "Enter the rate" });
  const supabase = await createClient();
  const { error } = await supabase.rpc("labour_set_rate", { p_work_type: str(fd, "id"), p_rate: rate, p_from: str(fd, "from") });
  if (error) back(here, { error });
  revalidatePath(here);
  refresh();
  back(here, { notice: `${str(fd, "name")}: ₹${rate} from ${str(fd, "from")}` });
}

export async function saveWorkType(fd: FormData) {
  const here = "/labour/rates";
  const id = str(fd, "id");
  const kgs = str(fd, "bag_kgs")
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number);
  if (kgs.some((n) => !Number.isFinite(n) || n <= 0)) back(here, { error: "Bag weights: numbers in kg, e.g. 50, 40" });
  const row = {
    name: str(fd, "name"),
    category: str(fd, "category") || "other",
    auto_rule: optStr(fd, "auto_rule"),
    bag_kgs: kgs,
    variety_match: optStr(fd, "variety_match"),
    active: fd.get("active") === "on",
  };
  if (!row.name) back(here, { error: "Name the work" });
  const supabase = await createClient();
  if (id) {
    const { data, error } = await supabase.from("labour_work_types").update(row).eq("id", id).select("id");
    if (error) back(here, { error });
    if (!data?.length) back(here, { error: "Only management / admin can change the rate card" });
  } else {
    const rate = optNum(fd, "rate");
    if (rate === null || Number.isNaN(rate) || rate < 0) back(here, { error: "Enter the rate for the new work" });
    const { data, error } = await supabase.from("labour_work_types").insert({ ...row, active: true, sort_order: 500 }).select("id").single();
    if (error) back(here, { error: error.code === "23505" ? "That work is already on the rate card" : error });
    const { error: rErr } = await supabase.rpc("labour_set_rate", { p_work_type: data.id, p_rate: rate, p_from: str(fd, "from") });
    if (rErr) back(here, { error: rErr });
  }
  revalidatePath(here);
  back(here, { notice: id ? "Saved" : `${row.name} added to the rate card` });
}

// ---------------------------------------------------------------------------
// Gangs and payments
// ---------------------------------------------------------------------------
export async function saveGang(fd: FormData) {
  const here = "/labour/gangs";
  const id = str(fd, "id");
  const row = { name: str(fd, "name"), head_name: optStr(fd, "head_name"), phone: optStr(fd, "phone"), active: id ? fd.get("active") === "on" : true };
  if (!row.name) back(here, { error: "Name the gang" });
  const supabase = await createClient();
  const { error } = id ? await supabase.from("labour_gangs").update(row).eq("id", id) : await supabase.from("labour_gangs").insert(row);
  if (error) back(here, { error: error.code === "23505" ? "A gang with that name already exists" : error });
  refresh();
  back(here, { notice: id ? "Gang saved" : `${row.name} added` });
}

export async function recordLabourPayment(fd: FormData) {
  const here = "/labour/gangs";
  const amount = optNum(fd, "amount");
  if (amount === null || Number.isNaN(amount) || amount <= 0) back(here, { error: "Enter the amount" });
  const supabase = await createClient();
  const { error } = await supabase.rpc("labour_record_payment", {
    p_gang: str(fd, "gang_id"),
    p_amount: amount,
    p_paid_on: str(fd, "paid_on"),
    p_mode: str(fd, "mode"),
    p_reference: optStr(fd, "reference"),
    p_from: optStr(fd, "period_from"),
    p_to: optStr(fd, "period_to"),
    p_remarks: optStr(fd, "remarks"),
  });
  if (error) back(here, { error });
  refresh();
  back(here, { notice: `Payment of ₹${amount.toLocaleString("en-IN")} recorded` });
}

export async function cancelLabourPayment(fd: FormData) {
  const here = "/labour/gangs";
  const supabase = await createClient();
  const { error } = await supabase.rpc("labour_cancel_payment", { p_id: str(fd, "id"), p_reason: str(fd, "reason") });
  if (error) back(here, { error });
  refresh();
  back(here, { notice: "Payment cancelled" });
}
