import { redirect } from "next/navigation";
import { AppShell } from "@/components/sidebar";
import { SetupRequired } from "@/components/setup-required";
import { backendReady } from "@/lib/supabase/env";
import { getSession } from "@/lib/auth";
import { canOpen, ROLE_LABELS } from "@/lib/roles";
import type { Inbox } from "@/lib/inbox";
import { signOut } from "../login/actions";
import { todayIST, date } from "@/lib/format";

// Every screen shows live, per-user data.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  if (!backendReady()) return <SetupRequired />;
  const session = await getSession();
  if (!session) redirect("/login");
  const { profile, supabase } = session;

  if (!profile?.role || !profile.active) {
    return (
      <main className="mx-auto max-w-md px-4 py-20 text-center">
        <h1 className="text-xl font-semibold">Waiting for access</h1>
        <p className="mt-2 text-sm text-slate-600">
          Your account ({session.user.email}) has no role yet{profile && !profile.active ? " or has been deactivated" : ""}. Ask an
          administrator to assign one.
        </p>
        <form action={signOut} className="mt-6">
          <button className="btn-secondary">Sign out</button>
        </form>
      </main>
    );
  }

  const { data: plant } = profile.plant_id
    ? await supabase.from("plants").select("name").eq("id", profile.plant_id).single()
    : await supabase.from("plants").select("name").order("created_at").limit(1).single();

  const initials = (profile.full_name || profile.email || "?")
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]!.toUpperCase())
    .join("");

  const [{ data: inbox }, { data: transportOverdue }] = await Promise.all([
    supabase.rpc("my_inbox"),
    canOpen(profile, "transport") ? supabase.rpc("transport_overdue_count") : Promise.resolve({ data: 0 }),
  ]);

  return (
    <AppShell
      access={{ role: profile.role, extra_roles: profile.extra_roles, hidden_modules: profile.hidden_modules }}
      plantName={plant?.name ?? "Plant"}
      userName={profile.full_name || profile.email || ""}
      roleLabel={ROLE_LABELS[profile.role] + (profile.extra_roles.length ? ` +${profile.extra_roles.length}` : "")}
      initials={initials}
      inbox={(inbox as Inbox | null) ?? null}
      transportOverdue={Number(transportOverdue ?? 0)}
      today={date(todayIST())}
      signOut={signOut}
    >
      {children}
    </AppShell>
  );
}
