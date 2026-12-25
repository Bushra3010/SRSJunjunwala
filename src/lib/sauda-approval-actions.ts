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
  back(page(fd), { notice: `RST ${str(fd, "rst")} approved. It goes to QC next.` });
}

export async function returnSauda(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("return_ticket_sauda", { p_ticket: str(fd, "ticket_id"), p_reason: str(fd, "reason") });
  if (error) back(page(fd), { error });
  refresh();
  back(page(fd), { notice: `RST ${str(fd, "rst")} sent back to Assign sauda.` });
}
