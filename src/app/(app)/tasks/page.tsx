import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Badge, Card, Empty, Flash, Note, PageHeader } from "@/components/ui";
import { requireModule } from "@/lib/auth";
import { date, dateTime, todayIST } from "@/lib/format";
import { workLines, type Inbox, type WorkLine } from "@/lib/inbox";
import { ROLE_LABELS, type Role } from "@/lib/roles";
import { cancelTask, finishTask, giveTask } from "@/lib/task-actions";

export const metadata = { title: "Notifications & Tasks" };

/** Tasks given to this person, and what waits for their role. Open to everybody who can sign in. */
export default async function TasksPage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("overview");
  const { data, error } = await supabase.rpc("my_inbox");
  const inbox = data as Inbox | null;
  if (!inbox) {
    return (
      <>
        <PageHeader title="Notifications & Tasks" />
        <Note>The tasks could not be loaded. The database change of 30 Dec may not be applied yet.{error ? ` (${error.message})` : ""}</Note>
      </>
    );
  }
  const people = inbox.can_give ? (((await supabase.rpc("task_people")).data ?? []) as { id: string; name: string; role: Role }[]) : [];
  // Seen by opening this page too.
  if (inbox.tasks.some((t) => t.new) || inbox.done.some((d) => d.new)) await supabase.rpc("tasks_seen");
  const today = todayIST();
  const due = (d: string | null) => d && <Badge tone={d < today ? "red" : d === today ? "amber" : "slate"}>{d < today ? `Late: ${date(d)}` : d === today ? "Today" : `By ${date(d)}`}</Badge>;
  const work = workLines(inbox, profile, true);
  const team = workLines(inbox, profile, false);
  const lines = (list: WorkLine[], who: boolean) => (
    <ul className="divide-y divide-line">
      {list.map((w) => (
        <li key={w.key}>
          <Link href={w.href} className="flex items-center gap-3 px-5 py-3 text-[14px] text-ink hover:bg-canvas">
            <span className="flex-1">
              <b>{w.text}</b>
              <span className="block text-[12px] text-muted">
                {who ? `${w.who} · ` : ""}
                {w.oldest ? `oldest from ${date(w.oldest)}` : ""}
              </span>
            </span>
            <ChevronRight className="size-4 text-muted" />
          </Link>
        </li>
      ))}
    </ul>
  );

  return (
    <>
      <PageHeader title="Notifications & Tasks" description="What is yours to do now. Pending work goes away by itself once it is done." crumbs={[{ label: "Dashboard", href: "/" }]} />
      <Flash error={sp.error} notice={sp.notice} />
      <div className="grid items-start gap-6 xl:grid-cols-2">
        <div className="space-y-6">
          <Card tone="#c08a24" title={`My tasks (${inbox.tasks.length})`}>
            {inbox.tasks.length ? (
              <ul className="divide-y divide-line">
                {inbox.tasks.map((t) => (
                  <li key={t.id} className="space-y-2 px-5 py-4">
                    <div className="flex flex-wrap items-center gap-2 text-[14px] text-ink">
                      <b className="break-words">{t.title}</b>
                      {t.new && <Badge tone="red">New</Badge>}
                      {due(t.due_on)}
                    </div>
                    {t.note && <p className="text-[13px] break-words whitespace-pre-line text-ink">{t.note}</p>}
                    <p className="text-[12px] text-muted">
                      From {t.by} · {dateTime(t.created_at)}
                    </p>
                    <form action={finishTask} className="flex gap-2">
                      <input type="hidden" name="id" value={t.id} />
                      <input name="note" className="input" maxLength={1000} placeholder="Remark (optional)" aria-label="Remark" />
                      <button className="btn-primary shrink-0">Done</button>
                    </form>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No task has been given to you.</Empty>
            )}
          </Card>
          <Card title="Waiting for me">{work.length ? lines(work, false) : <Empty>Nothing is waiting for you.</Empty>}</Card>
          {team.length > 0 && <Card title="Waiting with the team">{lines(team, true)}</Card>}
        </div>
        <div className="space-y-6">
          {inbox.can_give && (
            <Card tone="#1f6b32" title="Give a task">
              <form action={giveTask} className="grid gap-4 p-5 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="assigned_to">Person *</label>
                  <select id="assigned_to" name="assigned_to" className="input" required defaultValue="">
                    <option value="">Choose the person</option>
                    {people.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {ROLE_LABELS[p.role]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="due_on">To be done by</label>
                  <input id="due_on" name="due_on" type="date" min={today} className="input" />
                </div>
                <div className="sm:col-span-2">
                  <label className="label" htmlFor="title">Task *</label>
                  <input id="title" name="title" className="input" required maxLength={200} placeholder="e.g. Check the moisture of dryer 2" />
                </div>
                <div className="sm:col-span-2">
                  <label className="label" htmlFor="note">Details</label>
                  <textarea id="note" name="note" className="input" rows={2} maxLength={1000} />
                </div>
                <div className="sm:col-span-2">
                  <button className="btn-primary">Give task</button>
                </div>
              </form>
            </Card>
          )}
          {(inbox.can_give || inbox.given.length > 0) && (
            <Card title={`Tasks given, not done yet (${inbox.given.length})`}>
              {inbox.given.length ? (
                <ul className="divide-y divide-line">
                  {inbox.given.map((t) => (
                    <li key={t.id} className="flex items-start gap-3 px-5 py-3">
                      <div className="min-w-0 flex-1 text-[14px] text-ink">
                        <b className="break-words">{t.title}</b> {due(t.due_on)}
                        <p className="text-[12px] text-muted">
                          To {t.to} · from {t.by} · {t.seen ? "seen" : "not seen yet"}
                        </p>
                      </div>
                      {t.can_cancel && (
                        <form action={cancelTask}>
                          <input type="hidden" name="id" value={t.id} />
                          <button className="btn-secondary">Cancel</button>
                        </form>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>No open task.</Empty>
              )}
            </Card>
          )}
          {inbox.done.length > 0 && (
            <Card title="Done in the last 14 days">
              <ul className="divide-y divide-line">
                {inbox.done.map((d) => (
                  <li key={d.id} className="px-5 py-3 text-[14px] text-ink">
                    <b className="break-words">{d.title}</b> {d.new && <Badge tone="green">New</Badge>}
                    <p className="text-[12px] break-words text-muted">
                      {d.by} · {dateTime(d.done_at)}
                      {d.done_note ? ` · ${d.done_note}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
