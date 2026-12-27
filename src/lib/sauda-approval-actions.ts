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

/** Several trucks at once; each "ticket:sauda" as it was on the screen. */
export async function approveSaudas(fd: FormData) {
  const items = fd.getAll("pick").map((p) => String(p).split(":")).map(([ticket, line]) => ({ ticket, line }));
  if (!items.length) back(PAGES[0], { error: "Tick at least one truck" });
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("approve_ticket_saudas", { p_items: items });
  if (error) back(PAGES[0], { error });
  refresh();
  const rows = (data ?? []) as { rst: number | null; error: string | null }[];
  const failed = rows.filter((r) => r.error);
  const ok = rows.length - failed.length;
  back(PAGES[0], {
    notice: ok ? `${ok} ${ok === 1 ? "truck" : "trucks"} approved.` : undefined,
    error: failed.length ? `Not approved: ${failed.slice(0, 5).map((r) => `RST ${r.rst ?? "?"}: ${r.error}`).join(" ")}${failed.length > 5 ? ` And ${failed.length - 5} more.` : ""}` : undefined,
  });
}

/** The accountant puts the right PO / SO on the truck; that approves it as well. */
export async function changeSauda(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("change_ticket_sauda", { p_ticket: str(fd, "ticket_id"), p_kind: str(fd, "kind") === "so" ? "so" : "po", p_line: str(fd, "line_id") });
  if (error) back(page(fd), { error });
  refresh();
  back(page(fd), { notice: `RST ${str(fd, "rst")}: sauda corrected and approved.` });
}
