"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { back, optNum, optStr, str } from "@/lib/actions";
import { istInput } from "@/lib/production";

const PATH = "/production/packing";

async function run(fn: string, args: Record<string, unknown>, notice: (data: unknown) => string): Promise<never> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc(fn, args);
  if (error) back(PATH, { error });
  revalidatePath("/production", "layout");
  back(PATH, { notice: notice(data) });
}

/** Typed in quintals, stored in kg. */
function kg(fd: FormData, key: string) {
  const n = optNum(fd, key);
  if (Number.isNaN(n)) back(PATH, { error: "Quantities must be numbers" });
  return n === null ? null : Math.round(n * 10000) / 100;
}

export async function saveTank(fd: FormData) {
  return run(
    "save_rice_tank",
    {
      p_id: optStr(fd, "id"),
      p_name: str(fd, "name"),
      p_capacity_kg: kg(fd, "capacity_q"),
      p_variety: optStr(fd, "variety_id"),
      p_grade: optStr(fd, "grade_id"),
      p_active: str(fd, "active") !== "0",
    },
    () => `${str(fd, "name")} saved`,
  );
}

export async function fillTank(fd: FormData) {
  return run(
    "fill_rice_tank",
    { p_tank: str(fd, "tank_id"), p_output: str(fd, "output_id"), p_qty_kg: kg(fd, "qty_q"), p_request: optStr(fd, "request_id") },
    () => `${str(fd, "batch_no")} put in the tank`,
  );
}

export async function packTank(fd: FormData) {
  const bagKg = optNum(fd, "bag_kg");
  const bags = optNum(fd, "bags");
  if (!bagKg || !bags || !Number.isInteger(bags)) back(PATH, { error: "Enter the bag weight and a whole number of bags" });
  return run(
    "pack_from_tank",
    { p_tank: str(fd, "tank_id"), p_bag_kg: bagKg, p_bags: bags, p_packed_at: istInput(str(fd, "packed_at")), p_note: optStr(fd, "note"), p_request: optStr(fd, "request_id") },
    (no) => `${no}: ${bags} bags of ${bagKg} kg packed`,
  );
}

/** The tank's real quantity; 0 = it is empty and ready for the next length. */
export async function countTank(fd: FormData) {
  const actual = kg(fd, "actual_q");
  if (actual === null) back(PATH, { error: "Enter the quantity in the tank, or 0 when it is empty" });
  return run("set_rice_tank_count", { p_tank: str(fd, "tank_id"), p_actual_kg: actual, p_reason: str(fd, "reason") }, () => `${str(fd, "name")}: quantity corrected`);
}

export async function cancelPacking(fd: FormData) {
  return run("cancel_packing", { p_id: str(fd, "id"), p_reason: str(fd, "reason") }, () => "Packing cancelled; the rice is back in the tank");
}

export async function cancelFill(fd: FormData) {
  return run("cancel_tank_fill", { p_id: str(fd, "id"), p_reason: str(fd, "reason") }, () => "Taken out of the tank");
}
