import { OrdersView } from "@/components/orders-view";
import { SalesSaudaSummary } from "@/components/sauda-summary";
import { requireModule } from "@/lib/auth";

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { supabase } = await requireModule("sales-orders");
  return (
    <>
      <OrdersView kind="sales" sp={sp} />
      {!sp.id && (
        <div className="mt-6">
          <SalesSaudaSummary supabase={supabase} />
        </div>
      )}
    </>
  );
}
