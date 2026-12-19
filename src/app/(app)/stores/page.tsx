import Link from "next/link";
import { requireModule } from "@/lib/auth";
import { Badge, Card, Empty, Flash, PageHeader, Tabs } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { storeEntry, storeImport, storeSaveItem } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Store Room" };

type Item = { id: string; item_name: string; item_no: string; store_no: string | null; box_no: string | null; qty: number; min_qty: number | null; active: boolean };
type Entry = {
  id: string;
  entry_no: string;
  item_id: string;
  direction: "in" | "out" | "opening";
  qty: number;
  balance_after: number;
  taken_by: string | null;
  note: string | null;
  entered_by: string | null;
  entered_at: string;
};
type SP = { tab?: string; q?: string; name?: string; item?: string; edit?: string; dir?: string; error?: string; notice?: string };

const n = (v: number | null | undefined) => (v == null ? "—" : Number(v).toLocaleString("en-IN", { maximumFractionDigits: 2 }));
const place = (i: Item) => [i.store_no && `Store ${i.store_no}`, i.box_no && `Box ${i.box_no}`].filter(Boolean).join(" · ");
const label = (i: Item) => `${i.item_name} · ${i.item_no}${place(i) ? ` · ${place(i)}` : ""} (${n(i.qty)} in hand)`;
const low = (i: Item) => i.min_qty != null && Number(i.qty) <= Number(i.min_qty);

/** Store room: items with item no, store, box and quantity; every item in or out is logged with who took it. */
export default async function StoresPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const { supabase } = await requireModule("stores");
  const tab = ["stock", "entry", "log", "item", "import"].includes(sp.tab ?? "") ? sp.tab! : "stock";
  const qs = (o: Record<string, string | undefined>) => `/stores?${new URLSearchParams(Object.entries(o).filter(([, v]) => v) as [string, string][]).toString()}`;

  const { data: itemsRaw } = await supabase.from("store_items").select("*").order("item_name").order("item_no");
  const items = (itemsRaw ?? []) as Item[];
  const byId = new Map(items.map((i) => [i.id, i]));
  const names = [...new Set(items.map((i) => i.item_name))].sort();

  return (
    <>
      <PageHeader title="Store Room" description="Every item with its item number, store and box. Each item taken out or brought in is logged with who took it." />
      <Flash error={sp.error} notice={sp.notice} />
      <Tabs
        active={tab}
        tabs={[
          { key: "stock", label: `Stock (${items.length})`, href: "/stores" },
          { key: "entry", label: "In / Out entry", href: "/stores?tab=entry" },
          { key: "log", label: "Logged entries", href: "/stores?tab=log" },
          { key: "item", label: "Add item", href: "/stores?tab=item" },
          { key: "import", label: "Import from sheet", href: "/stores?tab=import" },
        ]}
      />
      {tab === "stock" && <Stock items={items} names={names} sp={sp} qs={qs} />}
      {tab === "entry" && <EntryForm items={items} sp={sp} recent={await recentEntries(supabase, sp.item)} byId={byId} />}
      {tab === "log" && <Log supabase={supabase} byId={byId} sp={sp} qs={qs} />}
      {tab === "item" && <ItemForm item={sp.edit ? byId.get(sp.edit) : undefined} names={names} />}
      {tab === "import" && <ImportForm />}
    </>
  );
}

