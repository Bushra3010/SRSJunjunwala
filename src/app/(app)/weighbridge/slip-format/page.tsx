import { redirect } from "next/navigation";
import { Flash, PageHeader } from "@/components/ui";
import { hasRole, requireModule } from "@/lib/auth";
import { TICKET_CAPTURERS } from "@/lib/roles";
import { slipParts } from "@/lib/slip-parts";
import { saveSlipFormat } from "../actions";
import { SlipFormatForm } from "./slip-format-form";

export const metadata = { title: "Slip format · Weighbridge" };

/** What the weighment slip prints, for every slip from now on. */
export default async function SlipFormatPage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const sp = await searchParams;
  const { supabase, profile } = await requireModule("weighbridge");
  if (!hasRole(profile, TICKET_CAPTURERS)) redirect("/weighbridge");
  const { data } = await supabase.from("weighment_slip_format").select("parts").maybeSingle();
  return (
    <>
      <PageHeader title="Slip format" description="Tick what the weighment slip should print. It applies to every slip, also when an old one is printed again." crumbs={[{ label: "Weighbridge", href: "/weighbridge" }]} />
      <Flash error={sp.error} notice={sp.notice} />
      <SlipFormatForm initial={slipParts(data?.parts)} action={saveSlipFormat} />
    </>
  );
}
