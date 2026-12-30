import Link from "next/link";
import { Bell } from "lucide-react";
import { getSession } from "@/lib/auth";
import { inboxCount, type Inbox } from "@/lib/inbox";

/** The bell for the phone screens, which have no top bar: opens the task list. */
export async function InboxLink() {
  const session = await getSession();
  if (!session?.profile?.active) return null;
  const { data } = await session.supabase.rpc("my_inbox");
  if (!data) return null;
  const count = inboxCount(data as Inbox, session.profile);
  return (
    <Link href="/tasks" aria-label={`Notifications and tasks: ${count} pending`} className="relative grid size-9 shrink-0 place-items-center rounded-full border border-[#d7dde8] bg-white text-[#334155]">
      <Bell className="size-4" />
      {count > 0 && <span className="absolute -top-1 -right-1 grid min-w-4 place-items-center rounded-full bg-[#d10b0b] px-1 text-[10px] font-bold text-white">{count > 99 ? "99+" : count}</span>}
    </Link>
  );
}