function Stock({ items, names, sp, qs }: { items: Item[]; names: string[]; sp: SP; qs: (o: Record<string, string | undefined>) => string }) {
  const q = (sp.q ?? "").trim().toUpperCase();
  const list = items.filter(
    (i) => (!sp.name || i.item_name === sp.name) && (!q || [i.item_name, i.item_no, i.store_no, i.box_no].some((v) => (v ?? "").toUpperCase().includes(q))),
  );
  const lowCount = items.filter(low).length;
  return (
    <Card
      title="Items in the store room"
      actions={lowCount ? <Badge tone="red">{lowCount} at or below minimum</Badge> : undefined}
    >
      <form className="flex flex-wrap items-end gap-2 border-b border-line p-4" action="/stores">
        <input name="q" defaultValue={sp.q ?? ""} className="input max-w-64" placeholder="Search item no, name, store, box" />
        <select name="name" defaultValue={sp.name ?? ""} className="input max-w-56">
          <option value="">All item names</option>
          {names.map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <button className="btn-secondary">Search</button>
        {(sp.q || sp.name) && (
          <Link href="/stores" className="text-xs font-semibold text-accent underline">
            Clear
          </Link>
        )}
      </form>
      {list.length === 0 ? (
        <Empty>{items.length ? "No item matches." : "No items yet. Add them one by one, or paste them from the Google Sheet (Import from sheet)."}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Item no</th>
                <th>Item name</th>
                <th>Store</th>
                <th>Box</th>
                <th className="text-right">Qty</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((i) => (
                <tr key={i.id} className={i.active ? "" : "opacity-50"}>
                  <td className="font-semibold text-ink">{i.item_no}</td>
                  <td>{i.item_name}</td>
                  <td>{i.store_no ?? "—"}</td>
                  <td>{i.box_no ?? "—"}</td>
                  <td className={`text-right font-bold tabular-nums ${low(i) ? "text-red-700" : Number(i.qty) === 0 ? "text-muted" : "text-ink"}`}>
                    {n(i.qty)}
                    {low(i) && <span className="block text-[11px] font-semibold">min {n(i.min_qty)}</span>}
                  </td>
                  <td className="text-right whitespace-nowrap">
                    <Link href={qs({ tab: "entry", item: i.id })} className="text-xs font-semibold text-accent underline">
                      In / Out
                    </Link>
                    <Link href={qs({ tab: "log", item: i.id })} className="ml-3 text-xs font-semibold text-accent underline">
                      Log
                    </Link>
                    <Link href={qs({ tab: "item", edit: i.id })} className="ml-3 text-xs font-semibold text-muted underline">
                      Edit
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

async function recentEntries(supabase: Awaited<ReturnType<typeof requireModule>>["supabase"], item?: string) {
  let q = supabase.from("store_entries").select("*").order("entered_at", { ascending: false }).limit(10);
  if (item) q = q.eq("item_id", item);
  return ((await q).data ?? []) as Entry[];
}

function EntryForm({ items, sp, recent, byId }: { items: Item[]; sp: SP; recent: Entry[]; byId: Map<string, Item> }) {
  const sel = sp.item ? byId.get(sp.item) : undefined;
  return (
    <div className="grid gap-5 xl:grid-cols-[1fr_1fr]">
      <Card title="In / Out entry">
        {items.length === 0 ? (
          <Empty>Add items first.</Empty>
        ) : (
          <form action={storeEntry} className="space-y-3 p-4">
            <input type="hidden" name="here" value={`/stores?tab=entry${sel ? `&item=${sel.id}` : ""}`} />
            <label className="label block">
              Item
              <select name="item_id" required className="input mt-1" defaultValue={sel?.id ?? ""}>
                <option value="">Select the item</option>
                {items
                  .filter((i) => i.active)
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {label(i)}
                    </option>
                  ))}
              </select>
            </label>
            <div className="flex gap-4 text-sm">
              <label className="flex items-center gap-2 font-semibold">
                <input type="radio" name="direction" value="out" defaultChecked={sp.dir !== "in"} /> Out (taken)
              </label>
              <label className="flex items-center gap-2 font-semibold">
                <input type="radio" name="direction" value="in" defaultChecked={sp.dir === "in"} /> In (received)
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="label">
                Qty
                <input name="qty" type="number" min="0.01" step="0.01" required className="input mt-1" />
              </label>
              <label className="label">
                Taken by / received from
                <input name="taken_by" className="input mt-1" maxLength={120} placeholder="e.g. Ramesh (fitter)" />
              </label>
            </div>
            <label className="label block">
              Note (optional)
              <input name="note" className="input mt-1" maxLength={300} placeholder="e.g. for boiler line" />
            </label>
            <button className="btn-primary w-full">Save entry</button>
          </form>
        )}
      </Card>
      <Card title={sel ? `Last entries · ${sel.item_name} ${sel.item_no}` : "Last entries"}>
        <EntryTable entries={recent} byId={byId} names={new Map()} />
      </Card>
    </div>
  );
}

async function Log({ supabase, byId, sp, qs }: { supabase: Awaited<ReturnType<typeof requireModule>>["supabase"]; byId: Map<string, Item>; sp: SP; qs: (o: Record<string, string | undefined>) => string }) {
  let q = supabase.from("store_entries").select("*").order("entered_at", { ascending: false }).limit(500);
  if (sp.item) q = q.eq("item_id", sp.item);
  if (sp.dir === "in" || sp.dir === "out") q = q.eq("direction", sp.dir);
  let entries = ((await q).data ?? []) as Entry[];
  const needle = (sp.q ?? "").trim().toUpperCase();
  if (needle) {
    entries = entries.filter((e) => {
      const i = byId.get(e.item_id);
      return [i?.item_name, i?.item_no, e.taken_by, e.note, e.entry_no].some((v) => (v ?? "").toUpperCase().includes(needle));
    });
  }
  const ids = [...new Set(entries.map((e) => e.entered_by).filter(Boolean))] as string[];
  const { data: people } = ids.length ? await supabase.from("profiles").select("id, full_name, email").in("id", ids) : { data: [] };
  const names = new Map((people ?? []).map((p) => [p.id, p.full_name || p.email]));
  const sel = sp.item ? byId.get(sp.item) : undefined;
  return (
    <Card title={sel ? `Logged entries · ${sel.item_name} ${sel.item_no}` : "Logged entries"}>
      <form className="flex flex-wrap items-end gap-2 border-b border-line p-4" action="/stores">
        <input type="hidden" name="tab" value="log" />
        {sp.item && <input type="hidden" name="item" value={sp.item} />}
        <input name="q" defaultValue={sp.q ?? ""} className="input max-w-64" placeholder="Search item, taken by, note" />
        <select name="dir" defaultValue={sp.dir ?? ""} className="input max-w-40">
          <option value="">In and out</option>
          <option value="out">Out only</option>
          <option value="in">In only</option>
        </select>
        <button className="btn-secondary">Search</button>
        {(sp.q || sp.dir || sp.item) && (
          <Link href={qs({ tab: "log" })} className="text-xs font-semibold text-accent underline">
            Show all
          </Link>
        )}
      </form>
      <EntryTable entries={entries} byId={byId} names={names} />
    </Card>
  );
}

function EntryTable({ entries, byId, names }: { entries: Entry[]; byId: Map<string, Item>; names: Map<string, string> }) {
  if (!entries.length) return <Empty>No entries yet.</Empty>;
  return (
    <div className="overflow-x-auto">
      <table className="table">
        <thead>
          <tr>
            <th>When</th>
            <th>Item name</th>
            <th>Item no</th>
            <th>Store / Box</th>
            <th>In / Out</th>
            <th className="text-right">Qty</th>
            <th className="text-right">Left</th>
            <th>Taken by</th>
            {names.size > 0 && <th>Entered by</th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => {
            const i = byId.get(e.item_id);
            return (
              <tr key={e.id}>
                <td className="whitespace-nowrap">
                  {dateTime(e.entered_at)}
                  <span className="block font-mono text-[11px] text-muted">{e.entry_no}</span>
                </td>
                <td>{i?.item_name ?? "—"}</td>
                <td className="font-semibold text-ink">{i?.item_no ?? "—"}</td>
                <td>{i ? place(i) || "—" : "—"}</td>
                <td>
                  <Badge tone={e.direction === "out" ? "red" : e.direction === "in" ? "green" : "slate"}>
                    {e.direction === "out" ? "Out" : e.direction === "in" ? "In" : "Opening"}
                  </Badge>
                </td>
                <td className="text-right font-bold tabular-nums">{n(e.qty)}</td>
                <td className="text-right tabular-nums">{n(e.balance_after)}</td>
                <td>
                  {e.taken_by ?? "—"}
                  {e.note && <span className="block text-[11px] text-muted">{e.note}</span>}
                </td>
                {names.size > 0 && <td className="text-xs">{e.entered_by ? (names.get(e.entered_by) ?? "—") : "—"}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ItemForm({ item, names }: { item?: Item; names: string[] }) {
  return (
    <Card title={item ? `Edit ${item.item_name} ${item.item_no}` : "Add item"} className="max-w-3xl">
      <form action={storeSaveItem} className="grid gap-3 p-4 sm:grid-cols-2">
        {item && <input type="hidden" name="id" value={item.id} />}
        <label className="label">
          Item name *
          <input name="item_name" required list="store-item-names" className="input mt-1" defaultValue={item?.item_name ?? ""} placeholder="e.g. STEAM VALVE" />
          <datalist id="store-item-names">
            {names.map((x) => (
              <option key={x} value={x} />
            ))}
          </datalist>
        </label>
        <label className="label">
          Item number *
          <input name="item_no" required className="input mt-1" defaultValue={item?.item_no ?? ""} placeholder="e.g. 40MM" />
        </label>
        <label className="label">
          Store number
          <input name="store_no" className="input mt-1" defaultValue={item?.store_no ?? ""} placeholder="e.g. 1" />
        </label>
        <label className="label">
          Box number
          <input name="box_no" className="input mt-1" defaultValue={item?.box_no ?? ""} />
        </label>
        {!item && (
          <label className="label">
            Qty in the store now
            <input name="qty" type="number" min="0" step="0.01" className="input mt-1" placeholder="0" />
          </label>
        )}
        <label className="label">
          Minimum qty (warn when at or below)
          <input name="min_qty" type="number" min="0" step="0.01" className="input mt-1" defaultValue={item?.min_qty ?? ""} />
        </label>
        {item && <p className="text-[12px] text-muted sm:col-span-2">Quantity changes only through In / Out entries, so the log always matches the stock.</p>}
        <div className="sm:col-span-2">
          <button className="btn-primary">{item ? "Save item" : "Add item"}</button>
        </div>
      </form>
    </Card>
  );
}

function ImportForm() {
  return (
    <Card title="Import from the Google Sheet" className="max-w-3xl">
      <form action={storeImport} className="space-y-3 p-4">
        <p className="text-[13px] text-muted">
          In the &quot;Rice Mill Stock Room&quot; sheet, select the rows of the Stock tab (with the heading row ItemNo, Store, Box, Qty, Item Name), copy, and paste
          below. New items are added with their Qty as opening stock. Items already in the list are not changed.
        </p>
        <textarea name="rows" rows={12} required className="input font-mono text-xs" placeholder={"ItemNo\tStore\tBox\tQty\tItem Name\n40MM\t1\t\t11\tSTEAM VALVE"} />
        <button className="btn-primary">Import</button>
      </form>
    </Card>
  );
}
