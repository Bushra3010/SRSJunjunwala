import { canOpen, type Access, type NavKey } from "@/lib/roles";

/** What my_inbox() returns: the signed-in user's tasks and what waits for their role. */
export type WorkItem = { key: string; mine: boolean; count: number; oldest: string | null };
export type MyTask = { id: string; title: string; note: string | null; due_on: string | null; created_at: string; by: string; new: boolean };
export type GivenTask = Omit<MyTask, "new"> & { to: string; seen: boolean; can_cancel: boolean };
export type DoneTask = { id: string; title: string; done_at: string; done_note: string | null; by: string; new: boolean };
export type Inbox = { can_give: boolean; work: WorkItem[]; tasks: MyTask[]; given: GivenTask[]; done: DoneTask[] };

type Kind = { nav: NavKey; href: string; one: string; many: string; who: string };
const WORK: Record<string, Kind> = {
  second_weight: { nav: "weighbridge", href: "/weighbridge/capture", one: "truck waiting for its second weight", many: "trucks waiting for their second weight", who: "Weighbridge" },
  assign_sauda: { nav: "weighbridge", href: "/weighbridge/assign", one: "truck without a PO or SO", many: "trucks without a PO or SO", who: "Weighbridge" },
  exceptions: { nav: "weighbridge", href: "/weighbridge?tab=exceptions", one: "weighbridge exception to resolve", many: "weighbridge exceptions to resolve", who: "QC head" },
  purchase_qc: { nav: "qc", href: "/purchase-qc", one: "truck waiting for purchase QC", many: "trucks waiting for purchase QC", who: "QC unloading" },
  sales_qc: { nav: "qc", href: "/sales-qc", one: "truck waiting for sales QC", many: "trucks waiting for sales QC", who: "QC loading" },
  sauda_approval: { nav: "accounts", href: "/accounts/sauda-approval", one: "sauda to approve", many: "saudas to approve", who: "Accountant" },
  qc_review: { nav: "qc", href: "/qc", one: "QC entry to check and post", many: "QC entries to check and post", who: "QC head" },
  slips_draft: { nav: "purchase-slips", href: "/purchase-slips", one: "purchase slip to finalise", many: "purchase slips to finalise", who: "Accountant" },
  slips_pay: { nav: "purchase-slips", href: "/purchase-slips", one: "purchase slip to pay", many: "purchase slips to pay", who: "Accountant" },
  transport_overdue: { nav: "transport", href: "/transport?tab=overdue", one: "dispatched truck past its expected date", many: "dispatched trucks past their expected date", who: "Commercial" },
  faults: { nav: "processing", href: "/production/faults", one: "machine fault open", many: "machine faults open", who: "Production" },
  outputs: { nav: "processing", href: "/production/outputs", one: "production output to approve", many: "production outputs to approve", who: "Production manager" },
  labour_confirm: { nav: "labour", href: "/labour", one: "labour entry to confirm", many: "labour entries to confirm", who: "Labour supervisor" },
  labour_approve: { nav: "labour", href: "/labour", one: "labour entry to approve", many: "labour entries to approve", who: "Management" },
};

export type WorkLine = { key: string; text: string; href: string; who: string; oldest: string | null };

const istDay = (at: string) => new Date(at).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** Lines to show, with links; modules this user cannot open are left out. */
export function workLines(inbox: Inbox, access: Access, mine: boolean): WorkLine[] {
  return inbox.work.flatMap((w) => {
    const k = WORK[w.key];
    if (!k || w.mine !== mine || !canOpen(access, k.nav)) return [];
    // The labour register shows one day: open it on the oldest day with work left.
    const href = w.key.startsWith("labour_") && w.oldest ? `${k.href}?date=${istDay(w.oldest)}` : k.href;
    return [{ key: w.key, text: `${w.count} ${w.count === 1 ? k.one : k.many}`, href, who: k.who, oldest: w.oldest }];
  });
}

/** The number on the bell: my tasks, my kinds of pending work, and tasks I gave that were just done. */
export const inboxCount = (inbox: Inbox, access: Access) => inbox.tasks.length + workLines(inbox, access, true).length + inbox.done.filter((d) => d.new).length;
