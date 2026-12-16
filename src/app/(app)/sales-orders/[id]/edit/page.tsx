import { notFound, redirect } from "next/navigation";
import { hasRole, requireModule } from "@/lib/auth";
import { Card, Flash, PageHeader } from "@/components/ui";
import { OrderForm, type OrderInitial } from "@/components/order-form";
import { editSalesOrder } from "@/lib/order-actions";
import type { Variety } from "@/lib/types";

/** Admin only: change a sales order after it is made. Lines with trucks against them keep their variety and cannot go below what is dispatched. */
export default async function EditSalesOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string }> }) {
  const { supabase, profile } = await requireModule("sales-orders");
  const { id } = await params;
  if (!hasRole(profile, ["admin"])) redirect(`/sales-orders?id=${id}&error=${encodeURIComponent("Only an admin can edit a sales order")}`);
  const { error } = await searchParams;
  const [{ data: so }, { data: lines }, parties, brokers, varieties] = await Promise.all([
    supabase.from("sales_orders").select("*").eq("id", id).maybeSingle(),
    supabase.from("so_lines").select("id, variety_id, ordered_kg, rate_per_qtl").eq("so_id", id).order("line_no"),
    supabase.from("parties").select("id, name").in("kind", ["customer", "both"]).eq("active", true).order("name"),
    supabase.from("brokers").select("id, name").eq("active", true).order("name"),
    supabase.from("varieties").select("*").eq("active", true).order("name"),
  ]);
  if (!so) notFound();
  const initial: OrderInitial = {
    id,
    party_id: so.customer_id,
    broker_id: so.broker_id,
    order_date: so.order_date,
    due: so.required_by,
    notes: so.notes,
    for_place: so.for_place,
    billing_name: so.billing_name,
    packing_kg: so.packing_kg,
    cd_pct: so.cd_pct,
    cd_days: so.cd_days,
    brokerage_pct: so.brokerage_pct,
    moisture_max_pct: so.moisture_max_pct,
    daane_g: so.daane_g,
    kett: so.kett,
    grain_length_mm: so.grain_length_mm,
    loading_from: so.loading_from,
    lines: (lines ?? []) as OrderInitial["lines"],
  };
  return (
    <>
      <PageHeader title={`Edit ${so.so_no}`} description="Admin only. Lines that already have trucks keep their variety and cannot go below what is dispatched." />
      <Flash error={error} />
      <Card className="max-w-4xl">
        <OrderForm kind="sales" parties={parties.data ?? []} brokers={brokers.data ?? []} varieties={(varieties.data ?? []) as Variety[]} action={editSalesOrder} initial={initial} />
      </Card>
    </>
  );
}
