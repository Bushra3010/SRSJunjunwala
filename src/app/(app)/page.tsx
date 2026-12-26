import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";

/** Home. The weighbridge computer opens on the weighing screen; everyone else on the operations dashboard. */
export default async function HomePage({ searchParams }: { searchParams: Promise<{ denied?: string }> }) {
  const { denied } = await searchParams;
  const session = await getSession();
  const home = session?.profile?.role === "weighbridge_operator" && denied !== "weighbridge" ? "/weighbridge/capture" : "/dashboard";
  redirect(denied ? `${home}?denied=${encodeURIComponent(denied)}` : home);
}
