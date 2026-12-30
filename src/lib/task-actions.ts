"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { back, optStr, str } from "@/lib/actions";

const PAGE = "/tasks";

export async function giveTask(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("give_task", { p_to: optStr(fd, "assigned_to"), p_title: str(fd, "title"), p_note: optStr(fd, "note"), p_due: optStr(fd, "due_on") });
  if (error) back(PAGE, { error });
  revalidatePath("/", "layout");
  back(PAGE, { notice: "Task given. It is on the person's screen now." });
}

export async function finishTask(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("finish_task", { p_id: str(fd, "id"), p_note: optStr(fd, "note") });
  if (error) back(PAGE, { error });
  revalidatePath("/", "layout");
  back(PAGE, { notice: "Task marked as done." });
}

export async function cancelTask(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("cancel_task", { p_id: str(fd, "id") });
  if (error) back(PAGE, { error });
  revalidatePath("/", "layout");
  back(PAGE, { notice: "Task cancelled." });
}

/** The list was opened: new tasks are no longer marked New. */
export async function markTasksSeen() {
  const supabase = await createClient();
  await supabase.rpc("tasks_seen");
}
