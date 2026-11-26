import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { backendReady } from "@/lib/supabase/env";
import { canOpen, hasAnyRole, type NavKey, type Role } from "@/lib/roles";

export type Profile = {
  id: string;
  email: string | null;
  full_name: string;
  role: Role | null;
  extra_roles: Role[];
  hidden_modules: NavKey[];
  plant_id: string | null;
  active: boolean;
};

export const getSession = cache(async () => {
  // Without Supabase configured, send everyone to /login, which shows the setup notice.
  if (!backendReady()) redirect("/login");
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const res = await supabase
    .from("profiles")
    .select("id, email, full_name, role, extra_roles, hidden_modules, plant_id, active")
    .eq("id", user.id)
    .single<Profile>();
  let profile = res.data;
  // Before migration 27 is applied these columns don't exist yet: fall back to the main role only.
  if (res.error && /extra_roles|hidden_modules/.test(res.error.message)) {
    const old = await supabase.from("profiles").select("id, email, full_name, role, plant_id, active").eq("id", user.id).single();
    profile = old.data ? ({ ...old.data, extra_roles: [], hidden_modules: [] } as Profile) : null;
  }
  if (profile) profile = { ...profile, extra_roles: profile.extra_roles ?? [], hidden_modules: profile.hidden_modules ?? [] };
  return { supabase, user, profile: profile ?? null };
});

/** Use at the top of each module page. Redirects if the role cannot open the module. */
export async function requireModule(key: NavKey) {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!session.profile?.active || !canOpen(session.profile, key)) redirect("/?denied=" + key);
  return { ...session, profile: session.profile as Profile & { role: Role } };
}

/** True when the user's main role or one of their extra roles is in the list. */
export function hasRole(profile: Profile | null, roles: readonly Role[]) {
  return hasAnyRole(profile, roles);
}

export async function getPlantId(): Promise<string> {
  const session = await getSession();
  if (session?.profile?.plant_id) return session.profile.plant_id;
  const supabase = await createClient();
  const { data } = await supabase.from("plants").select("id").order("created_at").limit(1).single();
  if (!data) throw new Error("No plant configured");
  return data.id as string;
}
