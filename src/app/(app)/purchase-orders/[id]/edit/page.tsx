import { notFound, redirect } from "next/navigation";
import { hasRole, requireModule } from "@/lib/auth";
import { ORDER_EDITORS } from "@/lib/roles";
import { Card, Flash, PageHeader } from "@/components/ui";
import { OrderForm, type OrderInitial } from "@/components/order-form";
import { editPurchaseOrder } from "@/lib/order-actions";
import type { Variety } from "@/lib/types";

/** Change an open purchase order, so it need not be closed and made again. */
export default async function EditPurchaseOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string }> }) {
  const { supabase, profile } = await requireModule("purchase-orders");
  const { id } = await params;
  if (!hasRole(profile, ORDER_EDITORS)) redirect(`/purchase-orders?id=${id}`);
  const { error } = await searchParams;
  const [{ data: po }, { data: lines }, parties, brokers, varieties, vehicleSettings] = await Promise.all([
    supabase.from("purchase_orders").select("*").eq("id", id).maybeSingle(),
    supabase.from("po_lines").select("id, variety_id, ordered_kg, rate_per_qtl, vehicle_type, vehicle_count, kg_per_vehicle").eq("po_id", id).order("line_no"),
    supabase.from("parties").select("id, name").in("kind", ["supplier", "both"]).eq("active", true).order("name"),
    supabase.from("brokers").select("id, name").eq("active", true).order("name"),
    supabase.from("varieties").select("*").eq("active", true).order("name"),
    supabase.from("calc_settings").select("key, value").like("key", "vehicle_kg_%"),
  ]);
  if (!po) notFound();
  if (po.status !== "open") redirect(`/purchase-orders?id=${id}&error=${encodeURIComponent("Only an open purchase order can be changed")}`);
  const initial: OrderInitial = {
    id,
    party_id: po.supplier_id,
    broker_id: po.broker_id,
    order_date: po.order_date,
    due: po.expected_by,
    notes: po.notes,
    lines: (lines ?? []) as OrderInitial["lines"],
  };
  const vehicleKg = Object.fromEntries((vehicleSettings.data ?? []).map((r) => [r.key.replace("vehicle_kg_", ""), Number(r.value)]));
  return (
    <>
      <PageHeader
        title={`Edit ${po.po_no}`}
        description="Change the quantity, vehicles, rate, party or broker. The quantity cannot go below what trucks have already taken off. Slips already made keep their rate."
        crumbs={[{ label: "Purchase Orders", href: `/purchase-orders?id=${id}` }]}
      />
      <Flash error={error} />
      <Card className="max-w-4xl">
        <OrderForm kind="purchase" parties={parties.data ?? []} brokers={brokers.data ?? []} varieties={(varieties.data ?? []) as Variety[]} vehicleKg={vehicleKg} action={editPurchaseOrder} initial={initial} />
      </Card>
    </>
  );
}
