"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Bell, CheckCircle2, ChevronRight, ClipboardList, X } from "lucide-react";
import { date } from "@/lib/format";
import { inboxCount, workLines, type Inbox } from "@/lib/inbox";
import { markTasksSeen } from "@/lib/task-actions";
import type { Access } from "@/lib/roles";

/** "Notifications & Tasks" at the top of every screen: only what is this person's to do. */
export function InboxBell({ inbox, access }: { inbox: Inbox; access: Access }) {
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const known = useRef<Set<string> | null>(null);
  const pathname = usePathname();
  const work = workLines(inbox, access, true);
  const team = workLines(inbox, access, false);
  const doneNow = inbox.done.filter((d) => d.new);
  const count = inboxCount(inbox, access);
  const unseen = inbox.tasks.some((t) => t.new) || doneNow.length > 0;

  useEffect(() => setOpen(false), [pathname]);
  // A task that arrives while the screen is open is announced.
  useEffect(() => {
    const before = known.current;
    known.current = new Set([...inbox.tasks.map((t) => t.id), ...inbox.done.map((d) => `done:${d.id}`)]);
    if (!before) return;
    const task = inbox.tasks.find((t) => t.new && !before.has(t.id));
    const done = inbox.done.find((d) => d.new && !before.has(`done:${d.id}`));
    if (task) setToast(`New task from ${task.by}: ${task.title}`);
    else if (done) setToast(`${done.by} finished: ${done.title}`);
  }, [inbox]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 10000);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const row = "flex items-start gap-2.5 rounded-md px-2 py-2 text-[13px] text-ink hover:bg-canvas";
  const head = "px-2 pt-2 pb-1 text-[11px] font-bold tracking-wide text-muted uppercase";
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen(!open);
          setToast(null);
          if (!open && unseen) void markTasksSeen();
        }}
        aria-expanded={open}
        aria-label={`Notifications and tasks: ${count} pending`}
        className="relative flex h-9 items-center gap-2 rounded-md border border-[#e3d3a8] bg-white/70 px-2.5 text-[#1f6b32] hover:border-[#c08a24] hover:text-[#c08a24]"
      >
        <Bell className="size-4" />
        <span className="hidden text-xs font-bold lg:inline">Notifications &amp; Tasks</span>
        {count > 0 && (
          <span className={`absolute -top-1.5 -right-1.5 grid min-w-4 place-items-center rounded-full px-1 text-[10px] font-bold text-white ring-2 ring-[#fbf6e8] ${unseen ? "bg-[#d10b0b]" : "bg-[#8a5f0f]"}`}>
            {count > 99 ? "99+" : count}
          </span>
        )}
      </button>

      {open && (
        <div className="fixed inset-x-3 top-16 z-50 max-h-[75vh] overflow-y-auto rounded-lg border border-line bg-white p-2 shadow-xl sm:absolute sm:inset-x-auto sm:top-11 sm:right-0 sm:w-96">
          {inbox.tasks.length > 0 && <div className={head}>My tasks</div>}
          {inbox.tasks.map((t) => (
            <Link key={t.id} href="/tasks" className={row}>
              <ClipboardList className="mt-0.5 size-4 shrink-0 text-[#c08a24]" />
              <span className="min-w-0 flex-1">
                <b className="break-words">{t.title}</b>
                {t.new && <span className="ml-1.5 rounded bg-[#d10b0b] px-1.5 py-0.5 text-[10px] font-bold text-white">New</span>}
                <span className="block text-[11px] text-muted">
                  From {t.by}
                  {t.due_on ? ` · by ${date(t.due_on)}` : ""}
                </span>
              </span>
            </Link>
          ))}
          {work.length > 0 && <div className={head}>Waiting for me</div>}
          {work.map((w) => (
            <Link key={w.key} href={w.href} className={row}>
              <span className="mt-1.5 size-2 shrink-0 rounded-full bg-[#c08a24]" />
              <span className="flex-1 font-semibold">{w.text}</span>
              <ChevronRight className="mt-0.5 size-4 text-muted" />
            </Link>
          ))}
          {doneNow.length > 0 && <div className={head}>Just finished</div>}
          {doneNow.map((d) => (
            <Link key={d.id} href="/tasks" className={row}>
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[#0a8f44]" />
              <span className="min-w-0 flex-1 break-words">
                <b>{d.by}</b> finished: {d.title}
              </span>
            </Link>
          ))}
          {count === 0 && <p className="px-2 py-4 text-center text-[13px] text-muted">Nothing is pending for you.</p>}
          {team.length > 0 && <div className={head}>Waiting with the team</div>}
          {team.map((w) => (
            <Link key={w.key} href={w.href} className={row}>
              <span className="mt-1.5 size-2 shrink-0 rounded-full bg-gray-300" />
              <span className="flex-1">
                {w.text}
                <span className="block text-[11px] text-muted">{w.who}</span>
              </span>
            </Link>
          ))}
          <Link href="/tasks" className="mt-2 block rounded-md border-t border-line px-2 py-2.5 text-center text-[13px] font-bold text-accent hover:bg-canvas">
            {inbox.can_give ? "All tasks · give a task" : "All tasks"}
          </Link>
        </div>
      )}

      {toast && (
        <div role="status" className="fixed right-4 bottom-4 z-50 flex max-w-sm items-start gap-3 rounded-lg border border-[#c08a24] bg-white p-4 text-[13px] font-semibold text-ink shadow-xl">
          <Bell className="mt-0.5 size-4 shrink-0 text-[#c08a24]" />
          <Link href="/tasks" className="break-words">
            {toast}
          </Link>
          <button type="button" onClick={() => setToast(null)} aria-label="Close">
            <X className="size-4 text-muted" />
          </button>
        </div>
      )}
    </div>
  );
}
