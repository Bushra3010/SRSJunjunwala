"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { back, str } from "@/lib/actions";

const PAGES = ["/accounts/sauda-approval", "/weighbridge/assign"];
const page = (fd: FormData) => PAGES.find((p) => p === str(fd, "back")) ?? PAGES[0];

function refresh() {
  for (const p of [...PAGES, "/weighbridge", "/qc", "/purchase-qc", "/sales-qc"]) revalidatePath(p);
}

export async function approveSauda(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("approve_ticket_sauda", { p_ticket: str(fd, "ticket_id"), p_line: str(fd, "line_id") });
  if (error) back(page(fd), { error });
  refresh();
  back(page(fd), { notice: `RST ${str(fd, "rst")} approved.` });
}

/** The accountant puts the right PO / SO on the truck; that approves it as well. */
export async function changeSauda(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("change_ticket_sauda", { p_ticket: str(fd, "ticket_id"), p_kind: str(fd, "kind") === "so" ? "so" : "po", p_line: str(fd, "line_id") });
  if (error) back(page(fd), { error });
  refresh();
  back(page(fd), { notice: `RST ${str(fd, "rst")}: sauda corrected and approved.` });
}
