import { OrdersView } from "@/components/orders-view";
import { SaudaSummary } from "@/components/sauda-summary";
import { requireModule } from "@/lib/auth";

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { supabase } = await requireModule("purchase-orders");
  return (
    <>
      <OrdersView kind="purchase" sp={sp} />
      {/* The client's sauda sheet: open POs by variety, under the PO list (not on a single PO's page). */}
      {!sp.id && (
        <div className="mt-6">
          <SaudaSummary supabase={supabase} />
        </div>
      )}
    </>
  );
}
