// Applies all Supabase migrations + seed to an in-memory Postgres (PGlite) with a
// minimal Supabase auth stub, then runs the PRD §14 acceptance scenarios that live
// in the database layer. Usage: npm run db:verify
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

const root = new URL("..", import.meta.url).pathname;
const db = new PGlite();

const SUPABASE_STUB = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}'::jsonb, last_sign_in_at timestamptz, banned_until timestamptz);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to authenticated, anon;
  grant execute on function auth.uid() to authenticated, anon;
`;

const GRANTS = `
  grant usage on schema public to authenticated, anon;
  grant all on all tables in schema public to authenticated;
  grant all on all sequences in schema public to authenticated;
  grant execute on all functions in schema public to authenticated;
  revoke execute on function public.set_ticket_status(uuid, public.ticket_status) from authenticated;
  revoke execute on function public.next_batch_no(public.production_stage) from authenticated;
  revoke execute on function public.refresh_batch_status(uuid) from authenticated;
  revoke execute on function public.create_purchase_slip(uuid) from authenticated;
  revoke execute on function public.slip_recalc(uuid) from authenticated;
  revoke execute on function public.admin_delete_log(text, uuid, text, jsonb, text) from authenticated;
  revoke execute on function public.wb_api_create_ticket(text, jsonb) from authenticated;
  revoke execute on function public.wb_api_list_tickets(text, jsonb) from authenticated;
`;

let passed = 0;
let failed = 0;
function check(name, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name} ${detail}`);
  }
}

async function as(userId, fn) {
  return db.transaction(async (tx) => {
    await tx.query("set local role authenticated");
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    return fn(tx);
  });
}

async function expectError(name, userId, fn, pattern) {
  try {
    await as(userId, fn);
    check(name, false, "(expected an error, got success)");
  } catch (e) {
    const ok = pattern ? pattern.test(e.message) : true;
    check(name, ok, ok ? "" : `(got: ${e.message})`);
  }
}

const one = async (tx, sql, params = []) => (await tx.query(sql, params)).rows[0];
const all = async (tx, sql, params = []) => (await tx.query(sql, params)).rows;

async function main() {
  await db.exec(SUPABASE_STUB);
  const dir = join(root, "supabase/migrations");
  for (const f of readdirSync(dir).sort()) {
    await db.exec(readFileSync(join(dir, f), "utf8"));
    console.log(`applied ${f}`);
  }
  await db.exec(readFileSync(join(root, "supabase/seed.sql"), "utf8"));
  await db.exec(GRANTS);
  // Test-only fixtures (never loaded into a real database).
  await db.exec(`
    insert into public.locations (plant_id, code, name, kind) values
      ('00000000-0000-0000-0000-000000000001', 'YARD-A', 'Yard A', 'yard'),
      ('00000000-0000-0000-0000-000000000001', 'RAW-B', 'Raw Store B', 'raw_store'),
      ('00000000-0000-0000-0000-000000000001', 'FG-1', 'Finished Goods Store', 'finished_store');
    insert into public.varieties (code, name) values ('PB1121', 'PB 1121'), ('IR64', 'IR 64');
    insert into public.parties (name, kind) values ('Green Leaf Traders', 'supplier'), ('Kaveri Agro', 'supplier'), ('Sunrise Exports', 'customer');
    insert into public.rst_cycles (plant_id, label, starts_on) values ('00000000-0000-0000-0000-000000000001', 'C2026-2', '2026-09-01');
  `);
  console.log("applied seed.sql + test fixtures\n");

  const PLANT = "00000000-0000-0000-0000-000000000001";
  const users = {};
  for (const role of ["admin", "weighbridge_operator", "qc_unloading", "qc_loading", "qc_head", "commercial", "foreman"]) {
    const id = randomUUID();
    users[role] = id;
    await db.query("insert into auth.users (id, email) values ($1, $2)", [id, `${role}@test.local`]);
    await db.query("update public.profiles set role = $2, plant_id = $3 where id = $1", [id, role, PLANT]);
  }
  const ids = {};
  for (const r of (await db.query("select id, code from public.varieties")).rows) ids[r.code] = r.id;
  const loc = (await db.query("select id, code from public.locations")).rows.reduce((a, r) => ({ ...a, [r.code]: r.id }), {});
  const party = (await db.query("select id, name from public.parties")).rows.reduce((a, r) => ({ ...a, [r.name]: r.id }), {});

  console.log("Access control");
  await expectError("unassigned user cannot read varieties", randomUUID(), async (tx) => {
    const rows = await all(tx, "select * from public.varieties");
    if (rows.length === 0) throw new Error("no rows");
  }, /no rows/);
  await as(users.weighbridge_operator, async (tx) => {
    check("weighbridge operator sees no purchase orders", (await all(tx, "select * from public.purchase_orders")).length === 0);
    check("weighbridge operator sees no QC records (party/broker)", (await all(tx, "select * from public.qc_inbound")).length === 0);
  });

  // Older flows below start purchase QC straight on a ticket; "QC only after the sauda" is
  // switched on and tested in its own section at the end.
  await db.query("update public.calc_settings set value = 0 where key = 'qc_needs_sauda'");
  // Since 26 Dec QC does not wait for the sauda; the checks of the earlier rule run with it switched on.
  await db.query("update public.calc_settings set value = 1 where key = 'qc_waits_for_sauda'");
  // Older flows below post purchase QC by hand; "no purchase approval" (16 Dec) has its own section at the end.
  await db.query("update public.calc_settings set value = 1 where key = 'purchase_qc_approval'");
  // The accountant's sauda approval and "varieties kept apart" (25 Dec) have their own sections at the end.
  await db.query("update public.calc_settings set value = 0 where key in ('sauda_needs_approval', 'keep_varieties_apart')");

  console.log("\nT-01 RST reuse across cycles");
  const t1 = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
             values ($1, 101, 'KA 51 AB 7831', 'inbound', 28540, '2026-10-05 10:00+05:30') returning *`, [PLANT]));
  await as(users.admin, (tx) => tx.query("select public.start_rst_cycle($1, 'C2027-1', '2027-01-15', 'reset')", [PLANT]));
  const t2 = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
             values ($1, 101, 'TN 37 CZ 4489', 'inbound', 30000, 12000, '2027-01-20 09:00+05:30') returning *`, [PLANT]));
  check("both tickets awaiting QC", t1.status === "awaiting_qc" && t2.status === "awaiting_qc", `${t1.status}/${t2.status}`);
  check("different permanent IDs", t1.pid !== t2.pid);
  check("different RST cycles", t1.cycle_id !== t2.cycle_id);

  console.log("\nT-02 duplicate ticket");
  const dup = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
             values ($1, 101, 'ka51ab7831', 'inbound', 28540, '2026-10-05 10:01+05:30') returning *`, [PLANT]));
  check("flagged as duplicate", dup.status === "duplicate" && dup.duplicate_of === t1.id, dup.status);

  console.log("\nT-03 ambiguous RST in same cycle");
  const amb = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
             values ($1, 101, 'AP 39 DX 1177', 'inbound', 29110, '2026-10-06 10:00+05:30') returning *`, [PLANT]));
  check("routed to exception", amb.status === "exception", amb.status);
  const upd = await as(users.admin, (tx) => tx.query("update public.weighbridge_tickets set rst = 999 where id = $1", [t1.id]));
  check("tickets cannot be edited directly (RLS: 0 rows)", upd.affectedRows === 0, upd.affectedRows);
  await expectError("ticket guard trigger blocks edits even with table access", null, async (tx) => {
    await tx.query("reset role");
    await tx.query("update public.weighbridge_tickets set rst = 999 where id = $1", [t1.id]);
  }, /cannot be edited/);

  console.log("\nInbound QC → PO → stock");
  const po = await as(users.commercial, async (tx) => {
    const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning *", [PLANT, party["Green Leaf Traders"]]);
    await tx.query("insert into public.po_lines (po_id, line_no, variety_id, ordered_kg) values ($1, 1, $2, 20000), ($1, 2, $3, 10000)", [p.id, ids.PB1121, ids.IR64]);
    return p;
  });
  const poLines = await as(users.commercial, (tx) => all(tx, "select * from public.po_lines where po_id = $1 order by line_no", [po.id]));
  const qcId = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [t1.id]))).id;
  await as(users.qc_unloading, async (tx) => {
    await tx.query("update public.qc_inbound set supplier_id = $2, location_id = $3 where id = $1", [qcId, party["Green Leaf Traders"], loc["YARD-A"]]);
    await tx.query(`insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received, rejected_bags)
                    values ($1, 1, $2, $3, 15, 200, 2), ($1, 2, $4, $5, 12, 100, 0)`,
      [qcId, ids.PB1121, poLines[0].id, ids.IR64, poLines[1].id]);
    await tx.query("select public.submit_qc_inbound($1)", [qcId]);
  });
  await expectError("QC operator cannot post", users.qc_unloading, (tx) => tx.query("select public.post_qc_inbound($1)", [qcId]), /PERMISSION_DENIED/);
  await expectError("posting blocked until tare is recorded", users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qcId]), /Weighing is incomplete/);
  await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 12480)", [t1.id]));
  await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qcId]));
  const lines = await as(users.qc_head, (tx) => all(tx, "select * from public.qc_inbound_lines where qc_id = $1 order by line_no", [qcId]));
  // net 16060; line1 = 16060*200/300 = 10706.67. Rejected bags and moisture are recorded
  // but never taken off the weight, so accepted = the full weighbridge share.
  check("line 1 accepted kg is the full weighbridge share", Number(lines[0].accepted_kg) === 10706.67, lines[0].accepted_kg);
  check("rejected kg recorded but not deducted",
    Number(lines[0].rejected_kg) === 107.07 && Number(lines[0].accepted_kg) === Number(lines[0].line_net_kg),
    `${lines[0].rejected_kg} / ${lines[0].accepted_kg} vs ${lines[0].line_net_kg}`);
  check("moisture kg recorded but not deducted",
    Number(lines[0].moisture_deduction_kg) === 107.07 && Number(lines[0].accepted_kg) === Number(lines[0].line_net_kg),
    lines[0].moisture_deduction_kg);
  check("line 2 no moisture deduction", Number(lines[1].moisture_deduction_kg) === 0 && Number(lines[1].accepted_kg) === 5353.33, lines[1].accepted_kg);
  const bal = await as(users.commercial, (tx) => all(tx, "select * from public.po_line_balances where po_id = $1 order by line_no", [po.id]));
  check("PO balance reduced", Number(bal[0].remaining_kg) === 20000 - 10706.67, bal[0].remaining_kg);
  const stock = await as(users.qc_head, (tx) => one(tx, "select sum(on_hand_kg) as kg from public.stock_balances"));
  // The whole weighbridge net reaches stock: 10706.67 + 5353.33 = 16060, the ticket net exactly.
  check("stock receipt equals the weighbridge net", Number(stock.kg) === 16060, stock.kg);
  console.log("\nParty, broker and sauda come from the weighbridge ticket");
  {
    // The QC form no longer asks for the party, so a truck captured without one
    // must be stopped at submit rather than reaching a slip with no party.
    const po2 = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id, broker_id) values ($1, $2, null) returning *", [PLANT, party["Green Leaf Traders"]]);
      await tx.query("insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 50000, 2000)", [p.id, ids.IR64]);
      return p;
    });
    const poLine2 = await as(users.commercial, (tx) => one(tx, "select * from public.po_lines where po_id = $1", [po2.id]));

    const tp = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at, party_id, broker_id, po_line_id)
               values ($1, 771, 'UP 80 QQ 1111', 'inbound', 20000, now(), $2, null, $3) returning *`, [PLANT, party["Green Leaf Traders"], poLine2.id]));
    check("ticket carries the party and the sauda", tp.party_id === party["Green Leaf Traders"] && tp.po_line_id === poLine2.id);

    const qcId2 = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tp.id]))).id;
    const qcRow = await as(users.qc_unloading, (tx) => one(tx, "select * from public.qc_inbound where id = $1", [qcId2]));
    check("starting QC copies the party from the ticket", qcRow.supplier_id === party["Green Leaf Traders"], qcRow.supplier_id);

    // The whole point of the fix: this submit used to fail with "Supplier is required".
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set location_id = $2 where id = $1", [qcId2, loc["YARD-A"]]);
      await tx.query(`insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received, rejected_bags)
                      values ($1, 1, $2, $3, 13, 400, 0)`, [qcId2, ids.IR64, poLine2.id]);
      await tx.query("select public.submit_qc_inbound($1)", [qcId2]);
    });
    const submitted = await as(users.qc_head, (tx) => one(tx, "select status from public.qc_inbound where id = $1", [qcId2]));
    check("QC submits without the operator choosing a party", submitted.status === "submitted", submitted.status);

    await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 5000)", [tp.id]));
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qcId2]));
    const slip2 = await one(db, "select * from public.purchase_slips where qc_id = $1", [qcId2]);
    check("the slip takes the party and the sauda rate from the ticket",
      slip2.party_id === party["Green Leaf Traders"] && Number(slip2.rate_per_qtl) === 2000 && Number(slip2.net_kg) === 15000,
      JSON.stringify([slip2.party_id, slip2.rate_per_qtl, slip2.net_kg]));

    // Put the stock back: the production checks further down start from zero.
    await as(users.qc_head, (tx) => tx.query("select public.reverse_qc_inbound($1, 'test fixture cleanup')", [qcId2]));

    // A truck with no party must not slip through.
    const tn = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
               values ($1, 772, 'UP 80 QQ 2222', 'inbound', 20000, now()) returning *`, [PLANT]));
    const qcId3 = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tn.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set location_id = $2 where id = $1", [qcId3, loc["YARD-A"]]);
      await tx.query(`insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received)
                      values ($1, 1, $2, 13, 100)`, [qcId3, ids.IR64]);
    });
    // Party is optional since 27 Nov (it may not be known yet); the accountant fills it in on the slip.
    await as(users.qc_unloading, (tx) => tx.query("select public.submit_qc_inbound($1)", [qcId3]));
    check("a truck with no party can be submitted (party optional)",
      (await one(db, "select status from public.qc_inbound where id = $1", [qcId3])).status === "submitted");

    // The weighbridge can set it afterwards, and the QC (not yet posted) follows.
    await as(users.weighbridge_operator, (tx) =>
      tx.query("select public.set_ticket_parties($1, $2, null, null)", [tn.id, party["Green Leaf Traders"]]));
    const fixed = await as(users.qc_unloading, (tx) => one(tx, "select supplier_id from public.qc_inbound where id = $1", [qcId3]));
    check("correcting the ticket updates the open QC draft", fixed.supplier_id === party["Green Leaf Traders"], fixed.supplier_id);
    await expectError("QC cannot set the party itself", users.qc_unloading,
      (tx) => tx.query("select public.set_ticket_parties($1, $2, null, null)", [tn.id, party["Kaveri Agro Farms"]]), /PERMISSION_DENIED/);
  }

  await expectError("posted lines are locked", users.admin,
    (tx) => tx.query("update public.qc_inbound_lines set moisture_pct = 10 where qc_id = $1", [qcId]), /only be changed while/);
  const del = await as(users.admin, (tx) => tx.query("delete from public.stock_movements"));
  check("stock ledger delete blocked by RLS (0 rows)", del.affectedRows === 0, del.affectedRows);
  await expectError("stock ledger trigger blocks delete even with table access", null, async (tx) => {
    await tx.query("reset role");
    await tx.query("delete from public.stock_movements");
  }, /append-only/);

  console.log("\nT-06 correction via reversal");
  await expectError("reversal requires a reason", users.qc_head, (tx) => tx.query("select public.reverse_qc_inbound($1, '')", [qcId]), /reason/);
  await as(users.qc_head, (tx) => tx.query("select public.reverse_qc_inbound($1, 'Wrong moisture reading')", [qcId]));
  const after = await as(users.qc_head, (tx) => one(tx, "select coalesce(sum(on_hand_kg),0) as kg from public.stock_balances"));
  check("stock back to zero", Number(after.kg) === 0, after.kg);
  const orig = await as(users.qc_head, (tx) => one(tx, "select status, reversal_reason from public.qc_inbound where id = $1", [qcId]));
  check("original kept as reversed with reason", orig.status === "reversed" && orig.reversal_reason === "Wrong moisture reading");
  const qc2 = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [t1.id]))).id;
  const copy = await as(users.qc_unloading, (tx) => one(tx, "select amends_id, (select count(*) from public.qc_inbound_lines where qc_id = $1) as n from public.qc_inbound where id = $1", [qc2]));
  check("correction draft links to original and copies lines", copy.amends_id === qcId && Number(copy.n) === 2);
  const audit = await as(users.admin, (tx) => one(tx, "select count(*) as n from public.audit_log where reason = 'Wrong moisture reading'"));
  check("audit log records reason", Number(audit.n) > 0);

  console.log("\nT-04/T-07 multi-variety outbound + over-allocation");
  const so = await as(users.commercial, async (tx) => {
    const s = await one(tx, "insert into public.sales_orders (plant_id, customer_id) values ($1, $2) returning *", [PLANT, party["Sunrise Exports"]]);
    await tx.query("insert into public.so_lines (so_id, line_no, variety_id, ordered_kg) values ($1, 1, $2, 1000), ($1, 2, $3, 5000)", [s.id, ids.PB1121, ids.IR64]);
    return s;
  });
  const soLines = await as(users.commercial, (tx) => all(tx, "select * from public.so_lines where so_id = $1 order by line_no", [so.id]));
  const out = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, tare_kg, weighed_at)
             values ($1, 102, 'HR 38 AE 5567', 'outbound', 12000, '2026-10-07 10:00+05:30') returning *`, [PLANT]));
  const oq = (await as(users.qc_loading, (tx) => one(tx, "select public.start_qc_outbound($1) as id", [out.id]))).id;
  await as(users.qc_loading, async (tx) => {
    await tx.query("update public.qc_outbound set location_id = $2, driver_phone = '9800000000' where id = $1", [oq, loc["FG-1"]]);
    await tx.query(`insert into public.qc_outbound_lines (qc_id, line_no, variety_id, so_line_id, bags, bag_weight_kg)
                    values ($1, 1, $2, $3, 25, 50), ($1, 2, $4, $5, 40, 50)`, [oq, ids.PB1121, soLines[0].id, ids.IR64, soLines[1].id]);
    await tx.query("select public.submit_qc_outbound($1)", [oq]);
  });
  await expectError("over-allocation blocked without approval", users.qc_head, (tx) => tx.query("select public.post_qc_outbound($1)", [oq]), /OVER_ALLOCATION/);
  await as(users.qc_head, (tx) => tx.query("select public.post_qc_outbound($1, 'Customer agreed to extra 250 kg')", [oq]));
  const sob = await as(users.commercial, (tx) => all(tx, "select * from public.so_line_balances where so_id = $1 order by line_no", [so.id]));
  check("SO line 1 dispatched 1250 (approved over)", Number(sob[0].dispatched_kg) === 1250, sob[0].dispatched_kg);
  check("SO line 2 remaining 3000", Number(sob[1].remaining_kg) === 3000, sob[1].remaining_kg);
  const issued = await as(users.qc_head, (tx) => one(tx, "select sum(qty_kg) as kg, count(*) filter (where lot_no is null) as nolot from public.stock_movements where reference_id = $1", [oq]));
  check("dispatch issued 3250 kg from stock ledger", Number(issued.kg) === -3250, issued.kg);

  // Stock shortfall alone (within SO balance) is blocked without approval.
  const out2 = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, tare_kg, weighed_at)
             values ($1, 103, 'KA 01 ZZ 1111', 'outbound', 11000, '2026-10-08 10:00+05:30') returning *`, [PLANT]));
  const oq2 = (await as(users.qc_loading, (tx) => one(tx, "select public.start_qc_outbound($1) as id", [out2.id]))).id;
  await as(users.qc_loading, async (tx) => {
    await tx.query("update public.qc_outbound set location_id = $2, driver_phone = '9800000001' where id = $1", [oq2, loc["RAW-B"]]);
    await tx.query("insert into public.qc_outbound_lines (qc_id, line_no, variety_id, so_line_id, bags, bag_weight_kg) values ($1, 1, $2, $3, 10, 50)", [oq2, ids.IR64, soLines[1].id]);
    await tx.query("select public.submit_qc_outbound($1)", [oq2]);
  });
  await expectError("dispatch beyond confirmed stock blocked without approval", users.qc_head, (tx) => tx.query("select public.post_qc_outbound($1)", [oq2]), /INSUFFICIENT_STOCK/);

  const disp = await as(users.qc_head, (tx) => one(tx, "select dispatch_no, over_allocation_reason from public.qc_outbound where id = $1", [oq]));
  check("dispatch number assigned and approval stored", /^DSP-/.test(disp.dispatch_no) && !!disp.over_allocation_reason);

  console.log("\nT-10 role isolation");
  await as(users.qc_unloading, async (tx) => {
    check("QC operator cannot read stock", (await all(tx, "select * from public.stock_movements")).length === 0);
    check("unloading QC cannot read sales orders", (await all(tx, "select * from public.sales_orders")).length === 0);
    check("unloading QC cannot read outbound QC", (await all(tx, "select * from public.qc_outbound")).length === 0);
  });
  await expectError("QC operator cannot create a PO", users.qc_unloading,
    (tx) => tx.query("insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2)", [PLANT, party["Kaveri Agro"]]), /row-level security/);
  await as(users.foreman, async (tx) => {
    check("foreman cannot read tickets", (await all(tx, "select * from public.weighbridge_tickets")).length === 0);
  });

  console.log("\nAdmin dashboard (live figures)");
  const dash = await as(users.admin, (tx) => one(tx, "select public.admin_dashboard() as d"));
  check("admin dashboard returns figures", dash.d && typeof dash.d.trucks_month === "number" && Array.isArray(dash.d.dispatch_months) && dash.d.dispatch_months.length === 12, JSON.stringify(dash.d).slice(0, 120));
  check("dispatch value counts posted dispatch", Number(dash.d.dispatch_value_year) >= 0);
  await expectError("QC operator cannot read admin dashboard", users.qc_unloading, (tx) => tx.query("select public.admin_dashboard()"), /PERMISSION_DENIED/);

  console.log("\nUser management");
  const list = await as(users.admin, (tx) => all(tx, "select * from public.admin_list_users()"));
  check("admin can list users with sign-in info", list.length >= 7 && "last_sign_in_at" in list[0]);
  await expectError("QC operator cannot list users", users.qc_unloading, (tx) => tx.query("select * from public.admin_list_users()"), /PERMISSION_DENIED/);
  await expectError("last active admin cannot be demoted", null, async (tx) => {
    await tx.query("reset role");
    await tx.query("update public.profiles set role = 'qc_head' where id = $1", [users.admin]);
  }, /active administrator/);
  await as(users.admin, (tx) => tx.query("select public.record_user_event($1, 'password_reset', 'test')", [users.qc_unloading]));
  const ev = await as(users.admin, (tx) => one(tx, "select count(*) as n from public.audit_log where action = 'password_reset'"));
  check("password reset is audited", Number(ev.n) === 1);

  // =========================================================================
  console.log("\nProduction traceability — factory scenarios");
  for (const role of ["production_manager", "soaking_operator", "steaming_operator", "drying_operator", "milling_operator", "management"]) {
    const id = randomUUID();
    users[role] = id;
    await db.query("insert into auth.users (id, email) values ($1, $2)", [id, `${role}@test.local`]);
    await db.query("update public.profiles set role = $2, plant_id = $3 where id = $1", [id, role, PLANT]);
  }
  const eq = (await db.query("select id, code from public.production_equipment")).rows.reduce((a, r) => ({ ...a, [r.code]: r.id }), {});
  const grade = (await db.query("select id, code from public.rice_grades")).rows.reduce((a, r) => ({ ...a, [r.code]: r.id }), {});
  check("equipment seeded: 6 tanks, steamer, 3 dryers, mill line", ["TANK-1", "TANK-6", "STEAMER", "DRYER-3", "MILL-1"].every((c) => eq[c]));
  check("7 reference grades seeded", ["WAND1", "WAND2", "TIBAAR", "DUBAAR", "BROKEN", "REJECTION", "RESORT"].every((c) => grade[c]));
  const start = (who, stage, equip, inputs, extra = {}) =>
    as(users[who], (tx) => one(tx, "select public.start_production_batch($1, $2, $3::jsonb, $4, $5, $6, $7) as id",
      [stage, equip ?? null, JSON.stringify(inputs), extra.at ?? null, extra.request ?? null, null, extra.auth ?? null])).then((r) => r.id);
  const batch = (id) => one(db, "select * from public.production_batches where id = $1", [id]);

  // Scenario 1: one truck with 160 quintals.
  const truck = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
             values ($1, 201, 'PB 10 GH 2020', 'inbound', 28000, '2026-10-10 08:00+05:30') returning *`, [PLANT]));
  await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 12000)", [truck.id]));
  const tq = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [truck.id]))).id;
  await as(users.qc_unloading, async (tx) => {
    await tx.query("update public.qc_inbound set supplier_id = $2, location_id = $3 where id = $1", [tq, party["Green Leaf Traders"], loc["YARD-A"]]);
    await tx.query(`insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received) values ($1, 1, $2, 14, 320)`, [tq, ids.PB1121]);
    await tx.query("select public.submit_qc_inbound($1)", [tq]);
  });
  await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [tq]));
  const qline = await one(db, "select * from public.qc_inbound_lines where qc_id = $1", [tq]);
  await expectError("milling operator cannot create a truck receipt", users.milling_operator,
    (tx) => tx.query("select public.create_receipt_batch($1)", [qline.id]), /PERMISSION_DENIED/);
  const reqR = randomUUID();
  const rcv = (await as(users.qc_head, (tx) => one(tx, "select public.create_receipt_batch($1, $2) as id", [qline.id, reqR]))).id;
  const rcvRetry = (await as(users.qc_head, (tx) => one(tx, "select public.create_receipt_batch($1, $2) as id", [qline.id, reqR]))).id;
  const R = await batch(rcv);
  const yr = new Date().toLocaleString("en-CA", { timeZone: "Asia/Kolkata" }).slice(0, 4);
  check("S1 truck receipt RCV ID generated", R.batch_no === `RCV-${yr}-00001`, R.batch_no);
  check("S1 receipt = 160 q with RST, vehicle and supplier frozen", Number(R.input_kg) === 16000 && R.source_snapshot.rst === 201 && R.source_snapshot.vehicle_no === "PB 10 GH 2020" && R.source_snapshot.supplier === "Green Leaf Traders", JSON.stringify(R.source_snapshot).slice(0, 90));
  check("retry with same request ID returns the same batch (safe retry)", rcvRetry === rcv);
  await expectError("same truck cannot be received twice", users.qc_head,
    (tx) => tx.query("select public.create_receipt_batch($1)", [qline.id]), /DUPLICATE_CONSUMPTION/);
  await expectError("QC in production cannot be reversed", users.qc_head,
    (tx) => tx.query("select public.reverse_qc_inbound($1, 'test')", [tq]), /in production/);
  const recv = await as(users.production_manager, (tx) => all(tx, "select * from public.production_receivable_lines()"));
  check("received truck no longer listed as waiting for production", !recv.some((r) => r.qc_line_id === qline.id));
  const yardLot = await one(db, "select sum(qty_kg) as kg from public.stock_movements where lot_no = $1", [qline.lot_no]);
  check("paddy issued from yard stock into production", Number(yardLot.kg) === 0, yardLot.kg);

  // Pre-cleaning
  const pc = await start("soaking_operator", "precleaning", eq["PRECLEAN-1"], [{ batch_id: rcv, qty_kg: 16000 }], { at: "2026-10-10 09:00+05:30" });
  await expectError("pre-cleaning output is mandatory", users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1)", [pc]), /output quantity/);
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, 15900, 50, null, '2026-10-10 10:00+05:30')", [pc]));
  const PC = await batch(pc);
  check("pre-cleaning loss computed (15900 out, 50 rejected, 50 loss)", Number(PC.loss_kg) === 50 && PC.batch_no.startsWith("PC-"), PC.loss_kg);

  // Scenario 2: 80 q into Tank 1 and 80 q (79.5) into Tank 2.
  const s1 = await start("soaking_operator", "soaking", eq["TANK-1"], [{ batch_id: pc, qty_kg: 7950 }], { at: "2026-10-10 10:30+05:30" });
  await expectError("a loaded tank cannot take another batch", users.soaking_operator,
    (tx) => tx.query("select public.start_production_batch('soaking', $1, $2::jsonb)", [eq["TANK-1"], JSON.stringify([{ batch_id: pc, qty_kg: 10 }])]), /EQUIPMENT_BUSY/);
  await expectError("allocation beyond available quantity is blocked", users.soaking_operator,
    (tx) => tx.query("select public.start_production_batch('soaking', $1, $2::jsonb)", [eq["TANK-2"], JSON.stringify([{ batch_id: pc, qty_kg: 8000 }])]), /OVER_ALLOCATION/);
  const reqS = randomUUID();
  const s2 = await start("soaking_operator", "soaking", eq["TANK-2"], [{ batch_id: pc, qty_kg: 7950 }], { at: "2026-10-10 10:40+05:30", request: reqS });
  const s2retry = await start("soaking_operator", "soaking", eq["TANK-2"], [{ batch_id: pc, qty_kg: 7950 }], { request: reqS });
  check("S2 one truck split across Tank 1 and Tank 2", (await batch(s1)).pair_no === 1 && Number((await batch(s2)).input_kg) === 7950);
  check("retried tank allocation is not doubled", s2retry === s2 && (await batch(pc)).status === "consumed");
  await expectError("fully used batch cannot be consumed again", users.soaking_operator,
    (tx) => tx.query("select public.start_production_batch('soaking', $1, $2::jsonb)", [eq["TANK-3"], JSON.stringify([{ batch_id: pc, qty_kg: 1 }])]), /DUPLICATE_CONSUMPTION/);

  // Scenario 3: soaking completes.
  await expectError("steaming blocked until both tanks finish soaking", users.steaming_operator,
    (tx) => tx.query("select public.start_production_batch('steaming', $1, $2::jsonb)", [eq.STEAMER, JSON.stringify([{ batch_id: s1 }, { batch_id: s2 }])]), /INCOMPLETE_BATCH/);
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-10 22:30+05:30')", [s1]));
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, 8100, 0, null, '2026-10-10 22:40+05:30')", [s2]));
  const S1 = await batch(s1);
  check("S3 unweighed soaking output carried as ESTIMATE, weighed one as ENTERED", S1.output_qty_status === "estimated" && (await batch(s2)).output_qty_status === "entered");
  check("soaking duration recorded (12 h)", Number(S1.duration_minutes) === 720, S1.duration_minutes);

  // Scenario 4: pair steaming.
  await expectError("drying operator cannot run the steamer", users.drying_operator,
    (tx) => tx.query("select public.start_production_batch('steaming', $1, $2::jsonb)", [eq.STEAMER, JSON.stringify([{ batch_id: s1 }, { batch_id: s2 }])]), /PERMISSION_DENIED/);
  const stm = await start("steaming_operator", "steaming", eq.STEAMER, [{ batch_id: s1 }, { batch_id: s2 }], { at: "2026-10-10 23:00+05:30" });
  const STM = await batch(stm);
  check("S4 steaming lot combines Tank 1 + Tank 2 (7950 + 8100 kg)", STM.pair_no === 1 && Number(STM.input_kg) === 16050 && STM.batch_no.startsWith("LOT-"), STM.input_kg);
  await expectError("common steamer runs one batch at a time", users.steaming_operator,
    (tx) => tx.query("select public.start_production_batch('steaming', $1, $2::jsonb)", [eq.STEAMER, JSON.stringify([{ batch_id: s1 }, { batch_id: s2 }])]), /BUSY/);
  await as(users.steaming_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-11 00:00+05:30')", [stm]));

  // Scenario 5: dryer 1 only.
  const dry = await start("drying_operator", "drying", eq["DRYER-1"], [{ batch_id: stm }], { at: "2026-10-11 00:15+05:30" });
  await as(users.drying_operator, (tx) => tx.query("select public.complete_production_batch($1, 14000, 0, 13.5, '2026-10-11 13:15+05:30')", [dry]));
  const DRY = await batch(dry);
  check("S5 Dryer 1 batch: 16050 in, 14000 out, moisture 13.5%, 13 h", Number(DRY.loss_kg) === 2050 && Number(DRY.moisture_pct) === 13.5 && Number(DRY.duration_minutes) === 780);

  // Mill feed (two partial transfers).
  const mf1 = await start("drying_operator", "mill_feed", eq["MFT-1"], [{ batch_id: dry, qty_kg: 9000 }], { at: "2026-10-11 13:30+05:30" });
  await expectError("partial transfer cannot exceed what is left", users.drying_operator,
    (tx) => tx.query("select public.start_production_batch('mill_feed', $1, $2::jsonb)", [eq["MFT-2"], JSON.stringify([{ batch_id: dry, qty_kg: 5001 }])]), /OVER_ALLOCATION/);
  const mf2 = await start("drying_operator", "mill_feed", eq["MFT-2"], [{ batch_id: dry, qty_kg: 5000 }], { at: "2026-10-11 13:40+05:30" });
  check("partial mill-feed transfers keep lineage; dryer emptied", (await batch(dry)).status === "consumed" && (await batch(mf1)).status === "completed");

  // Scenario 6: milling.
  await expectError("milling two feed lots needs authorisation", users.milling_operator,
    (tx) => tx.query("select public.start_production_batch('milling', $1, $2::jsonb)", [eq["MILL-1"], JSON.stringify([{ batch_id: mf1, qty_kg: 9000 }, { batch_id: mf2, qty_kg: 5000 }])]), /MULTI_INPUT/);
  await expectError("operator cannot self-authorise", users.milling_operator,
    (tx) => tx.query("select public.start_production_batch('milling', $1, $2::jsonb, null, null, null, 'same lot')", [eq["MILL-1"], JSON.stringify([{ batch_id: mf1, qty_kg: 9000 }, { batch_id: mf2, qty_kg: 5000 }])]), /MULTI_INPUT/);
  const mil = await start("production_manager", "milling", eq["MILL-1"], [{ batch_id: mf1, qty_kg: 9000 }, { batch_id: mf2, qty_kg: 5000 }],
    { at: "2026-10-11 14:00+05:30", auth: "Both feeds are from Dryer 1 batch" });
  await expectError("milling steps must run in order", users.milling_operator,
    (tx) => tx.query("select public.record_milling_step($1, 'dehusking', 'start', '2026-10-11 14:10+05:30')", [mil]), /previous step/);
  let t = Date.parse("2026-10-11T14:00:00+05:30");
  for (const step of ["cleaning", "dehusking", "whitener", "silky", "sortex", "grading"]) {
    await as(users.milling_operator, (tx) => tx.query("select public.record_milling_step($1, $2, 'start', $3)", [mil, step, new Date((t += 5 * 60000)).toISOString()]));
    await as(users.milling_operator, (tx) => tx.query("select public.record_milling_step($1, $2, 'end', $3)", [mil, step, new Date((t += 40 * 60000)).toISOString()]));
  }
  await expectError("outputs blocked until milling is complete", users.milling_operator,
    (tx) => tx.query("select public.record_production_output($1, $2, 100)", [mil, grade.WAND1]), /INCOMPLETE_BATCH/);
  await as(users.milling_operator, (tx) => tx.query("select public.complete_production_batch($1, 9500, 0, null, '2026-10-11 19:00+05:30')", [mil]));
  const steps = await one(db, "select count(*) filter (where ended_at is not null) as n from public.milling_stage_events where batch_id = $1", [mil]);
  check("S6 milling: 6 timed steps, 14000 in, 9500 out", Number(steps.n) === 6 && Number((await batch(mil)).loss_kg) === 4500);

  // Scenario 7: several grades.
  const outs = {};
  for (const [g, kg] of [["WAND1", 4200], ["WAND2", 1400], ["TIBAAR", 1120], ["DUBAAR", 280], ["BROKEN", 1400], ["REJECTION", 560], ["RESORT", 140]]) {
    outs[g] = (await as(users.milling_operator, (tx) => one(tx, "select public.record_production_output($1, $2, $3, '2026-10-11 19:30+05:30') as id", [mil, grade[g], kg]))).id;
  }
  const O = await batch(outs.WAND1);
  check("S7 seven grade outputs with own OUT IDs", Object.keys(outs).length === 7 && O.batch_no.startsWith("OUT-") && O.output_qty_status === "entered");
  await expectError("outputs cannot exceed milling output", users.milling_operator,
    (tx) => tx.query("select public.record_production_output($1, $2, 401)", [mil, grade.BROKEN]), /OVER_ALLOCATION/);

  // Scenario 8: trace back from a final output.
  const anc = await as(users.management, (tx) => all(tx,
    `select b.batch_no, b.stage, eq.number as unit, b.started_at, b.ended_at, a.qty_kg, b.source_snapshot
       from public.trace_ancestors($1) a join public.production_batches b on b.id = a.batch_id
       left join public.production_equipment eq on eq.id = b.equipment_id`, [outs.WAND1]));
  const st = (s) => [...new Map(anc.filter((a) => a.stage === s).map((a) => [a.batch_no, a])).values()];
  const rec = st("receipt")[0];
  check("S8 output → original truck, RST and vehicle", rec?.batch_no === R.batch_no && rec.source_snapshot.rst === 201 && rec.source_snapshot.vehicle_no === "PB 10 GH 2020");
  check("S8 output → both soaking tanks (1 and 2) with times", st("soaking").map((a) => a.unit).sort().join() === "1,2" && st("soaking").every((a) => a.started_at && a.ended_at));
  check("S8 output → steaming, dryer, mill feeds, milling, pre-cleaning", st("steaming").length === 1 && st("drying")[0]?.unit === 1 && st("mill_feed").length === 2 && st("milling").length === 1 && st("precleaning").length === 1);
  const desc = await as(users.management, (tx) => all(tx, "select distinct b.id, b.stage from public.trace_descendants($1) d join public.production_batches b on b.id = d.batch_id", [rcv]));
  check("forward trace: truck → 7 rice outputs", desc.filter((d) => d.stage === "output").length === 7);
  const tl = await as(users.management, (tx) => all(tx, "select * from public.trace_timeline($1)", [outs.WAND1]));
  const types = tl.map((e) => `${e.stage}:${e.event_type}`);
  const sorted = tl.every((e, i) => i === 0 || new Date(tl[i - 1].at) <= new Date(e.at));
  check("timeline is chronological with user and quantity", sorted && tl.length > 30 && tl.some((e) => e.user_name) && ["receipt:received", "soaking:started", "steaming:completed", "drying:completed", "milling:grading_completed", "output:output_recorded"].every((x) => types.includes(x)));
  const found = await as(users.management, (tx) => all(tx, "select batch_no from public.find_production_batches('201')"));
  check("search by RST finds the truck receipt", found.some((f) => f.batch_no === R.batch_no));
  const foundV = await as(users.management, (tx) => all(tx, "select batch_no from public.find_production_batches('pb10gh2020')"));
  check("search by vehicle number (any spacing) finds the receipt", foundV.length === 1);

  // Edge cases
  await expectError("management is read-only", users.management,
    (tx) => tx.query("select public.start_production_batch('soaking', $1, $2::jsonb)", [eq["TANK-3"], JSON.stringify([{ batch_id: pc, qty_kg: 1 }])]), /PERMISSION_DENIED/);
  await as(users.commercial, async (tx) => check("commercial cannot see production", (await all(tx, "select * from public.production_batches")).length === 0));
  await expectError("production rows cannot be edited directly", null, async (tx) => {
    await tx.query("reset role");
    await tx.query("update public.production_batches set output_kg = 1 where id = $1", [dry]);
  }, /production actions/);
  await expectError("production rows cannot be deleted", null, async (tx) => {
    await tx.query("reset role");
    await tx.query("delete from public.production_batches where id = $1", [outs.RESORT]);
  }, /cannot be deleted/);
  await expectError("cannot cancel a batch whose material moved on", users.production_manager,
    (tx) => tx.query("select public.cancel_production_batch($1, 'test')", [pc]), /next-stage batch/);
  await expectError("operator cannot cancel", users.milling_operator,
    (tx) => tx.query("select public.cancel_production_batch($1, 'test')", [outs.RESORT]), /PERMISSION_DENIED/);
  await as(users.production_manager, (tx) => tx.query("select public.cancel_production_batch($1, 'Weighed twice')", [outs.RESORT]));
  const resortNo = (await batch(outs.RESORT)).batch_no;
  const cancelled = await as(users.management, (tx) => all(tx, "select status from public.find_production_batches($1)", [resortNo]));
  check("cancelled output stays searchable; milling quantity released", cancelled[0]?.status === "cancelled" && Number((await one(db, "select public.batch_available_kg($1) as kg", [mil])).kg) === 540);
  await expectError("correction cannot go below quantity already used", users.production_manager,
    (tx) => tx.query("select public.correct_batch_quantity($1, 'output_kg', 13000, 'recount')", [dry]), /already passed/);
  await expectError("correction needs a reason", users.production_manager,
    (tx) => tx.query("select public.correct_batch_quantity($1, 'output_kg', 9600, '')", [mil]), /reason/);
  await as(users.production_manager, (tx) => tx.query("select public.correct_batch_quantity($1, 'output_kg', 9600, 'Scale recalibrated')", [mil]));
  const corr = await one(db, "select data from public.batch_events where batch_id = $1 and event_type = 'corrected'", [mil]);
  const aud = await one(db, "select count(*) as n from public.audit_log where table_name = 'production_batches' and reason = 'Scale recalibrated'");
  check("authorised correction keeps the original value and audit", Number(corr.data.old) === 9500 && Number(corr.data.new) === 9600 && Number(aud.n) === 1);
  await as(users.qc_head, (tx) => tx.query("select public.set_batch_quality($1, null, 'passed', 'Visual OK')", [outs.WAND1]));
  await as(users.production_manager, (tx) => tx.query("select public.confirm_production_output($1, $2)", [outs.WAND1, loc["FG-1"]]));
  const fg = await one(db, "select sum(qty_kg) as kg from public.stock_movements where lot_no = $1 and movement_type = 'production_receipt'", [O.batch_no]);
  check("confirmed output enters finished-goods stock under its OUT ID", Number(fg.kg) === 4200 && (await batch(outs.WAND1)).output_qty_status === "confirmed");
  const fault = (await as(users.milling_operator, (tx) => one(tx, "select public.report_production_fault($1, $2, 'high', 'Sortex ejector jammed', '2026-10-11 16:00+05:30') as id", [eq["MILL-1"], mil]))).id;
  await as(users.milling_operator, (tx) => tx.query("select public.resolve_production_fault($1, 'Cleaned ejector', '2026-10-11 16:25+05:30')", [fault]));
  const f = await one(db, "select downtime_minutes from public.production_faults where id = $1", [fault]);
  check("fault downtime recorded (25 min)", Number(f.downtime_minutes) === 25);
  // ID generation: 200 IDs across stages are unique and well-formed.
  const gen = await all(db, "select public.next_batch_no('drying') as n from generate_series(1, 200)");
  check("batch IDs unique, sequential and formatted", new Set(gen.map((g) => g.n)).size === 200 && gen.every((g) => /^DRY-\d{4}-\d{5}$/.test(g.n)));
  const ledger = await one(db, "select count(*) as n from public.batch_quantity_ledger");
  await expectError("quantity ledger is append-only", null, async (tx) => {
    await tx.query("reset role");
    await tx.query("delete from public.batch_quantity_ledger");
  }, /append-only/);
  check("quantity ledger has entries for every movement", Number(ledger.n) > 30);


  // ---- Client flow (14 Nov): truck straight into tanks, pair lot steams into its dryer ----
  console.log("\nClient flow: trucks to tanks, pair lots, 3 feed tanks");
  check("three mill feed tanks", !!eq["MFT-3"] || !!(await one(db, "select id from public.production_equipment where code = 'MFT-3'")));
  const newTruck = async (rst, vehicle, variety = ids.IR64) => {
    const tk = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
               values ($1, $2, $3, 'inbound', 28000, '2026-10-12 08:00+05:30') returning *`, [PLANT, rst, vehicle]));
    await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 12000)", [tk.id]));
    const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set supplier_id = $2, location_id = $3 where id = $1", [qid, party["Kaveri Agro"], loc["YARD-A"]]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received) values ($1, 1, $2, 14, 320)", [qid, variety]);
      await tx.query("select public.submit_qc_inbound($1)", [qid]);
    });
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));
    return (await one(db, "select id from public.qc_inbound_lines where qc_id = $1", [qid])).id;
  };
  const line2 = await newTruck(301, "HR 55 AA 3010");
  const waiting = await as(users.soaking_operator, (tx) => all(tx, "select qc_line_id from public.production_receivable_lines()"));
  check("soaking operator sees trucks waiting for a tank", waiting.some((w) => w.qc_line_id === line2));
  const soakFromTruck = (tank, lineId, kg, at, req = null) =>
    as(users.soaking_operator, (tx) => one(tx, "select public.start_soaking_from_trucks($1, $2::jsonb, $3, $4) as id",
      [eq[tank], JSON.stringify([{ qc_line_id: lineId, qty_kg: kg }]), at, req])).then((r) => r.id);
  const reqT = randomUUID();
  const t3 = await soakFromTruck("TANK-3", line2, 8000, "2026-10-12 09:00+05:30", reqT);
  const t3retry = await soakFromTruck("TANK-3", line2, 8000, "2026-10-12 09:00+05:30", reqT);
  const t4 = await soakFromTruck("TANK-4", line2, 8000, "2026-10-12 09:10+05:30");
  const rcv2 = await one(db, "select b.id, b.batch_no, b.status from public.production_batches b where b.source_qc_line_id = $1", [line2]);
  check("truck loaded straight into Tanks 3 and 4 (receipt created automatically, once)", !!rcv2 && rcv2.status === "consumed" && t3retry === t3
    && Number((await one(db, "select count(*) as n from public.production_batches where source_qc_line_id = $1", [line2])).n) === 1);
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-12 21:00+05:30')", [t3]));
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-12 21:10+05:30')", [t4]));
  const lot = await start("steaming_operator", "steaming", eq.STEAMER, [{ batch_id: t3 }, { batch_id: t4 }], { at: "2026-10-12 21:30+05:30" });
  const LOT = await batch(lot);
  check("tank pair 3+4 becomes one LOT", /^LOT-\d{4}-\d{5}$/.test(LOT.batch_no) && LOT.pair_no === 2, LOT.batch_no);
  const d2 = (await as(users.steaming_operator, (tx) => one(tx, "select public.finish_steaming_to_dryer($1, '2026-10-12 23:30+05:30') as id", [lot]))).id;
  const d2retry = (await as(users.steaming_operator, (tx) => one(tx, "select public.finish_steaming_to_dryer($1) as id", [lot]))).id;
  const D2 = await batch(d2);
  check("finishing steaming loads Dryer 2 in the same step (safe to retry)", D2.stage === "drying" && D2.equipment_id === eq["DRYER-2"] && D2.status === "running" && d2retry === d2 && (await batch(lot)).status === "consumed");
  const line3 = await newTruck(302, "HR 55 AA 3020");
  const t3b = await soakFromTruck("TANK-3", line3, 8000, "2026-10-13 09:00+05:30");
  const t4b = await soakFromTruck("TANK-4", line3, 8000, "2026-10-13 09:10+05:30");
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-13 21:00+05:30')", [t3b]));
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-13 21:10+05:30')", [t4b]));
  await expectError("next lot cannot steam into a dryer that is still full", users.steaming_operator,
    (tx) => tx.query("select public.start_steaming_lot($1::uuid[], $2)", [[t3b, t4b], eq["DRYER-2"]]), /DRYER_BUSY/);
  const anc2 = await as(users.management, (tx) => all(tx, "select distinct b.stage, b.batch_no from public.trace_ancestors($1) a join public.production_batches b on b.id = a.batch_id", [d2]));
  check("dryer batch still traces to its truck without pre-cleaning", anc2.some((a) => a.batch_no === rcv2.batch_no) && !anc2.some((a) => a.stage === "precleaning") && anc2.filter((a) => a.stage === "soaking").length === 2);


  // Rounding leftovers (< 1 kg) count as used up.
  const line4 = await newTruck(303, "HR 55 AA 3030");
  const t5 = await as(users.soaking_operator, (tx) => one(tx, "select public.start_soaking_from_trucks($1, $2::jsonb, '2026-10-14 09:00+05:30') as id",
    [eq["TANK-5"], JSON.stringify([{ qc_line_id: line4, qty_kg: 15999.85 }])])).then((r) => r.id);
  const r4 = await one(db, "select status from public.production_batches where source_qc_line_id = $1", [line4]);
  check("a truck with only grams left counts as fully loaded", r4.status === "consumed" && !!t5, r4.status);


  // Flexible dryers (client, 14 Nov): any tanks, any free dryer.
  await as(users.soaking_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-14 21:00+05:30')", [t5]));
  const lone = (await as(users.steaming_operator, (tx) => one(tx, "select public.start_steaming_lot($1::uuid[], $2, '2026-10-14 21:30+05:30') as id", [[t5], eq["DRYER-1"]]))).id;
  const LONE = await batch(lone);
  check("a single tank (Tank 5) can be steamed as its own lot", LONE.batch_no.startsWith("LOT-") && LONE.pair_no === null && LONE.target_dryer_id === eq["DRYER-1"]);
  await expectError("a dryer promised to a steaming lot can't be given to another", users.steaming_operator,
    (tx) => tx.query("select public.start_steaming_lot($1::uuid[], $2)", [[t3b, t4b], eq["DRYER-1"]]), /DRYER_BUSY|BUSY/);
  const d1 = (await as(users.steaming_operator, (tx) => one(tx, "select public.finish_steaming_to_dryer($1, '2026-10-14 22:30+05:30') as id", [lone]))).id;
  check("Tank 5 lot goes into Dryer 1 (no fixed pairing)", (await batch(d1)).equipment_id === eq["DRYER-1"]);
  const mixLot = (await as(users.steaming_operator, (tx) => one(tx, "select public.start_steaming_lot($1::uuid[], $2, '2026-10-14 22:45+05:30') as id", [[t3b, t4b], eq["DRYER-3"]]))).id;
  check("Tanks 3 + 4 can go to Dryer 3 when Dryer 2 is full", (await batch(mixLot)).target_dryer_id === eq["DRYER-3"]);
  const dryerNames = await all(db, "select name from public.production_equipment where kind = 'dryer' order by number");
  check("dryers are named without fixed tanks", dryerNames.map((d) => d.name).join() === "Dryer 1,Dryer 2,Dryer 3");
  await db.query("update public.varieties set std_tank_kg = 16500 where code = 'IR64'");
  const line5 = await newTruck(304, "HR 55 AA 3040");
  const std = await as(users.soaking_operator, (tx) => one(tx, "select std_tank_kg from public.production_receivable_lines() where qc_line_id = $1", [line5]));
  check("standard weight per tank comes with the waiting truck", Number(std.std_tank_kg) === 16500);


  // One-click soaking from the unloaded total (client, 14 Nov, third round).
  console.log("\nSoaking from the unloaded total (standard weight per tank)");
  const waitingKg = async (code) => {
    const rows = await as(users.soaking_operator, (tx) => all(tx, "select s.waiting_kg from public.unloaded_paddy_summary() s join public.varieties v on v.id = s.variety_id where v.code = $1", [code]));
    return Number(rows[0]?.waiting_kg ?? 0);
  };
  const w0 = await waitingKg("IR64");
  const soakStd = (tank, code, at) => as(users.soaking_operator, async (tx) => {
    const vId = (await one(tx, "select id from public.varieties where code = $1", [code])).id;
    return (await one(tx, "select public.start_soaking_standard($1, $2, $3) as id", [eq[tank], vId, at])).id;
  });
  const tPart = await soakStd("TANK-6", "IR64", "2026-10-15 09:00+05:30");
  const PART = await batch(tPart);
  check("unloaded total shown per variety", w0 >= 16000, w0);
  check("start soaking takes what is waiting when less than a full tank (part tank noted)", Number(PART.input_kg) === w0 && /Part tank/.test(PART.remarks ?? ""), `${PART.input_kg} ${PART.remarks}`);
  check("unloaded total goes down to zero", (await waitingKg("IR64")) === 0);
  const lineA = await newTruck(305, "HR 55 AA 3050");
  const lineB = await newTruck(306, "HR 55 AA 3060");
  check("two more trucks add to the total", (await waitingKg("IR64")) === 32000);
  const tFull = await soakStd("TANK-1", "IR64", "2026-10-15 10:00+05:30");
  const FULL = await batch(tFull);
  const fromTrucks = await all(db, "select p.source_qc_line_id, i.qty_kg from public.batch_inputs i join public.production_batches p on p.id = i.parent_id where i.child_id = $1 order by i.qty_kg desc", [tFull]);
  check("one click fills a tank with the standard 165 q, oldest truck first", Number(FULL.input_kg) === 16500 && fromTrucks.length === 2
    && fromTrucks[0].source_qc_line_id === lineA && Number(fromTrucks[0].qty_kg) === 16000 && Number(fromTrucks[1].qty_kg) === 500, JSON.stringify(fromTrucks));
  check("unloaded total is reduced by exactly one tank (320 q - 165 q = 155 q)", (await waitingKg("IR64")) === 15500);
  const tRest = await soakStd("TANK-2", "IR64", "2026-10-15 10:30+05:30");
  check("next tank continues from the part-used truck", Number((await batch(tRest)).input_kg) === 15500 && (await waitingKg("IR64")) === 0 && !!lineB);
  await expectError("no standard weight set: clear message", users.soaking_operator, async (tx) => {
    const vId = (await one(tx, "select id from public.varieties where code = 'PB1121'")).id;
    await tx.query("select public.start_soaking_standard($1, $2)", [eq["TANK-6"], vId]);
  }, /NO_STANDARD_WEIGHT/);
  await db.query("update public.varieties set std_tank_kg = 16000 where code = 'PB1121'");
  await expectError("nothing unloaded for that variety: clear message", users.soaking_operator, async (tx) => {
    const vId = (await one(tx, "select id from public.varieties where code = 'PB1121'")).id;
    await tx.query("select public.start_soaking_standard($1, $2)", [eq["TANK-4"], vId]);
  }, /NOTHING_UNLOADED|EQUIPMENT_BUSY/);
  await expectError("milling operator cannot start soaking", users.milling_operator, async (tx) => {
    const vId = (await one(tx, "select id from public.varieties where code = 'IR64'")).id;
    await tx.query("select public.start_soaking_standard($1, $2)", [eq["TANK-4"], vId]);
  }, /PERMISSION_DENIED/);


  // Soaking stop -> dryer filling -> dryer start/stop -> own feed tank -> milling by dryer (client, 4th round).
  console.log("\nSoaking stop, dryer start/stop, feed tanks, milling by dryer");
  const stopDryer = (id, moist, at) => as(users.drying_operator, (tx) => one(tx, "select public.stop_dryer($1, $2, null, $3) as id", [id, moist, at])).then((r) => r.id);
  await expectError("dryer stop needs the unload moisture", users.drying_operator, (tx) => tx.query("select public.stop_dryer($1, null)", [d1]), /moisture/);
  const feed1 = await stopDryer(d1, 13.2, "2026-10-15 11:00+05:30");
  const FEED1 = await batch(feed1);
  check("dryer stop records moisture and unloads into its own feed tank (Dryer 1 -> Feed tank 1)",
    FEED1.stage === "mill_feed" && FEED1.equipment_id === eq["MFT-1"] && Number((await batch(d1)).moisture_pct) === 13.2 && (await batch(d1)).status === "consumed");
  const stopSoak = (id, dryer, at) => as(users.soaking_operator, (tx) => one(tx, "select public.stop_soaking_to_dryer($1, $2, $3) as id", [id, eq[dryer], at])).then((r) => r.id);
  // Finish the lot still steaming from the old flow (it goes into Dryer 3).
  await as(users.steaming_operator, (tx) => tx.query("select public.finish_steaming_to_dryer($1, '2026-10-15 20:00+05:30')", [mixLot]));
  const lotA = await stopSoak(tPart, "DRYER-1", "2026-10-15 21:00+05:30");
  const lotB = await stopSoak(tFull, "DRYER-1", "2026-10-15 22:00+05:30");
  const lotARetry = await stopSoak(tPart, "DRYER-1", "2026-10-15 21:00+05:30");
  const LOTA = await batch(lotA);
  check("soaking stop goes through steaming (LOT) into the chosen dryer", LOTA.stage === "steaming" && LOTA.status === "completed" && LOTA.target_dryer_id === eq["DRYER-1"]
    && (await batch(tPart)).status === "consumed" && lotARetry === lotA);
  const filling = await as(users.management, (tx) => all(tx, "select * from public.dryer_filling() where dryer_id = $1", [eq["DRYER-1"]]));
  check("second tank into the same dryer joins the first tank's lot", lotB === lotA, `${lotA} ${lotB}`);
  check("Dryer 1 shows as filling with two tanks in one lot", Number(filling[0]?.lots) === 1 && Number(filling[0]?.tanks) === 2 && Number(filling[0]?.filling_kg) === Number(PART.input_kg) + 16500, JSON.stringify(filling));
  const dStart = (await as(users.drying_operator, (tx) => one(tx, "select public.start_dryer($1, '2026-10-15 22:30+05:30') as id", [eq["DRYER-1"]]))).id;
  const DS = await batch(dStart);
  check("dryer start takes everything filled into it", DS.stage === "drying" && DS.status === "running" && Number(DS.input_kg) === Number(PART.input_kg) + 16500);
  await expectError("a drying dryer cannot take another tank", users.soaking_operator,
    (tx) => tx.query("select public.stop_soaking_to_dryer($1, $2)", [tRest, eq["DRYER-1"]]), /DRYER_BUSY/);
  await expectError("dryer start with nothing loaded: clear message", users.drying_operator,
    (tx) => tx.query("select public.start_dryer($1)", [eq["DRYER-1"]]), /NOTHING_IN_DRYER|EQUIPMENT_BUSY/);
  await stopDryer(dStart, 12.8, "2026-10-16 11:00+05:30");
  const waitingFeed = await as(users.milling_operator, (tx) => all(tx, "select * from public.feed_tanks_waiting() where dryer_no = 1"));
  check("feed tank 1 holds both dryer loads for the mill", Number(waitingFeed[0]?.lots) === 2, JSON.stringify(waitingFeed));
  const mill2 = (await as(users.milling_operator, (tx) => one(tx, "select public.start_milling_from_dryer(1, $1, '2026-10-16 12:00+05:30') as id", [eq["MILL-1"]]))).id;
  const M2 = await batch(mill2);
  const m2in = await all(db, "select count(*) as n from public.batch_inputs where child_id = $1", [mill2]);
  check("milling operator starts milling with the 'Dryer 1' button (no authorisation needed)", M2.stage === "milling" && Number(m2in[0].n) === 2 && !M2.authorization_reason);
  await expectError("milling from an empty feed tank: clear message", users.milling_operator,
    (tx) => tx.query("select public.start_milling_from_dryer(3, $1)", [eq["MILL-1"]]), /NOTHING_IN_FEED_TANK/);
  const anc3 = await as(users.management, (tx) => all(tx, "select distinct b.stage from public.trace_ancestors($1) a join public.production_batches b on b.id = a.batch_id", [mill2]));
  check("milling still traces back to the trucks", ["receipt", "soaking", "steaming", "drying", "mill_feed"].every((st) => anc3.some((a) => a.stage === st)));

  // Tank pairs share one steaming lot number (client decision, 16 Nov).
  console.log("\nTank pairs share one lot number");
  await newTruck(401, "HR 55 AB 4010");
  await newTruck(402, "HR 55 AB 4020");
  await newTruck(403, "HR 55 AB 4030");
  await db.query("update public.varieties set std_tank_kg = 15000 where code = 'PB1121'");
  await newTruck(404, "HR 55 AB 4040", ids.PB1121);
  const p3 = await soakStd("TANK-3", "IR64", "2026-10-17 08:00+05:30");
  const p4 = await soakStd("TANK-4", "IR64", "2026-10-17 08:10+05:30");
  const p5 = await soakStd("TANK-5", "IR64", "2026-10-17 08:20+05:30");
  const p6 = await soakStd("TANK-6", "PB1121", "2026-10-17 08:30+05:30");
  const lotX = await stopSoak(p3, "DRYER-1", "2026-10-17 20:00+05:30");
  const lotX2 = await stopSoak(p4, "DRYER-1", "2026-10-17 20:40+05:30");
  const lotY = await stopSoak(p5, "DRYER-1", "2026-10-17 21:20+05:30");
  const lotZ = await stopSoak(p6, "DRYER-1", "2026-10-17 22:00+05:30");
  const lotX2retry = await stopSoak(p4, "DRYER-1", "2026-10-17 20:40+05:30");
  const X = await batch(lotX);
  const xIn = await all(db, "select parent_id, qty_kg from public.batch_inputs where child_id = $1", [lotX]);
  const want = Number((await batch(p3)).input_kg) + Number((await batch(p4)).input_kg);
  check("Tank 3 + Tank 4 into Dryer 1 share one LOT number (pair 2)", lotX2 === lotX && X.pair_no === 2 && xIn.length === 2 && /^LOT-/.test(X.batch_no), `${X.batch_no} pair ${X.pair_no}`);
  check("pair lot quantity is both tanks together", Number(X.input_kg) === want && Number(X.output_kg) === want && Number(await one(db, "select public.batch_available_kg($1) as a", [lotX]).then((r) => r.a)) === want, `${X.input_kg} ${want}`);
  const xOut = await one(db, "select sum(qty_kg) as s from public.batch_quantity_ledger where batch_id = $1 and entry = 'output'", [lotX]);
  check("ledger records the second tank's steamed output", Number(xOut.s) === want, xOut.s);
  check("a third tank starts the next lot", lotY !== lotX && (await batch(lotY)).pair_no === null);
  check("a different variety never joins another variety's lot", lotZ !== lotY && lotZ !== lotX);
  check("stopping the same tank again is safe (returns its lot)", lotX2retry === lotX);
  check("each tank is fully moved into its lot", (await batch(p3)).status === "consumed" && (await batch(p4)).status === "consumed");
  const xEvents = await all(db, "select event_type from public.batch_events where batch_id = $1", [lotX]);
  check("lot timeline shows the second tank joining", xEvents.some((e) => e.event_type === "tank_added"));
  const fill2 = await as(users.management, (tx) => one(tx, "select * from public.dryer_filling() where dryer_id = $1", [eq["DRYER-1"]]));
  check("Dryer 1 filling: 3 lots holding 4 tanks", Number(fill2.lots) === 3 && Number(fill2.tanks) === 4, JSON.stringify(fill2));
  const dPair = (await as(users.drying_operator, (tx) => one(tx, "select public.start_dryer($1, '2026-10-17 22:30+05:30') as id", [eq["DRYER-1"]]))).id;
  check("dryer start takes all three lots", Number((await batch(dPair)).input_kg) === Number(fill2.filling_kg));
  const p4desc = await as(users.management, (tx) => all(tx, "select batch_id from public.trace_descendants($1)", [p4]));
  check("second tank traces forward through the shared lot to the dryer", p4desc.some((r) => r.batch_id === lotX) && p4desc.some((r) => r.batch_id === dPair));

  // Standard recovery per variety (rice grades and by-products).
  check("by-products include Polish, Broken, Rejection", (await all(db, "select code from public.rice_grades where kind = 'by_product'")).map((r) => r.code).sort().join() === "BROKEN,POLISH,REJECTION,RESORT");
  await as(users.production_manager, (tx) => tx.query(
    "insert into public.variety_output_standards (variety_id, grade_id, std_pct, min_pct, max_pct) values ($1, $2, 30, 28, 32)", [ids.IR64, grade.WAND1]));
  await as(users.production_manager, (tx) => tx.query("update public.variety_output_standards set std_pct = 31, max_pct = 33 where variety_id = $1 and grade_id = $2", [ids.IR64, grade.WAND1]));
  const stdRow = await one(db, "select std_pct, max_pct from public.variety_output_standards where variety_id = $1 and grade_id = $2", [ids.IR64, grade.WAND1]);
  check("production manager sets and edits a variety's standard recovery", Number(stdRow.std_pct) === 31 && Number(stdRow.max_pct) === 33);
  await expectError("milling operator cannot change standards", users.milling_operator, (tx) => tx.query(
    "insert into public.variety_output_standards (variety_id, grade_id, std_pct) values ($1, $2, 10)", [ids.IR64, grade.BROKEN]), /row-level security/);
  await expectError("range must contain the standard", users.production_manager, (tx) => tx.query(
    "insert into public.variety_output_standards (variety_id, grade_id, std_pct, min_pct) values ($1, $2, 10, 12)", [ids.IR64, grade.BROKEN]), /check constraint/);
  const stdAudit = await one(db, "select count(*) as n from public.audit_log where table_name = 'variety_output_standards'");
  check("standard changes are audited", Number(stdAudit.n) >= 2);

  // Milling output from the standard recovery (client, 16 Nov): the operator does not enter it.
  console.log("\nMilling output from the standard recovery");
  const M2in = Number((await batch(mill2)).input_kg);
  const est1 = await as(users.milling_operator, (tx) => one(tx, "select public.milling_standard_output_kg($1) as kg", [mill2]));
  check("standard output = input x the variety's rice-grade standards (31%)", Number(est1.kg) === Math.round(M2in * 31) / 100, `${est1.kg} vs ${M2in}`);
  await as(users.production_manager, (tx) => tx.query("delete from public.variety_output_standards where variety_id = $1", [ids.IR64]));
  const yieldPct = Number((await one(db, "select est_yield_pct from public.varieties where id = $1", [ids.IR64])).est_yield_pct);
  const est2 = await as(users.milling_operator, (tx) => one(tx, "select public.milling_standard_output_kg($1) as kg", [mill2]));
  check("no standard set: falls back to the variety's estimated yield %", Number(est2.kg) === Math.round(M2in * yieldPct) / 100, `${est2.kg} ${yieldPct}%`);
  await as(users.production_manager, (tx) => tx.query(
    "insert into public.variety_output_standards (variety_id, grade_id, std_pct) values ($1, $2, 31)", [ids.IR64, grade.WAND1]));
  await as(users.milling_operator, (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-16 17:00+05:30')", [mill2]));
  const M2done = await batch(mill2);
  check("milling stops without an output: calculated from the standard and marked as an estimate",
    M2done.status === "completed" && Number(M2done.output_kg) === Number(est1.kg) && M2done.output_qty_status === "estimated", `${M2done.output_kg} ${M2done.output_qty_status}`);
  const m2ev = await one(db, "select note from public.batch_events where batch_id = $1 and event_type = 'completed'", [mill2]);
  check("timeline says the rice output came from the standard", /standard recovery/.test(m2ev.note ?? ""), m2ev.note);
  await stopDryer(dPair, 13, "2026-10-18 10:00+05:30");
  const mill3 = (await as(users.milling_operator, (tx) => one(tx, "select public.start_milling_from_dryer(1, $1, '2026-10-18 11:00+05:30') as id", [eq["MILL-1"]]))).id;
  await expectError("mixed-variety batch with no clear variety: asks for the output instead of guessing", users.milling_operator,
    (tx) => tx.query("select public.complete_production_batch($1, null, 0, null, '2026-10-18 15:00+05:30')", [mill3]), /NO_RECOVERY_STANDARD/);
  await as(users.milling_operator, (tx) => tx.query("select public.complete_production_batch($1, 20000, 0, null, '2026-10-18 15:00+05:30')", [mill3]));
  const M3 = await batch(mill3);
  check("an entered output is still accepted and marked as entered", Number(M3.output_kg) === 20000 && M3.output_qty_status === "entered", M3.output_qty_status);

  // =========================================================================
  {
  // Accounts and Tally export (client, 17 Nov).
  console.log("\nAccounts: ledgers, payments, Tally export");
  {
    const id = randomUUID();
    users.accountant = id;
    await db.query("insert into auth.users (id, email) values ($1, 'accountant@test.local')", [id]);
    await db.query("update public.profiles set role = 'accountant', plant_id = $2 where id = $1", [id, PLANT]);
  }
  const vouchers = (who) => as(who, (tx) => all(tx, "select * from public.accounting_vouchers(null, null)"));
  check("operators cannot see accounts", (await vouchers(users.qc_unloading)).length === 0);
  // A truck through a broker, without a purchase order (so no rate yet).
  const brk = await one(db, "insert into public.brokers (name) values ('Test Broker') returning id");
  const truckB = await as(users.weighbridge_operator, (tx) =>
    one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
             values ($1, 501, 'HR 55 AC 5010', 'inbound', 28000, '2026-10-20 08:00+05:30') returning *`, [PLANT]));
  await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 12000)", [truckB.id]));
  const qB = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [truckB.id]))).id;
  await as(users.qc_unloading, async (tx) => {
    await tx.query("update public.qc_inbound set supplier_id = $2, broker_id = $3, location_id = $4 where id = $1", [qB, party["Kaveri Agro"], brk.id, loc["YARD-A"]]);
    await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received) values ($1, 1, $2, 14, 320)", [qB, ids.IR64]);
    await tx.query("select public.submit_qc_inbound($1)", [qB]);
  });
  await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qB]));
  const lineB = await one(db, "select id, accepted_kg from public.qc_inbound_lines where qc_id = $1", [qB]);
  let vs = await vouchers(users.accountant);
  const pur = () => vs.find((v) => v.voucher_key === "PUR:" + qB);
  check("posted truck without a PO appears as a Purchase needing a rate", pur()?.vtype === "Purchase" && pur()?.problem === "Rate missing" && pur()?.party_name === "Kaveri Agro", JSON.stringify(pur()));
  await expectError("operators cannot fill rates", users.qc_unloading,
    (tx) => tx.query("select public.set_voucher_override('purchase', $1, null, 2400)", [lineB.id]), /PERMISSION_DENIED/);
  await as(users.accountant, (tx) => tx.query("select public.set_voucher_override('purchase', $1, null, 2400)", [lineB.id]));
  vs = await vouchers(users.accountant);
  const purAmt = Math.round(Number(lineB.accepted_kg) / 100 * 2400 * 100) / 100;
  check("purchase amount = accepted q x rate, ready for Tally", pur()?.problem === null && Number(pur()?.amount) === purAmt, `${pur()?.amount} vs ${purAmt}`);
  check("no broker commission until a rate is set", !vs.some((v) => v.voucher_key === "BRK:" + qB));
  await as(users.accountant, (tx) => tx.query("select public.set_tally_ledger(null, $1, 'Test Broker A/c', 5)", [brk.id]));
  vs = await vouchers(users.accountant);
  const bv = vs.find((v) => v.voucher_key === "BRK:" + qB);
  check("broker commission Journal = accepted q x Rs 5", bv?.vtype === "Journal" && Number(bv.amount) === Math.round(Number(lineB.accepted_kg) / 100 * 5 * 100) / 100 && bv.ledger_name === "Test Broker A/c", JSON.stringify(bv));
  // Sales: the dispatch posted earlier has sales-order lines (customer known) but no rate.
  const sal = vs.find((v) => v.voucher_key.startsWith("SAL:" + oq));
  check("posted dispatch appears as a Sales voucher with the customer from the sales order", sal?.vtype === "Sales" && sal?.problem === "Rate missing" && !!sal?.party_id, JSON.stringify(sal));
  for (const l of await all(db, "select id from public.qc_outbound_lines where qc_id = $1", [oq])) {
    await as(users.accountant, (tx) => tx.query("select public.set_voucher_override('sales', $1, null, 3200)", [l.id]));
  }
  vs = await vouchers(users.accountant);
  const sal2 = vs.find((v) => v.voucher_key.startsWith("SAL:" + oq));
  check("sales amount = qty x rate once rates are filled", sal2?.problem === null && Number(sal2.amount) > 0, JSON.stringify(sal2));
  // Payments.
  const bank = await as(users.accountant, (tx) => one(tx, "insert into public.bank_accounts (name, tally_ledger, account_last4) values ('HDFC Current', 'HDFC Bank', '1234') returning id"));
  const pay = (args) => as(users.accountant, (tx) => one(tx, "select public.record_payment($1, $2, $3, $4, $5, $6, $7, $8, null, $9) as id", args)).then((r) => r.id);
  await expectError("NEFT payment needs the UTR", users.accountant,
    (tx) => tx.query("select public.record_payment('payment', $1, null, $2, 100000, '2026-10-21', 'NEFT', null)", [party["Kaveri Agro"], bank.id]), /reference/);
  await expectError("cash entries cannot use a bank account", users.accountant,
    (tx) => tx.query("select public.record_payment('payment', $1, null, $2, 1000, '2026-10-21', 'Cash', null)", [party["Kaveri Agro"], bank.id]), /Cash entries/);
  await expectError("receipts cannot be from a broker", users.accountant,
    (tx) => tx.query("select public.record_payment('receipt', null, $1, $2, 1000, '2026-10-21', 'NEFT', 'X1')", [brk.id, bank.id]), /brokers/);
  await expectError("management can view but not record payments", users.management,
    (tx) => tx.query("select public.record_payment('payment', $1, null, $2, 1000, '2026-10-21', 'NEFT', 'X2')", [party["Kaveri Agro"], bank.id]), /PERMISSION_DENIED/);
  const req = randomUUID();
  const p1 = await pay(["payment", party["Kaveri Agro"], null, bank.id, 100000, "2026-10-21", "NEFT", "UTR123", req]);
  const p1again = await pay(["payment", party["Kaveri Agro"], null, bank.id, 100000, "2026-10-21", "NEFT", "UTR123", req]);
  check("payment recorded once even if the button is pressed twice", p1 === p1again && /^PAY-\d{5}$/.test((await one(db, "select voucher_no from public.payments where id = $1", [p1])).voucher_no));
  const led = await as(users.management, (tx) => all(tx, "select * from public.party_ledger($1, null)", [party["Kaveri Agro"]]));
  const purRow = led.find((r) => r.voucher_key === "PUR:" + qB);
  const payRow = led.find((r) => r.voucher_key === "PAY:" + p1);
  const last = led.at(-1);
  const expectBal = led.reduce((a, r) => a + Number(r.debit) - Number(r.credit), 0);
  check("party ledger: purchase is a credit, payment a debit, running balance adds up",
    Number(purRow?.credit) === purAmt && Number(payRow?.debit) === 100000 && Math.abs(Number(last.balance) - expectBal) < 0.01, JSON.stringify({ purRow, payRow, last }));
  const bal = await as(users.management, (tx) => one(tx, "select * from public.party_balances() where party_id = $1", [party["Kaveri Agro"]]));
  check("outstanding per party matches the ledger", Math.abs(Number(bal.balance) - expectBal) < 0.01, bal.balance);
  // Export to Tally.
  const keys = ["PUR:" + qB, "BRK:" + qB, sal2.voucher_key, "PAY:" + p1, "PUR:does-not-exist"];
  const ex = (await as(users.accountant, (tx) => one(tx, "select public.mark_tally_exported($1::text[], '2026-10-01', '2026-10-31') as id", [keys]))).id;
  const EX = await one(db, "select * from public.tally_exports where id = $1", [ex]);
  check("export logs only the ready entries (4 of 5 keys)", EX.voucher_count === 4 && /^TLY-\d{5}$/.test(EX.export_no), JSON.stringify(EX));
  await expectError("the same entries cannot be exported twice", users.accountant,
    (tx) => tx.query("select public.mark_tally_exported($1::text[], null, null)", [keys]), /NOTHING_TO_EXPORT/);
  vs = await vouchers(users.accountant);
  check("exported entries show their export number", vs.filter((v) => keys.includes(v.voucher_key)).every((v) => v.export_no === EX.export_no));
  await expectError("rates cannot change after export", users.accountant,
    (tx) => tx.query("select public.set_voucher_override('purchase', $1, null, 2500)", [lineB.id]), /ALREADY_EXPORTED/);
  await as(users.accountant, (tx) => tx.query("select public.cancel_payment($1, 'Entered twice')", [p1]));
  vs = await vouchers(users.accountant);
  const cp = vs.find((v) => v.voucher_key === "PAY:" + p1);
  check("a payment cancelled after export stays listed as cancelled (so Tally can be corrected)", cp?.source_status === "cancelled" && cp?.export_no === EX.export_no);
  const led2 = await as(users.accountant, (tx) => all(tx, "select * from public.party_ledger($1, null)", [party["Kaveri Agro"]]));
  check("cancelled payment drops out of the party ledger", !led2.some((r) => r.voucher_key === "PAY:" + p1));
  await as(users.admin, (tx) => tx.query("delete from public.payments where id = $1", [p1]));
  {
    let msg = "";
    try { await db.query("delete from public.payments where id = $1", [p1]); } catch (e) { msg = e.message; }
    check("payments cannot be deleted even by the database owner", /cannot be deleted/.test(msg), msg);
  }
  check("payments cannot be deleted (still there after a delete attempt)", !!(await one(db, "select id from public.payments where id = $1", [p1])));
  await expectError("operators cannot read payments", users.qc_unloading,
    async (tx) => { const r = await all(tx, "select * from public.payments"); if (!r.length) throw new Error("row-level: none visible"); }, /row-level/);

  }

  console.log("\nPurchase slip (client sample: RST 139, Annapurna Trading Co, 01 Nov 2026)");
  {
    const v = await one(db, "insert into public.varieties (code, name) values ('HYB', 'Hybrid Paddy') returning id");
    const ann = await one(db, "insert into public.parties (name, kind) values ('Annapurna Trading Co', 'supplier') returning id");
    const sachin = await one(db, "insert into public.brokers (name, phone) values ('Sachin', '98765 43210') returning id");
    const godown = await one(db, "insert into public.locations (plant_id, code, name, kind) values ($1, 'SFDJ', 'SFDJ', 'raw_store') returning id", [PLANT]);
    const sauda = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id, broker_id) values ($1, $2, $3) returning *", [PLANT, ann.id, sachin.id]);
      const l = await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 50000, 2175) returning *", [p.id, v.id]);
      return { ...p, line: l.id };
    });
    const tk = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, vehicle_type, direction, gross_kg, weighed_at)
               values ($1, 139, 'TT', 'Tractor trolley', 'inbound', 16540, now() - interval '2 hours') returning *`, [PLANT]));
    const found = await as(users.qc_unloading, (tx) => all(tx, "select * from public.purchase_qc_search('139')"));
    check("purchaser finds the truck by RST with vehicle, gross and type",
      found.some((r) => r.ticket_id === tk.id && Number(r.gross_kg) === 16540 && r.vehicle_type === "Tractor trolley"), JSON.stringify(found));
    const bySauda = await as(users.qc_unloading, (tx) => all(tx, "select * from public.purchase_qc_search($1)", [sauda.po_no]));
    check("…and by sauda (purchase order) number", bySauda.some((r) => r.ticket_id === tk.id));
    check("operators outside QC get nothing from the search", (await as(users.foreman, (tx) => all(tx, "select * from public.purchase_qc_search('139')"))).length === 0);

    const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query(`update public.qc_inbound set supplier_id = $2, broker_id = $3, location_id = $4, bag_status = 'returned',
                      claim_details = '20q*30 paper & Palledari', claim_amount = 950 where id = $1`, [qid, ann.id, sachin.id, godown.id]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received) values ($1, 1, $2, $3, 16.2, 275)", [qid, v.id, sauda.line]);
      await tx.query("select public.submit_qc_inbound($1)", [qid]);
    });
    await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 5530)", [tk.id]));
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));

    const slipOf = (who) => as(who, (tx) => one(tx, "select * from public.purchase_slips where qc_id = $1 and status <> 'cancelled'", [qid]));
    const linesOf = (who, id) => as(who, (tx) => all(tx, "select * from public.purchase_slip_lines where slip_id = $1 order by sort_order", [id]))
      .then((ls) => Object.fromEntries(ls.map((l) => [l.code ?? l.label, l])));
    let S = await slipOf(users.accountant);
    check("posting the QC builds the slip automatically", !!S && S.status === "draft" && /^PS-\d{5}$/.test(S.slip_no), JSON.stringify(S));
    check("slip header: RST 139, TT, Hybrid Paddy, 275 bags, 110.10 q @ 2175 = 239468",
      S.rst === 139 && S.vehicle_no === "TT" && S.variety === "Hybrid Paddy" && S.bags_total === 275 && Number(S.net_kg) === 11010 &&
      Number(S.rate_per_qtl) === 2175 && Number(S.amount) === 239468, JSON.stringify(S));
    let L = await linesOf(users.accountant, S.id);
    check("Khad waits to be entered after unloading", L.khad?.pending === true && Number(L.khad.amount) === 0);
    await expectError("slip cannot be finalised while Khad is pending", users.accountant,
      (tx) => tx.query("select public.finalize_purchase_slip($1)", [S.id]), /Khad/);
    await expectError("an unloading QC operator cannot enter Khad", users.qc_unloading,
      (tx) => tx.query("select public.set_slip_khad($1, 9)", [S.id]), /PERMISSION_DENIED/);
    await expectError("Khad cannot be typed as a rate on the line", users.accountant,
      (tx) => tx.query("select public.enter_slip_deduction($1, 1)", [L.khad.id]), /khad reading/);
    // 9% khad: 8% is free, so 1 point above the band = 1% of the amount.
    await as(users.management, (tx) => tx.query("select public.set_slip_khad($1, 9, 'next day')", [S.id]));
    S = await slipOf(users.accountant);
    L = await linesOf(users.accountant, S.id);
    const amt = (c) => Number(L[c]?.amount);
    check("deductions match the paper slip: CD 4789, Khad 2395, moisture 479, dhalta 2395, brokerage 771, claim 950, unloading 1101, TDS 239, RTGS 200",
      amt("cash_discount") === 4789 && amt("khad") === 2395 && amt("moisture") === 479 && Number(L.moisture.rate) === 0.2 &&
      amt("dhalta") === 2395 && Number(L.dhalta.rate) === 1 && amt("brokerage") === 771 && amt("claim") === 950 &&
      amt("unloading") === 1101 && amt("tds") === 239 && amt("rtgs") === 200, JSON.stringify(Object.values(L).map((l) => [l.code, l.rate, l.amount])));
    check("net payable 226149 (as on the paper slip)", Number(S.net_payable) === 226149, S.net_payable);
    check("khad reading stored on the slip", Number(S.khad_pct) === 9, S.khad_pct);

    // Khad bands: free up to 8%, then 1% of the amount per point.
    const kp = async (k, free = 8, per = 1) => (await one(db, "select public.slip_khad_pct($1, $2::jsonb) as p",
      [k, JSON.stringify({ khad_free_pct: free, khad_per_point: per })])).p;
    check("khad 8% is free", Number(await kp(8)) === 0 && Number(await kp(5)) === 0);
    check("khad 9% = 1%, 10% = 2%, 12.5% = 4.5%",
      Number(await kp(9)) === 1 && Number(await kp(10)) === 2 && Number(await kp(12.5)) === 4.5);
    check("khad not yet read is null", (await kp(null)) === null);

    // Moisture bands.
    const mp = async (m, prog, pass = 16) => Number((await one(db, "select public.slip_moisture_pct($1, $2::jsonb) as p",
      [m, JSON.stringify({ moisture_pass_pct: pass, moisture_progressive: prog, moisture_slabs: [{ upto: 20, per_point: 1 }, { upto: 24, per_point: 1.5 }, { upto: null, per_point: 2 }] })])).p);
    check("moisture: up to 16% passes", (await mp(16, 1)) === 0 && (await mp(15.5, 1)) === 0);
    check("moisture 22%: 7% band by band, 9% at the band rate", (await mp(22, 1)) === 7 && (await mp(22, 0)) === 9);
    check("moisture 26%: 4 + 6 + 4 = 14% band by band", (await mp(26, 1)) === 14);
    check("moisture with pass level 14%: 16.2% = 2.2%", (await mp(16.2, 1, 14)) === 2.2);

    // Edits.
    await expectError("only admin / accountant can edit a slip", users.management,
      (tx) => tx.query("select public.update_purchase_slip($1, '{\"early_payment\": true}'::jsonb, null, null)", [S.id]), /PERMISSION_DENIED/);
    await expectError("slips cannot be changed directly", null, async (tx) => {
      await tx.query("reset role");
      await tx.query("update public.purchase_slips set net_payable = 1 where id = $1", [S.id]);
    }, /slip actions/);
    await as(users.accountant, (tx) => tx.query("select public.finalize_purchase_slip($1)", [S.id]));
    await expectError("a final slip needs a reason to change", users.accountant,
      (tx) => tx.query("select public.update_purchase_slip($1, '{\"early_payment\": true}'::jsonb, null, null)", [S.id]), /reason/);
    await as(users.accountant, (tx) => tx.query("select public.update_purchase_slip($1, '{\"early_payment\": true}'::jsonb, null, 'Broker asked for early payment')", [S.id]));
    S = await slipOf(users.accountant);
    L = await linesOf(users.accountant, S.id);
    check("early payment: cash discount 2.5% = 5987, revision 1", Number(L.cash_discount.rate) === 2.5 && amt("cash_discount") === 5987 && S.revision === 1 && S.status === "final",
      JSON.stringify([L.cash_discount, S.revision]));
    await as(users.accountant, (tx) => tx.query("select public.update_purchase_slip($1, '{\"bag_status\": \"received\"}'::jsonb, $2::jsonb, 'Bags kept')",
      [S.id, JSON.stringify([{ label: "Sutli", basis: "flat", rate: 50 }])]));
    S = await slipOf(users.accountant);
    L = await linesOf(users.accountant, S.id);
    check("bags received: dhalta 1.25% = 2993; an extra deduction can be added", Number(L.dhalta.rate) === 1.25 && amt("dhalta") === 2993 && amt("Sutli") === 50);
    check("net payable follows the edits", Number(S.net_payable) === 239468 - (5987 + 2395 + 479 + 2993 + 771 + 950 + 1101 + 239 + 200 + 50), S.net_payable);
    const audit = await one(db, "select count(*)::int as n from public.audit_log where table_name = 'purchase_slips' and record_id = $1 and reason = 'Broker asked for early payment'", [S.id]);
    check("slip edits are in the audit log with the reason", audit.n >= 1);

    // Parameters: changing them never changes an existing slip.
    await as(users.admin, (tx) => tx.query("update public.calc_settings set value = 14 where key = 'slip_moisture_pass_pct'"));
    await as(users.accountant, (tx) => tx.query("select public.update_purchase_slip($1, '{}'::jsonb, null, 'recalc check')", [S.id]));
    L = await linesOf(users.accountant, S.id);
    check("a later parameter change does not alter the slip (moisture stays 0.2%)", Number(L.moisture.rate) === 0.2);
    await expectError("only the admin can change parameters (RLS)", users.accountant, async (tx) => {
      const r = await tx.query("update public.purchase_deduction_types set value = 3 where code = 'cash_discount'");
      if (r.affectedRows === 0) throw new Error("row-level: none");
    }, /row-level/);
    await as(users.admin, (tx) => tx.query("update public.calc_settings set value = 16 where key = 'slip_moisture_pass_pct'"));

    // Payment and WhatsApp log.
    const bank2 = await as(users.accountant, (tx) => one(tx, "insert into public.bank_accounts (name) values ('SBI Current') returning id"));
    const payId = (await as(users.accountant, (tx) => one(tx, "select public.pay_purchase_slip($1, $2, 'RTGS', 'UTR139', current_date) as id", [S.id, bank2.id]))).id;
    S = await slipOf(users.accountant);
    const P = await one(db, "select * from public.payments where id = $1", [payId]);
    check("paying the slip records a payment of the net payable to the party", S.status === "paid" && Number(P.amount) === Number(S.net_payable) && P.party_id === ann.id);
    await as(users.accountant, (tx) => tx.query("select public.log_slip_send($1, 'whatsapp_manual', '919876543210', 'opened')", [S.id]));
    check("WhatsApp sends are logged", (await one(db, "select count(*)::int as n from public.purchase_slip_sends where slip_id = $1", [S.id])).n === 1);
    await expectError("a paid slip cannot be edited (payment would no longer match)", users.accountant,
      (tx) => tx.query("select public.update_purchase_slip($1, '{}'::jsonb, null, 'x')", [S.id]), /Cancel its payment/);
    await expectError("a paid slip cannot be cancelled", users.accountant, (tx) => tx.query("select public.cancel_purchase_slip($1, 'x')", [S.id]), /paid/);
    await as(users.accountant, (tx) => tx.query("select public.cancel_payment($1, 'Wrong UTR')", [payId]));
    S = await slipOf(users.accountant);
    check("cancelling the payment re-opens the slip for payment", S.status === "final" && S.payment_id === null);
    await expectError("broker phone must be a mobile number", users.accountant, (tx) => tx.query("select public.set_broker_contact($1, '12345', null)", [sachin.id]), /mobile/);
    check("operators cannot see slips", (await as(users.foreman, (tx) => all(tx, "select * from public.purchase_slips"))).length === 0);
    check("weighbridge operator (fills Khad) can see slips", (await as(users.weighbridge_operator, (tx) => all(tx, "select id from public.purchase_slips where id = $1", [S.id]))).length === 1);

    const pub = await db.transaction(async (tx) => {
      await tx.query("set local role anon");
      return (await tx.query("select public.purchase_slip_by_token($1) as j", [S.share_token])).rows[0].j;
    });
    check("the broker's link shows the slip without signing in (no internal ids)", pub?.slip?.slip_no === S.slip_no && pub.lines.length >= 9 && !pub.slip.qc_id && pub.slip.share_token === "");
    const bad = await db.transaction(async (tx) => { await tx.query("set local role anon"); return (await tx.query("select public.purchase_slip_by_token('abc') as j")).rows[0].j; });
    check("a wrong token shows nothing", bad === null);
    // Reversing the QC cancels the slip.
    await as(users.accountant, (tx) => tx.query("select public.cancel_purchase_slip($1, 'test')", [S.id]));
    const re = (await as(users.accountant, (tx) => one(tx, "select public.rebuild_purchase_slip($1) as id", [qid]))).id;
    check("a cancelled slip can be rebuilt from the QC", !!re && re !== S.id);
    await as(users.qc_head, (tx) => tx.query("select public.reverse_qc_inbound($1, 'Wrong party')", [qid]));
    const rs = await one(db, "select status from public.purchase_slips where id = $1", [re]);
    check("reversing the QC cancels its slip", rs.status === "cancelled", rs.status);
  }

  console.log("\nAdmin delete (past entries)");
  {
    const v = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const party2 = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const loc2 = (await one(db, "select id from public.locations where code = 'SFDJ'")).id;
    const bank3 = (await one(db, "select id from public.bank_accounts where name = 'SBI Current'")).id;
    const po = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning *", [PLANT, party2]);
      return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 50000, 2000) returning id", [p.id, v])).id;
    });
    const tk = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
               values ($1, 777, 'TEST 777', 'inbound', 20000, 8000, now() - interval '1 hour') returning *`, [PLANT]));
    const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set supplier_id = $2, location_id = $3, bag_status = 'received' where id = $1", [qid, party2, loc2]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received) values ($1, 1, $2, $3, 15, 200)", [qid, v, po]);
      await tx.query("select public.submit_qc_inbound($1)", [qid]);
    });
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));
    const slip = await one(db, "select * from public.purchase_slips where qc_id = $1", [qid]);
    await as(users.accountant, async (tx) => {
      await tx.query("select public.set_slip_khad($1, 0)", [slip.id]);
      await tx.query("select public.finalize_purchase_slip($1)", [slip.id]);
      await tx.query("select public.pay_purchase_slip($1, $2, 'RTGS', 'UTR777', current_date)", [slip.id, bank3]);
    });
    const pay = (await one(db, "select payment_id from public.purchase_slips where id = $1", [slip.id])).payment_id;

    await expectError("only the admin can delete a truck", users.accountant,
      (tx) => tx.query("select public.admin_delete_truck($1, 'test')", [tk.id]), /PERMISSION_DENIED/);
    await expectError("deleting needs a reason", users.admin,
      (tx) => tx.query("select public.admin_delete_truck($1, ' ')", [tk.id]), /reason/);

    // Delete only the payment: the slip goes back to final.
    await as(users.admin, (tx) => tx.query("select public.admin_delete_payment($1, 'test payment')", [pay]));
    const s1 = await one(db, "select status, payment_id from public.purchase_slips where id = $1", [slip.id]);
    check("admin deletes a payment; its slip goes back to final", s1.status === "final" && s1.payment_id === null &&
      !(await one(db, "select id from public.payments where id = $1", [pay])));

    // Delete the slip, then build it again.
    await as(users.admin, (tx) => tx.query("select public.admin_delete_slip($1, 'wrong slip')", [slip.id]));
    check("admin deletes a slip (and its lines)", !(await one(db, "select id from public.purchase_slips where id = $1", [slip.id])) &&
      (await one(db, "select count(*)::int as n from public.purchase_slip_lines where slip_id = $1", [slip.id])).n === 0);
    const again = (await as(users.accountant, (tx) => one(tx, "select public.rebuild_purchase_slip($1) as id", [qid]))).id;
    check("a deleted slip can be built again from the QC", !!again);

    // Delete the whole truck.
    const stockBefore = (await one(db, "select count(*)::int as n from public.stock_movements where reference_id = $1", [qid])).n;
    const res = (await as(users.admin, (tx) => one(tx, "select public.admin_delete_truck($1, 'test truck') as r", [tk.id]))).r;
    const gone = await one(db, `select
        (select count(*) from public.weighbridge_tickets where id = $1)::int as t,
        (select count(*) from public.qc_inbound where id = $2)::int as q,
        (select count(*) from public.qc_inbound_lines where qc_id = $2)::int as l,
        (select count(*) from public.stock_movements where reference_id = $2)::int as m,
        (select count(*) from public.purchase_slips where qc_id = $2)::int as s`, [tk.id, qid]);
    check("admin deletes a truck with its QC, stock rows and slip", stockBefore > 0 && Object.values(gone).every((n) => n === 0) && res.rst === 777,
      JSON.stringify({ gone, res }));
    const log = await one(db, "select * from public.audit_log where action = 'admin_delete' and record_id = $1", [tk.id]);
    check("a full copy of the deleted truck is kept in the audit log", !!log && log.old_data?.qc_inbound?.length === 1 && /test truck/.test(log.reason));

    // Refusals.
    const prodTicket = await one(db, `select q.ticket_id from public.production_batches b join public.qc_inbound_lines l on l.id = b.source_qc_line_id
                                      join public.qc_inbound q on q.id = l.qc_id limit 1`);
    await expectError("a truck that went into production cannot be deleted", users.admin,
      (tx) => tx.query("select public.admin_delete_truck($1, 'x')", [prodTicket.ticket_id]), /production/);
    const expTicket = await one(db, `select q.ticket_id from public.tally_exported x join public.qc_inbound q on x.voucher_key = 'PUR:' || q.id limit 1`);
    await expectError("a truck already exported to Tally cannot be deleted", users.admin,
      (tx) => tx.query("select public.admin_delete_truck($1, 'x')", [expTicket.ticket_id]), /Tally/);
    let msg = "";
    try { await db.query("delete from public.stock_movements where id = (select id from public.stock_movements limit 1)"); } catch (e) { msg = e.message; }
    check("stock rows still cannot be deleted outside the admin delete", /append-only/.test(msg), msg);
  }

  console.log("\nWeighbridge machine API (push)");
  {
    const sha = (k) => createHash("sha256").update(k).digest("hex");
    const KEY = "srswb_test_" + randomUUID().replaceAll("-", "");
    await expectError("only the admin can register a weighbridge machine", users.weighbridge_operator,
      (tx) => tx.query("select public.wb_device_create('Kanta 1', $1, 'srswb_te')", [sha(KEY)]), /PERMISSION_DENIED/);
    const dev = (await as(users.admin, (tx) => one(tx, "select public.wb_device_create('Kanta 1', $1, 'srswb_te') as id", [sha(KEY)]))).id;
    const api = (fn, ...args) => one(db, `select public.${fn}(${args.map((_, i) => "$" + (i + 1)).join(", ")}) as r`, args).then((x) => x.r);
    const apiErr = async (name, fn, args, re) => {
      let msg = "";
      try { await api(fn, ...args); } catch (e) { msg = e.message; }
      check(name, re.test(msg), msg || "(no error)");
    };
    await apiErr("a wrong API key is refused", "wb_api_list_tickets", [sha("nope"), "{}"], /UNAUTHORISED/);
    await expectError("browser users cannot call the machine API directly", users.admin,
      (tx) => tx.query("select public.wb_api_list_tickets($1, '{}')", [sha(KEY)]), /permission denied/);

    const first = await api("wb_api_create_ticket", sha(KEY),
      JSON.stringify({ rst: 4401, vehicle_no: "up 32 ab 4401", vehicle_type: "Truck", direction: "inbound", gross_kg: 18250, ticket_ref: "K1-0001", weighed_at: new Date().toISOString() }));
    check("POST first weight creates the ticket (awaiting QC, second weight pending)",
      first.result === "created" && first.ticket.status === "awaiting_qc" && first.ticket.second_weight_pending === true &&
      first.ticket.vehicle_no === "UP 32 AB 4401" && first.ticket.vehicle_type === "Truck", JSON.stringify(first));
    const again = await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 4401, vehicle_no: "UP32AB4401", direction: "inbound", gross_kg: 18250, ticket_ref: "K1-0001" }));
    check("sending the same machine ticket again does not make a second ticket", again.result === "exists" && again.ticket.id === first.ticket.id);
    await apiErr("the same ticket_ref on another truck is a conflict", "wb_api_create_ticket",
      [sha(KEY), JSON.stringify({ rst: 9999, vehicle_no: "XX1", direction: "inbound", gross_kg: 100, ticket_ref: "K1-0001" })], /CONFLICT/);
    await apiErr("direction is required", "wb_api_create_ticket", [sha(KEY), JSON.stringify({ rst: 4402, vehicle_no: "A1", gross_kg: 10 })], /VALIDATION: direction/);
    await apiErr("a first weight is required", "wb_api_create_ticket", [sha(KEY), JSON.stringify({ rst: 4402, vehicle_no: "A1", direction: "inbound" })], /VALIDATION/);
    await apiErr("bad numbers are a validation error, not a crash", "wb_api_create_ticket", [sha(KEY), JSON.stringify({ rst: "abc", vehicle_no: "A1", direction: "inbound", gross_kg: 1 })], /VALIDATION/);

    await apiErr("an explicit tare heavier than the gross is refused", "wb_api_update_ticket", [sha(KEY), "K1-0001", JSON.stringify({ tare_kg: 19000 })], /VALIDATION: gross/);
    const done = await api("wb_api_update_ticket", sha(KEY), "K1-0001", JSON.stringify({ second_weight_kg: 6250 }));
    check("PUT second weight fills tare (found by the machine ticket number); net = 12000 kg",
      done.result === "completed" && Number(done.ticket.tare_kg) === 6250 && Number(done.ticket.net_kg) === 12000 && done.ticket.second_weight_pending === false, JSON.stringify(done));
    const same = await api("wb_api_update_ticket", sha(KEY), first.ticket.pid, JSON.stringify({ second_weight_kg: 6250 }));
    check("sending the second weight again is 'unchanged' (found by PID)", same.result === "unchanged");
    await apiErr("a different second weight later is a conflict, not an overwrite", "wb_api_update_ticket",
      [sha(KEY), first.ticket.id, JSON.stringify({ tare_kg: 6300 })], /CONFLICT/);
    await apiErr("unknown ticket is not found", "wb_api_update_ticket", [sha(KEY), "nope", JSON.stringify({ second_weight_kg: 1 })], /NOT_FOUND/);

    // Outbound: tare first, gross second.
    const out = await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 4403, vehicle_no: "UP32CD4403", direction: "outbound", tare_kg: 7000, ticket_ref: "K1-0002" }));
    const out2 = await api("wb_api_update_ticket", sha(KEY), "K1-0002", JSON.stringify({ second_weight_kg: 31000 }));
    check("outbound: tare first, second weight becomes gross", out.result === "created" && Number(out2.ticket.gross_kg) === 31000 && Number(out2.ticket.net_kg) === 24000);

    const list = await api("wb_api_list_tickets", sha(KEY), JSON.stringify({ vehicle_no: "up32ab", limit: 10 }));
    check("GET filters by vehicle", list.total === 1 && list.tickets[0].rst === 4401, JSON.stringify(list).slice(0, 200));
    const pend = await api("wb_api_list_tickets", sha(KEY), JSON.stringify({ pending: true, direction: "inbound" }));
    check("GET pending second weight lists only incomplete inbound tickets", pend.tickets.every((t) => t.second_weight_pending && t.direction === "inbound"));
    const byStatus = await api("wb_api_list_tickets", sha(KEY), JSON.stringify({ status: "awaiting_qc", rst: 4403 }));
    check("GET filters by status and RST", byStatus.total === 1 && byStatus.tickets[0].ticket_ref === "K1-0002");
    const page = await api("wb_api_list_tickets", sha(KEY), JSON.stringify({ limit: 1, offset: 1 }));
    check("GET pages with limit / offset", page.limit === 1 && page.offset === 1 && page.tickets.length === 1 && page.total > 1);
    check("GET returns no party or price details", !("party_id" in list.tickets[0]) && !("source_payload" in list.tickets[0]));
    await apiErr("GET with a bad status is a validation error", "wb_api_list_tickets", [sha(KEY), JSON.stringify({ status: "nope" })], /VALIDATION/);

    await api("wb_api_live", sha(KEY), JSON.stringify({ weight_kg: 18240.5, stable: true }));
    await api("wb_api_live", sha(KEY), JSON.stringify({ weight_kg: 18250, stable: true }));
    const live = await as(users.weighbridge_operator, (tx) => all(tx, "select * from public.weighbridge_live where device_id = $1", [dev]));
    check("live weight keeps the latest reading, visible to the weighbridge operator", live.length === 1 && Number(live[0].weight_kg) === 18250 && live[0].stable === true);
    check("operators outside the weighbridge cannot see live weight", (await as(users.foreman, (tx) => all(tx, "select * from public.weighbridge_live"))).length === 0);
    const t = await one(db, "select device_id, capture_method from public.weighbridge_tickets where id = $1", [first.ticket.id]);
    check("tickets remember which machine made them", t.device_id === dev && t.capture_method === "import");

    await as(users.admin, (tx) => tx.query("select public.wb_device_revoke($1)", [dev]));
    await apiErr("a revoked key stops working at once", "wb_api_live", [sha(KEY), JSON.stringify({ weight_kg: 1 })], /UNAUTHORISED/);
  }

  // ------------------------------------------------------------------
  // Per-user permissions: extra roles
  // ------------------------------------------------------------------
  console.log("\nPer-user permissions");
  {
    const has = (who, ...r) => as(who, (tx) => one(tx, "select public.has_role(variadic $1::public.app_role[]) as ok", [`{${r.join(",")}}`])).then((x) => x.ok);
    check("a foreman is not a weighbridge operator by default", (await has(users.foreman, "weighbridge_operator")) === false);
    await as(users.admin, (tx) => tx.query("update public.profiles set extra_roles = '{weighbridge_operator}' where id = $1", [users.foreman]));
    check("an extra role counts in has_role()", (await has(users.foreman, "weighbridge_operator")) === true);
    check("the main role still counts", (await has(users.foreman, "foreman")) === true);
    const roles = await as(users.foreman, (tx) => one(tx, "select public.current_app_roles() as r"));
    check("current_app_roles() lists the main role first, then the extras", JSON.stringify(roles.r) === JSON.stringify(["foreman", "weighbridge_operator"]) || String(roles.r) === "{foreman,weighbridge_operator}", String(roles.r));
    const live = await as(users.foreman, (tx) => all(tx, "select * from public.weighbridge_live"));
    check("the extra role opens that role's data (live weight)", live.length >= 1);
    await expectError("administrator cannot be an extra role", users.admin,
      (tx) => tx.query("update public.profiles set extra_roles = '{admin}' where id = $1", [users.foreman]), /profiles_extra_roles_not_admin/);
    await expectError("a user cannot give themself extra roles", users.foreman,
      async (tx) => { const r = await tx.query("update public.profiles set extra_roles = '{management}' where id = $1 returning id", [users.foreman]); if (!r.rows.length) throw new Error("no rows updated"); }, /no rows updated/);
    await as(users.admin, (tx) => tx.query("update public.profiles set active = false where id = $1", [users.foreman]));
    check("a deactivated user loses extra roles too", (await has(users.foreman, "weighbridge_operator")) === false);
    await as(users.admin, (tx) => tx.query("update public.profiles set active = true, extra_roles = '{}' where id = $1", [users.foreman]));
    check("removing the extra role takes the access away", (await has(users.foreman, "weighbridge_operator")) === false);
    const listed = await as(users.admin, (tx) => one(tx, "select extra_roles, hidden_modules from public.admin_list_users() where id = $1", [users.foreman]));
    check("admin_list_users() returns extra roles and hidden modules", listed && "extra_roles" in listed && "hidden_modules" in listed);
  }

  console.log("\nWeighbridge operator: sauda by broker + variety; party and broker optional");
  {
    const v = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const loc2 = (await one(db, "select id from public.locations where code = 'SFDJ'")).id;
    const bro = await one(db, "insert into public.brokers (name, commission_per_qtl) values ('Ramesh (test)', 8) returning id");
    // A sauda with no party and no broker yet.
    const po = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id) values ($1) returning *", [PLANT]);
      const l = await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 30000, 2100) returning id", [p.id, v]);
      return { ...p, line: l.id };
    });
    check("a purchase order can be made without a party or broker", po.supplier_id === null && po.broker_id === null);
    const tk = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
               values ($1, 5501, 'UP 32 ZZ 5501', 'inbound', 20000, 8000, now() - interval '1 hour') returning *`, [PLANT]));
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_parties($1, null, null, $2)", [tk.id, po.line]));
    const t2 = await one(db, "select party_id, broker_id, po_line_id from public.weighbridge_tickets where id = $1", [tk.id]);
    check("operator sets the sauda with no party and no broker", t2.po_line_id === po.line && t2.party_id === null && t2.broker_id === null);
    await expectError("a QC operator cannot set the sauda", users.qc_unloading,
      (tx) => tx.query("select public.set_ticket_parties($1, null, null, $2)", [tk.id, po.line]), /PERMISSION_DENIED/);

    const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set location_id = $2, bag_status = 'returned' where id = $1", [qid, loc2]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received) values ($1, 1, $2, $3, 15, 240)", [qid, v, po.line]);
      await tx.query("select public.submit_qc_inbound($1)", [qid]);
    });
    check("QC can be submitted while the party is not known", (await one(db, "select status from public.qc_inbound where id = $1", [qid])).status === "submitted");
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));
    const slip = await one(db, "select * from public.purchase_slips where qc_id = $1", [qid]);
    const brk = async () => one(db, "select * from public.purchase_slip_lines where slip_id = $1 and basis = 'brokerage'", [slip.id]);
    check("no broker = no brokerage line on the slip", !!slip && slip.broker_id === null && !(await brk()) && Number(slip.rate_per_qtl) === 2100);
    await expectError("a slip without a party cannot be finalised", users.accountant,
      (tx) => tx.query("select public.finalize_purchase_slip($1)", [slip.id]), /party|khad/i);

    const before = Number((await one(db, "select net_payable from public.purchase_slips where id = $1", [slip.id])).net_payable);
    await as(users.accountant, (tx) => tx.query("select public.update_purchase_slip($1, $2::jsonb, null, null)", [slip.id, JSON.stringify({ broker_id: bro.id })]));
    let b = await brk();
    const mid = Number((await one(db, "select net_payable from public.purchase_slips where id = $1", [slip.id])).net_payable);
    check("adding a broker in Edit slip adds brokerage at that broker's rate (8/q x 120 q = 960)", !!b && Number(b.rate) === 8 && Number(b.amount) === 960 && before - mid === 960,
      JSON.stringify({ b, before, mid }));
    await as(users.accountant, (tx) => tx.query("select public.update_purchase_slip($1, $2::jsonb, null, null)", [slip.id, JSON.stringify({ broker_id: "" })]));
    b = await brk();
    const after = Number((await one(db, "select net_payable from public.purchase_slips where id = $1", [slip.id])).net_payable);
    check("removing the broker removes the brokerage and restores the payable", !b && after === before, JSON.stringify({ b, before, after }));

    // Refusals.
    await as(users.commercial, (tx) => tx.query("update public.purchase_orders set status = 'closed', status_reason = 'done' where id = $1", [po.id]));
    const tk2 = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
               values ($1, 5502, 'UP 32 ZZ 5502', 'inbound', 20000, now()) returning *`, [PLANT]));
    await expectError("a closed PO cannot be picked at the weighbridge", users.weighbridge_operator,
      (tx) => tx.query("select public.set_ticket_parties($1, null, null, $2)", [tk2.id, po.line]), /not open/);
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const other = (await one(db, "select id from public.parties where name = 'Kaveri Agro'")).id;
    const po2 = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id, broker_id) values ($1, $2, $3) returning id", [PLANT, ann, bro.id]);
      return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg) values ($1, 1, $2, 10000) returning id", [p.id, v])).id;
    });
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_parties($1, $2, null, $3)", [tk2.id, other, po2]));
    check("a truck of another party than the PO's keeps its own party", (await one(db, "select party_id from public.weighbridge_tickets where id = $1", [tk2.id])).party_id === other);
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_parties($1, null, $2, $3)", [tk2.id, bro.id, po2]));
    const t3 = await one(db, "select party_id, broker_id from public.weighbridge_tickets where id = $1", [tk2.id]);
    check("picking a PO that has a party fills the party", t3.party_id === ann && t3.broker_id === bro.id);

    // The weighbridge sees open saudas (no rates) without being able to read the orders themselves.
    const saudas = await as(users.weighbridge_operator, (tx) => all(tx, "select * from public.weighbridge_open_saudas('inbound')"));
    const mine = saudas.find((x) => x.line_id === po2);
    check("weighbridge operator gets open saudas with party, broker and variety (no rates)",
      !!mine && mine.party === "Annapurna Trading Co" && mine.broker === "Ramesh (test)" && mine.variety === "Hybrid Paddy" && !("rate_per_qtl" in mine)
      && !saudas.some((x) => x.line_id === po.line), JSON.stringify(mine));
    check("…but still cannot read the purchase orders table", (await as(users.weighbridge_operator, (tx) => all(tx, "select * from public.purchase_orders"))).length === 0);
    check("operators outside the weighbridge get no saudas", (await as(users.foreman, (tx) => all(tx, "select * from public.weighbridge_open_saudas('inbound')"))).length === 0);
  }

  console.log("\nClaim per quintal or total; slip parameters per variety");
  {
    const hyb = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const loc2 = (await one(db, "select id from public.locations where code = 'SFDJ'")).id;
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    // Hybrid gets its own rules: moisture passes up to 14%, cash discount 3% (3.5% early), dhalta 1.5 / 1.2.
    await expectError("only the admin can set variety rates", users.accountant, async (tx) => {
      const r = await tx.query("insert into public.variety_slip_params (variety_id, params) values ($1, '{}')", [hyb]);
      if (!r.affectedRows) throw new Error("row-level: none");
    }, /row-level/);
    await as(users.admin, (tx) => tx.query("insert into public.variety_slip_params (variety_id, params) values ($1, $2::jsonb)", [hyb,
      JSON.stringify({ moisture_pass_pct: 14, types: { cash_discount: { value: 3, alt_value: 3.5 }, dhalta: { value: 1.5, alt_value: 1.2 } } })]));
    const merged = await one(db, "select public.slip_params_for($1) as p", [hyb]).then((r) => r.p);
    const plain = await one(db, "select public.slip_params_for(null) as p").then((r) => r.p);
    check("variety rates sit on top of the default; untouched rates stay default",
      Number(merged.moisture_pass_pct) === 14 && Number(merged.types.cash_discount.value) === 3 && Number(merged.types.tds.value) === Number(plain.types.tds.value)
      && Number(plain.moisture_pass_pct) === 16 && Number(plain.types.cash_discount.value) === 2, JSON.stringify(merged.types.cash_discount));

    const truck = async (rst, variety, claim) => {
      const po = await as(users.commercial, async (tx) => {
        const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning id", [PLANT, ann]);
        return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 50000, 2000) returning id", [p.id, variety])).id;
      });
      const tk = await as(users.weighbridge_operator, (tx) =>
        one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
                 values ($1, $2, $3, 'inbound', 20000, 8000, now() - interval '1 hour') returning *`, [PLANT, rst, `UP 32 CL ${rst}`]));
      await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_parties($1, null, null, $2)", [tk.id, po]));
      const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
      await as(users.qc_unloading, async (tx) => {
        await tx.query("update public.qc_inbound set location_id = $2, bag_status = 'received', claim_basis = $3, claim_rate = $4, claim_amount = $5, claim_details = $6, claim_bags = $7 where id = $1",
          [qid, loc2, claim.basis, claim.rate ?? null, claim.amount ?? 0, claim.reason, claim.bags ?? null]);
        await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received) values ($1, 1, $2, $3, 16.2, 240)", [qid, variety, po]);
        await tx.query("select public.submit_qc_inbound($1)", [qid]);
      });
      await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));
      const sl = await one(db, "select * from public.purchase_slips where qc_id = $1", [qid]);
      const ls = Object.fromEntries((await all(db, "select * from public.purchase_slip_lines where slip_id = $1", [sl.id])).map((l) => [l.code, l]));
      return { sl, ls };
    };
    // 120 q x Rs 2000 = Rs 2,40,000.
    const a = await truck(6601, hyb, { basis: "per_qtl", rate: 200, reason: "Discolour" });
    check("Hybrid slip uses Hybrid rates: moisture 16.2% over 14% = 2.2%, cash discount 3%, dhalta 1.5%",
      Number(a.ls.moisture.rate) === 2.2 && Number(a.ls.cash_discount.rate) === 3 && Number(a.ls.dhalta.rate) === 1.5 && Number(a.ls.cash_discount.amount) === 7200,
      JSON.stringify([a.ls.moisture?.rate, a.ls.cash_discount?.rate, a.ls.dhalta?.rate]));
    check("claim per quintal: Rs 200/q x 120 q = Rs 24,000 with the reason",
      a.ls.claim.basis === "per_qtl" && Number(a.ls.claim.rate) === 200 && Number(a.ls.claim.amount) === 24000 && a.ls.claim.note === "Discolour",
      JSON.stringify(a.ls.claim));
    const ir = (await one(db, "select id from public.varieties where code = 'IR64'")).id;
    const b = await truck(6602, ir, { basis: "total", amount: 5000, reason: "Discolour" });
    check("another variety keeps the default rates (moisture 0.2%, cash discount 2%)", Number(b.ls.moisture.rate) === 0.2 && Number(b.ls.cash_discount.rate) === 2);
    check("claim total: Rs 5,000 with the reason", b.ls.claim.basis === "manual" && Number(b.ls.claim.amount) === 5000 && b.ls.claim.note === "Discolour");
    // 120 q on 240 bags = 50 kg a bag; 40 bags = 20 q; x Rs 100/q = Rs 2,000.
    const c = await truck(6603, ir, { basis: "per_qtl_bags", rate: 100, bags: 40, reason: "Discolour" });
    check("claim per quintal on 40 of 240 bags: 40 x 50 kg = 20 q x Rs 100 = Rs 2,000, with the working",
      c.ls.claim.basis === "manual" && Number(c.ls.claim.amount) === 2000 && c.ls.claim.note === "40 bags x 50.00 kg = 20.00 q @ 100/q · Discolour" && Number(c.sl.total_deductions) > 2000,
      JSON.stringify(c.ls.claim));
    check("the slip remembers which variety's rates it used", a.sl.params.variety_id === hyb && !b.sl.params.variety_id);
    await as(users.admin, (tx) => tx.query("update public.variety_slip_params set params = '{}' where variety_id = $1", [hyb]));
    const again = await one(db, "select rate from public.purchase_slip_lines where slip_id = $1 and code = 'cash_discount'", [a.sl.id]);
    check("changing variety rates later does not change an existing slip", Number(again.rate) === 3);
  }

  console.log("\nLabour (daily wages): rate card, automatic unloading / loading, extra work, approval, payment");
  {
    const sup = randomUUID();
    users.labour_supervisor = sup;
    await db.query("insert into auth.users (id, email) values ($1, 'labour@test.local')", [sup]);
    await db.query("update public.profiles set role = 'labour_supervisor', plant_id = $2 where id = $1", [sup, PLANT]);
    const wt = Object.fromEntries((await all(db, "select id, name from public.labour_work_types")).map((r) => [r.name, r.id]));
    check("the rate card has all 26 kinds of work from the client's list", Object.keys(wt).length === 26);
    const rate = async (name) => Number((await one(db, "select public.labour_rate_on($1, current_date) as r", [wt[name]])).r);
    check("rates: loading 50/40 kg Rs 3, 10 kg master bag Rs 16, Dhala Distance Bori Rs 4.35",
      (await rate("Loading – 50KG/40kg")) === 3 && (await rate("Packing + Loading – 10KG Master Bag")) === 16 && (await rate("Dhala Distance – Bori")) === 4.35);
    check("operators outside labour see nothing", (await as(users.foreman, (tx) => all(tx, "select * from public.labour_work_types"))).length === 0);

    // A purchase truck with 20 rejected bags.
    const hyb = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const loc2 = (await one(db, "select id from public.locations where code = 'SFDJ'")).id;
    const tk = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
               values ($1, 7701, 'UP 32 LB 7701', 'inbound', 20000, 8000, now() - interval '2 hours') returning *`, [PLANT]));
    const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set location_id = $2, bag_status = 'received' where id = $1", [qid, loc2]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received, rejected_bags) values ($1, 1, $2, 15, 300, 20)", [qid, hyb]);
      await tx.query("select public.submit_qc_inbound($1)", [qid]);
    });
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));

    const pulled = Number((await as(sup, (tx) => one(tx, "select public.labour_pull(((now() at time zone 'Asia/Kolkata')::date) - 400, (now() at time zone 'Asia/Kolkata')::date) as n"))).n);
    const again = Number((await as(sup, (tx) => one(tx, "select public.labour_pull(((now() at time zone 'Asia/Kolkata')::date) - 400, (now() at time zone 'Asia/Kolkata')::date) as n"))).n);
    check("pulling from QC makes entries, and pulling again adds nothing", pulled > 0 && again === 0, `${pulled}/${again}`);
    const un = await one(db, "select * from public.labour_entries where source = 'unloading' and source_ref = $1", [qid]);
    const rj = await one(db, "select * from public.labour_entries where source = 'unloading_reject' and source_ref = $1", [qid]);
    check("unloading: 280 accepted bags x Rs 6.25 = Rs 1,750; 20 rejected bags x Rs 6 = Rs 120 (rejected bags are paid)",
      Number(un.bags) === 280 && Number(un.amount) === 1750 && Number(rj.bags) === 20 && Number(rj.amount) === 120 && un.status === "pending" && un.gang_id === null,
      JSON.stringify([un?.bags, un?.amount, rj?.bags, rj?.amount]));
    const ld = await all(db, `select e.* from public.labour_entries e join public.labour_work_types w on w.id = e.work_type_id
                              where e.source = 'loading' and w.name = 'Loading – 50KG/40kg'`);
    check("loading: dispatched 50 kg bags pick the Rs 3 loading rate by themselves", ld.length >= 2 && ld.every((e) => Number(e.rate) === 3) && ld.some((e) => Number(e.bags) === 25 && Number(e.amount) === 75));

    // Gang and confirmation.
    const gang = (await as(sup, (tx) => one(tx, "insert into public.labour_gangs (name, head_name) values ('Raju gang', 'Raju') returning id"))).id;
    await expectError("an entry needs its gang before it is confirmed", sup, (tx) => tx.query("select public.labour_confirm($1::uuid[])", [[un.id]]), /gang/);
    await as(sup, (tx) => tx.query("select public.labour_save_entry($1, $2::jsonb)", [un.id, JSON.stringify({ gang_id: gang })]));
    await as(sup, (tx) => tx.query("select public.labour_save_entry($1, $2::jsonb)", [rj.id, JSON.stringify({ gang_id: gang })]));
    // Extra work, not recorded anywhere else.
    const xw = (await as(sup, (tx) => one(tx, "select public.labour_save_entry(null, $1::jsonb) as id",
      [JSON.stringify({ work_date: un.work_date, work_type_id: wt["Stack to Stack – 50KG/40kg"], gang_id: gang, bags: 100, from_place: "Godown 1", to_place: "Godown 2", remarks: "Transfer" })]))).id;
    let x = await one(db, "select * from public.labour_entries where id = $1", [xw]);
    check("extra work: Stack to Stack 100 bags x Rs 3 = Rs 300", x.source === "manual" && Number(x.amount) === 300 && x.from_place === "Godown 1");
    await expectError("a QC operator cannot enter labour work", users.qc_unloading,
      (tx) => tx.query("select public.labour_save_entry(null, $1::jsonb)", [JSON.stringify({ work_date: un.work_date, work_type_id: wt["Dala"], bags: 1 })]), /PERMISSION_DENIED/);

    // A rate change from a date moves work not yet approved.
    await expectError("the labour supervisor cannot change rates", sup,
      (tx) => tx.query("select public.labour_set_rate($1, 3.5, current_date)", [wt["Stack to Stack – 50KG/40kg"]]), /PERMISSION_DENIED/);
    await as(users.management, (tx) => tx.query("select public.labour_set_rate($1, 3.5, $2::date)", [wt["Stack to Stack – 50KG/40kg"], un.work_date]));
    x = await one(db, "select * from public.labour_entries where id = $1", [xw]);
    check("a new rate from a date reprices unapproved work from that date (100 x 3.50 = 350)", Number(x.amount) === 350);

    const n = Number((await as(sup, (tx) => one(tx, "select public.labour_confirm($1::uuid[]) as n", [[un.id, rj.id, xw]]))).n);
    check("supervisor confirms the day's work", n === 3);
    await expectError("the labour supervisor cannot approve the day", sup, (tx) => tx.query("select public.labour_approve_day($1::date)", [un.work_date]), /PERMISSION_DENIED/);
    await as(users.management, (tx) => tx.query("select public.labour_approve_day($1::date)", [un.work_date]));
    await expectError("approved work is locked", sup, (tx) => tx.query("select public.labour_save_entry($1, '{\"bags\": 1}'::jsonb)", [un.id]), /approved/);
    await as(users.management, (tx) => tx.query("select public.labour_set_rate($1, 9, $2::date)", [wt["Stack to Stack – 50KG/40kg"], un.work_date]));
    x = await one(db, "select * from public.labour_entries where id = $1", [xw]);
    check("a later rate change never changes approved work", Number(x.amount) === 350);

    // Payment and what the gang is owed: 1750 + 120 + 350 = 2220.
    await as(users.accountant, (tx) => tx.query("select public.labour_record_payment($1, 2000, current_date, 'Cash')", [gang]));
    const bal = await as(users.accountant, (tx) => one(tx, "select * from public.labour_gang_balances() where gang_id = $1", [gang]));
    check("gang balance: earned 2,220, paid 2,000, owed 220", Number(bal.earned) === 2220 && Number(bal.paid) === 2000 && Number(bal.balance) === 220, JSON.stringify(bal));
    await expectError("labour entries cannot be changed directly", null, async (tx) => {
      await tx.query("reset role");
      await tx.query("update public.labour_entries set rate = 0 where id = $1", [xw]);
    }, /labour actions/);

    // A reversed QC takes its open entries with it.
    const tk2 = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
               values ($1, 7702, 'UP 32 LB 7702', 'inbound', 20000, 8000, now() - interval '1 hours') returning *`, [PLANT]));
    const q2 = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk2.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set location_id = $2, bag_status = 'received' where id = $1", [q2, loc2]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received) values ($1, 1, $2, 15, 100)", [q2, hyb]);
      await tx.query("select public.submit_qc_inbound($1)", [q2]);
    });
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [q2]));
    await as(sup, (tx) => tx.query("select public.labour_pull(((now() at time zone 'Asia/Kolkata')::date) - 1, (now() at time zone 'Asia/Kolkata')::date)"));
    await as(users.qc_head, (tx) => tx.query("select public.reverse_qc_inbound($1, 'wrong truck')", [q2]));
    await as(sup, (tx) => tx.query("select public.labour_pull(((now() at time zone 'Asia/Kolkata')::date) - 1, (now() at time zone 'Asia/Kolkata')::date)"));
    const gone = await one(db, "select status from public.labour_entries where source = 'unloading' and source_ref = $1", [q2]);
    check("a reversed QC cancels its open labour entry", gone.status === "cancelled", gone.status);
  }

  console.log("\nOne sauda, trucks from different parties (party typed at the weighbridge)");
  {
    const v = (await one(db, "select id from public.varieties order by name limit 1")).id;
    const line = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id) values ($1) returning id", [PLANT]);
      return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 50000, 2100) returning id", [p.id, v])).id;
    });
    const mk = (rst) => as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
               values ($1, $2, $3, 'inbound', 20000, 8000, now() - interval '1 hour') returning id`, [PLANT, rst, `UP 32 MP ${rst}`]));
    const t1 = await mk(7701);
    const t2 = await mk(7702);
    const pid = (name) => as(users.weighbridge_operator, (tx) => one(tx, "select public.weighbridge_party($1) as id", [name])).then((r) => r.id);
    const ramu = await pid("Ramu  Kisan (test)");
    check("a new party name typed at the weighbridge is added as a supplier",
      !!ramu && (await one(db, "select kind, name from public.parties where id = $1", [ramu])).kind === "supplier");
    check("the same name again (other case and spaces) reuses the party", (await pid(" ramu kisan (TEST) ")) === ramu);
    check("an empty party name gives no party", (await pid("   ")) === null);
    const shyam = await pid("Shyam Traders (test)");
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_parties($1, $2, null, $3)", [t1.id, ramu, line]));
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_parties($1, $2, null, $3)", [t2.id, shyam, line]));
    const rows = await all(db, "select party_id from public.weighbridge_tickets where po_line_id = $1 order by rst", [line]);
    check("two trucks on the same PO keep their own parties", rows.length === 2 && rows[0].party_id === ramu && rows[1].party_id === shyam);
    await expectError("only weighbridge staff can add a party this way", users.foreman, (tx) => tx.query("select public.weighbridge_party('X (test)')"), /PERMISSION_DENIED/);
  }

  console.log("\nVoice notes on purchase QC");
  {
    const qc = await one(db, "select id from public.qc_inbound order by created_at desc limit 1");
    const ins = (who, path) => as(who, (tx) => one(tx,
      "insert into public.qc_voice_notes (qc_id, storage_path, mime_type, size_bytes, duration_s, by_name) values ($1, $2, 'audio/webm', 1200, 4.5, 'QC') returning id", [qc.id, path]));
    const n = await ins(users.qc_unloading, `${qc.id}/a.webm`);
    check("the purchase QC man can save a voice note", !!n?.id);
    await expectError("a foreman cannot save a voice note", users.foreman, (tx) =>
      tx.query("insert into public.qc_voice_notes (qc_id, storage_path, mime_type, size_bytes) values ($1, $2, 'audio/webm', 10)", [qc.id, `${qc.id}/b.webm`]), /row-level security|policy/);
    const heard = async (who) => (await as(who, (tx) => all(tx, "select id from public.qc_voice_notes where id = $1", [n.id]))).length === 1;
    check("the accountant can hear it on the slip", await heard(users.accountant));
    check("the QC head can hear it", await heard(users.qc_head));
    check("a foreman cannot hear it", !(await heard(users.foreman)));
    const del = await as(users.accountant, (tx) => all(tx, "delete from public.qc_voice_notes where id = $1 returning id", [n.id]));
    check("someone else cannot remove the note", del.length === 0);
    const own = await as(users.qc_unloading, (tx) => all(tx, "delete from public.qc_voice_notes where id = $1 returning id", [n.id]));
    check("the person who recorded it can remove it", own.length === 1);
  }

  console.log("\nWeighbridge API: direction from the weights");
  {
    const sha = (k) => createHash("sha256").update(k).digest("hex");
    const KEY = "srswb_dir_" + randomUUID().replaceAll("-", "");
    await as(users.admin, (tx) => tx.query("select public.wb_device_create('Kanta dir', $1, 'srswb_di')", [sha(KEY)]));
    const api = (fn, ...args) => one(db, `select public.${fn}(${args.map((_, i) => "$" + (i + 1)).join(", ")}) as r`, args).then((x) => x.r);
    // A loading truck sent as purchase: empty weight as gross, then the loaded weight.
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 8813, vehicle_no: "RJ19GJ1353", direction: "inbound", gross_kg: 15535, ticket_ref: "DIR-1" }));
    const r = await api("wb_api_update_ticket", sha(KEY), "DIR-1", JSON.stringify({ second_weight_kg: 57480 }));
    check("a heavier second weight turns the ticket into loading: tare 15535, gross 57480, outbound",
      r.result === "completed" && r.ticket.direction === "outbound" && Number(r.ticket.tare_kg) === 15535 && Number(r.ticket.gross_kg) === 57480 && Number(r.ticket.net_kg) === 41945 && /corrected/.test(r.warning ?? ""), JSON.stringify(r));
    const again = await api("wb_api_update_ticket", sha(KEY), "DIR-1", JSON.stringify({ second_weight_kg: 57480 }));
    check("sending the same second weight again is unchanged", again.result === "unchanged");
    // A purchase truck sent as sales: loaded weight as tare, then the empty weight.
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 8814, vehicle_no: "UP32AA8814", direction: "outbound", tare_kg: 30000, ticket_ref: "DIR-2" }));
    const r2 = await api("wb_api_update_ticket", sha(KEY), "DIR-2", JSON.stringify({ second_weight_kg: 9000 }));
    check("a lighter second weight turns the ticket into unloading: gross 30000, tare 9000, inbound",
      r2.ticket.direction === "inbound" && Number(r2.ticket.gross_kg) === 30000 && Number(r2.ticket.tare_kg) === 9000, JSON.stringify(r2));
    // Normal trucks are untouched.
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 8815, vehicle_no: "UP32AA8815", direction: "inbound", gross_kg: 30000, ticket_ref: "DIR-3" }));
    const r3 = await api("wb_api_update_ticket", sha(KEY), "DIR-3", JSON.stringify({ second_weight_kg: 9000 }));
    check("a normal purchase truck stays inbound with no warning", r3.ticket.direction === "inbound" && Number(r3.ticket.tare_kg) === 9000 && !r3.warning);
    // Once QC has started the ticket is not turned around.
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 8816, vehicle_no: "UP32AA8816", direction: "inbound", gross_kg: 15000, ticket_ref: "DIR-4" }));
    const tk = await one(db, "select id from public.weighbridge_tickets where ticket_ref = 'DIR-4'");
    await as(users.qc_unloading, (tx) => tx.query("select public.start_qc_inbound($1)", [tk.id]));
    let msg = "";
    try { await api("wb_api_update_ticket", sha(KEY), "DIR-4", JSON.stringify({ second_weight_kg: 40000 })); } catch (e) { msg = e.message; }
    check("after QC has started, a heavier second weight is refused with a clear conflict", /CONFLICT: .*QC has already started/.test(msg), msg);
  }

  console.log("\nWeighbridge API: receiving details for the slip");
  {
    const sha = (k) => createHash("sha256").update(k).digest("hex");
    const KEY = "srswb_rcv_" + randomUUID().replaceAll("-", "");
    await as(users.admin, (tx) => tx.query("select public.wb_device_create('Kanta rcv', $1, 'srswb_rc')", [sha(KEY)]));
    const api = (fn, ...args) => one(db, `select public.${fn}(${args.map((_, i) => "$" + (i + 1)).join(", ")}) as r`, args).then((x) => x.r);
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 9901, vehicle_no: "UP32RC9901", direction: "inbound", gross_kg: 24000, ticket_ref: "RCV-1" }));
    const none = await api("wb_api_ticket_receiving", sha(KEY), "RCV-1");
    check("before QC: receiving says not started", none.receiving.qc_status === "not_started" && none.receiving.final === false && none.ticket.rst === 9901, JSON.stringify(none));

    const tk = await one(db, "select id from public.weighbridge_tickets where ticket_ref = 'RCV-1'");
    const v = (await one(db, "select id from public.varieties order by name limit 1")).id;
    const loc = (await one(db, "select id from public.locations order by name limit 1")).id;
    const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
    await as(users.qc_unloading, async (tx) => {
      await tx.query("update public.qc_inbound set location_id = $2, bag_status = 'returned', claim_basis = 'per_qtl', claim_rate = 25, claim_details = 'Discolour' where id = $1", [qid, loc]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received, rejected_bags, returned_sacks) values ($1, 1, $2, 17.5, 400, 6, 4)", [qid, v]);
    });
    const draft = await api("wb_api_ticket_receiving", sha(KEY), "RCV-1");
    check("a draft QC is shown but not final", draft.receiving.qc_status === "draft" && draft.receiving.final === false);
    await as(users.qc_unloading, (tx) => tx.query("select public.submit_qc_inbound($1)", [qid]));
    const r = (await api("wb_api_ticket_receiving", sha(KEY), "RCV-1")).receiving;
    check("after submit: moisture 17.5, bags returned, 400 total / 390 accepted / 6 rejected / 4 returned",
      r.final === true && Number(r.moisture_pct) === 17.5 && r.bag_status === "returned" && r.bags_total === 400 && r.bags_accepted === 390 && r.bags_rejected === 6 && r.bags_returned === 4, JSON.stringify(r));
    check("the claim is sent: ₹25 per quintal, reason Discolour", r.claim?.basis === "per_qtl" && Number(r.claim.rate_per_qtl) === 25 && r.claim.reason === "Discolour", JSON.stringify(r.claim));

    // The same block now rides on every ticket the API returns (get and list).
    const got = (await api("wb_api_get_ticket", sha(KEY), "RCV-1")).ticket;
    check("GET ticket carries receiving: moisture 17.5, bags returned, 390 accepted / 6 rejected",
      got.receiving?.final === true && Number(got.receiving.moisture_pct) === 17.5 && got.receiving.bag_status === "returned" && got.receiving.bags_accepted === 390 && got.receiving.bags_rejected === 6, JSON.stringify(got.receiving));
    const listed = (await api("wb_api_list_tickets", sha(KEY), JSON.stringify({ ticket_ref: "RCV-1" }))).tickets[0];
    check("ticket list carries the same receiving block as /receiving", JSON.stringify(listed?.receiving) === JSON.stringify(r), JSON.stringify(listed?.receiving));

    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 9902, vehicle_no: "UP32RC9902", direction: "outbound", tare_kg: 9000, ticket_ref: "RCV-2" }));
    let msg = "";
    try { await api("wb_api_ticket_receiving", sha(KEY), "RCV-2"); } catch (e) { msg = e.message; }
    check("a sales truck has no receiving details (validation error)", /VALIDATION: receiving details are for purchase/.test(msg), msg);
    const sale = (await api("wb_api_get_ticket", sha(KEY), "RCV-2")).ticket;
    check("a sales ticket has receiving: null", "receiving" in sale && sale.receiving === null, JSON.stringify(sale));
    const fresh = (await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 9903, vehicle_no: "UP32RC9903", direction: "inbound", gross_kg: 20000, ticket_ref: "RCV-3" }))).ticket;
    check("a new purchase ticket says QC not started yet", fresh.receiving?.qc_status === "not_started" && fresh.receiving.final === false, JSON.stringify(fresh.receiving));
    msg = "";
    try { await api("wb_api_ticket_receiving", sha("srswb_wrong_key_0000000000000000"), "RCV-1"); } catch (e) { msg = e.message; }
    check("a wrong key gets nothing", /UNAUTHORISED/.test(msg), msg);
  }

  console.log("\nDashboard: trucks weighed / unloaded, net unloaded, unloading area");
  {
    const d = (await as(users.admin, (tx) => one(tx, "select public.unloading_dashboard() as d"))).d;
    const posted = await one(db, "select count(*)::int as n, coalesce(sum(l.line_net_kg), 0)::numeric as kg from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id where q.status = 'posted'");
    const trucks = await one(db, "select count(*)::int as n from public.qc_inbound where status = 'posted'");
    check("trucks unloaded = posted purchase QC", d.trucks_unloaded.total === trucks.n && trucks.n > 0, JSON.stringify(d.trucks_unloaded));
    check("net unloaded = sum of posted QC lines", Number(d.net_unloaded_kg.total) === Number(posted.kg), `${d.net_unloaded_kg.total} vs ${posted.kg}`);
    const cells = d.unloaded_by_location.reduce((a, r) => a + Number(r.total_kg), 0);
    check("the location × variety table adds up to the total", Math.abs(cells - Number(d.net_unloaded_kg.total)) < 0.01, `${cells}`);
    check("trucks weighed counts purchase tickets", d.trucks_weighed.total >= d.trucks_unloaded.total);
    const area = await one(db, "select coalesce(sum(b.on_hand_kg), 0)::numeric as kg from public.stock_balances b join public.locations l on l.id = b.location_id where l.kind in ('yard', 'raw_store')");
    const areaCells = d.unloading_area.reduce((a, r) => a + Number(r.kg), 0);
    check("paddy in the unloading area = on-hand stock at yard and raw-store locations", Math.abs(areaCells - Math.max(0, Number(area.kg))) < 0.01 || areaCells >= Number(area.kg), `${areaCells} vs ${area.kg}`);
    await expectError("a foreman cannot open the unloading dashboard", users.foreman, (tx) => tx.query("select public.unloading_dashboard()"), /PERMISSION_DENIED/);
  }

  console.log("\nSeveral POs for one truck; 10 q allowance over the PO, more flags the slip");
  {
    const v = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const v2 = (await one(db, "select id from public.varieties where code <> 'HYB' order by code limit 1")).id;
    const loc = (await one(db, "select id from public.locations where code = 'SFDJ'")).id;
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const kav = (await one(db, "select id from public.parties where name = 'Kaveri Agro'")).id;
    const mkPo = (party, kg, rate, variety = v) => as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning id, po_no", [PLANT, party]);
      const l = await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, $3, $4) returning id", [p.id, variety, kg, rate]);
      return { id: l.id, po: p.id, no: p.po_no };
    });
    let rst = 88800;
    const truck = async (netKg, lines) => {
      rst += 1;
      const tk = await as(users.weighbridge_operator, (tx) =>
        one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
                 values ($1, $2, $3, 'inbound', $4, 8000, now() - interval '1 hour') returning id`, [PLANT, rst, `UP 32 MP ${rst}`, netKg + 8000]));
      await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, lines]));
      const t = await one(db, "select po_line_id, po_line_ids from public.weighbridge_tickets where id = $1", [tk.id]);
      const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
      await as(users.qc_unloading, async (tx) => {
        await tx.query("update public.qc_inbound set location_id = $2, bag_status = 'received' where id = $1", [qid, loc]);
        await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received) values ($1, 1, $2, $3, 15, 200)", [qid, v, t.po_line_id]);
        await tx.query("select public.submit_qc_inbound($1)", [qid]);
      });
      await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));
      const alloc = await all(db, "select po_line_id, kg::numeric, over_kg::numeric from public.qc_inbound_po_alloc where qc_id = $1 order by seq", [qid]);
      const slip = await one(db, "select * from public.purchase_slips where qc_id = $1", [qid]);
      return { tk, t, qid, alloc: alloc.map((a) => ({ line: a.po_line_id, kg: Number(a.kg), over: Number(a.over_kg) })), slip };
    };
    const left = async (line) => Number((await one(db, "select remaining_kg from public.po_line_balances where po_line_id = $1", [line])).remaining_kg);

    // The client's example: PO-1 has 100 q, the truck is 130 q; 30 q goes to PO-2.
    const a = await mkPo(ann, 10000, 2200);
    const b = await mkPo(ann, 10000, 2300);
    const t1 = await truck(13000, [a.id, b.id]);
    check("the weighbridge keeps both POs in order (first one is the ticket's PO)", t1.t.po_line_id === a.id && t1.t.po_line_ids.length === 2 && t1.t.po_line_ids[1] === b.id);
    check("130 q truck: 100 q from PO-1, 30 q from PO-2, nothing over",
      t1.alloc.length === 2 && t1.alloc[0].line === a.id && t1.alloc[0].kg === 10000 && t1.alloc[1].line === b.id && t1.alloc[1].kg === 3000 && t1.alloc[1].over === 0, JSON.stringify(t1.alloc));
    check("PO balances: PO-1 0 q left, PO-2 70 q left", (await left(a.id)) === 0 && (await left(b.id)) === 7000);
    check("slip: each part at its PO's rate (100 q × 2200 + 30 q × 2300 = ₹2,89,000), blended ₹2,223.08/q",
      Number(t1.slip.amount) === 289000 && Number(t1.slip.rate_per_qtl) === 2223.08 && t1.slip.flagged === false, JSON.stringify({ a: t1.slip.amount, r: t1.slip.rate_per_qtl }));
    check("the slip keeps the split by PO", t1.slip.po_split?.length === 2 && t1.slip.po_split[0].po_no === a.no && Number(t1.slip.po_split[1].kg) === 3000 && Number(t1.slip.po_split[1].rate) === 2300, JSON.stringify(t1.slip.po_split));

    // The next truck on PO-2 goes exactly 10 q over: within the allowance.
    const t2 = await truck(8000, [b.id]);
    check("80 q on PO-2 with 70 q left: 10 q over, same rate, not flagged",
      t2.alloc.length === 1 && t2.alloc[0].kg === 8000 && t2.alloc[0].over === 1000 && Number(t2.slip.rate_per_qtl) === 2300 && t2.slip.flagged === false && Number(t2.slip.amount) === 184000,
      JSON.stringify({ alloc: t2.alloc, f: t2.slip.flagged }));
    check("PO-2 shows 10 q over (−10 q left)", (await left(b.id)) === -1000);

    // More than the allowance: flagged for the accountant with the reason.
    const c = await mkPo(ann, 10000, 2500);
    const t3 = await truck(13000, [c.id]);
    check("130 q on one PO of 100 q: 30 q over → slip flagged", t3.slip.flagged === true && t3.alloc[0].over === 3000, JSON.stringify(t3.alloc));
    check("the flag says how much over, the allowance and the rate used",
      /30\.00 q over the PO balance \(allowance 10\.00 q\)/.test(t3.slip.flag_reason ?? "") && t3.slip.flag_reason.includes(c.no) && t3.slip.flag_reason.includes("2500"), t3.slip.flag_reason);
    check("a flagged slip is still built at the last PO's rate", Number(t3.slip.rate_per_qtl) === 2500 && Number(t3.slip.amount) === 325000);

    // A PO that is already full is skipped and the next one takes the truck.
    const d = await mkPo(ann, 5000, 2600);
    const t4 = await truck(4000, [c.id, d.id]);
    check("a full PO first in the list takes nothing; the next PO takes the truck",
      t4.alloc.length === 1 && t4.alloc[0].line === d.id && t4.alloc[0].kg === 4000 && t4.slip.flagged === false && Number(t4.slip.rate_per_qtl) === 2600, JSON.stringify(t4.alloc));

    // The allowance is a setting.
    await one(db, "update public.calc_settings set value = 0 where key = 'po_over_allowance_kg' returning key");
    const e = await mkPo(ann, 5000, 2000);
    const t5 = await truck(5100, [e.id]);
    check("allowance set to 0: even 1 q over is flagged", t5.slip.flagged === true);
    await one(db, "update public.calc_settings set value = 1000 where key = 'po_over_allowance_kg' returning key");

    // Refusals at the weighbridge.
    const tk = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
               values ($1, 88899, 'UP 32 MP 88899', 'inbound', 20000, now()) returning id`, [PLANT]));
    const f1 = await mkPo(ann, 10000, 2200);
    const f2 = await mkPo(kav, 10000, 2200);
    const f3 = await mkPo(ann, 10000, 2200, v2);
    await expectError("two POs of different parties are refused", users.weighbridge_operator,
      (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [f1.id, f2.id]]), /another party than the first PO/);
    await expectError("two POs of different varieties are refused", users.weighbridge_operator,
      (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [f1.id, f3.id]]), /same variety/);
    await expectError("the same PO twice is refused", users.weighbridge_operator,
      (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [f1.id, f1.id]]), /picked twice/);
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_parties($1, null, null, $2)", [tk.id, f1.id]));
    const one1 = await one(db, "select po_line_ids from public.weighbridge_tickets where id = $1", [tk.id]);
    check("picking one PO the old way keeps a one-PO list", one1.po_line_ids?.length === 1 && one1.po_line_ids[0] === f1.id);
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, null)", [tk.id]));
    check("clearing the sauda clears the list", (await one(db, "select po_line_ids from public.weighbridge_tickets where id = $1", [tk.id])).po_line_ids === null);
    check("a foreman cannot read how trucks were split over POs",
      (await as(users.foreman, (tx) => all(tx, "select * from public.qc_inbound_po_alloc"))).length === 0);
  }

  console.log("\nPOs by vehicle (\"3 trali @2200\"): one vehicle and its estimate off the PO (approval switched on for these checks)");
  {
    await db.query("update public.calc_settings set value = 1 where key = 'po_deduction_approval'");
    const v = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const loc = (await one(db, "select id from public.locations where code = 'SFDJ'")).id;
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const mkPo = (line) => as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning id, po_no", [PLANT, ann]);
      const l = await one(tx, `insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl, vehicle_type, vehicle_count, kg_per_vehicle)
                               values ($1, 1, $2, $3, $4, $5, $6, $7) returning *`,
        [p.id, v, line.kg ?? 1, line.rate, line.type ?? null, line.count ?? null, line.per ?? null]);
      return { ...l, no: p.po_no };
    });
    let rst = 99100;
    const truck = async (netKg, lines) => {
      rst += 1;
      const tk = await as(users.weighbridge_operator, (tx) =>
        one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
                 values ($1, $2, $3, 'inbound', $4, 6000, now() - interval '1 hour') returning id`, [PLANT, rst, `UP 32 VP ${rst}`, netKg + 6000]));
      await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, lines]));
      const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
      await as(users.qc_unloading, async (tx) => {
        await tx.query("update public.qc_inbound set location_id = $2, bag_status = 'received' where id = $1", [qid, loc]);
        await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received) values ($1, 1, $2, $3, 15, 200)", [qid, v, lines[0]]);
        await tx.query("select public.submit_qc_inbound($1)", [qid]);
      });
      await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qid]));
      const alloc = await all(db, "select po_line_id, kg::numeric, po_kg::numeric, vehicles, over_kg::numeric, needs_approval, approved_at from public.qc_inbound_po_alloc where qc_id = $1 order by seq", [qid]);
      const slip = await one(db, "select * from public.purchase_slips where qc_id = $1", [qid]);
      return { qid, alloc: alloc.map((a) => ({ line: a.po_line_id, kg: Number(a.kg), po: Number(a.po_kg), veh: a.vehicles, over: Number(a.over_kg), wait: a.needs_approval && !a.approved_at })), slip };
    };
    const bal = (line) => one(db, "select remaining_kg::numeric as left, vehicles_used, awaiting_approval from public.po_line_balances where po_line_id = $1", [line]);

    // "Dhan 3 trali 2200": no estimate typed, so the trali setting (90 q) is used.
    const trali = await mkPo({ type: "trali", count: 3, rate: 2200 });
    check("3 trali with no estimate typed = 3 × 90 q = 270 q on the PO", Number(trali.kg_per_vehicle) === 9000 && Number(trali.ordered_kg) === 27000, JSON.stringify(trali));
    // "1 trala @2225" with the estimate changed on the PO.
    const trala = await mkPo({ type: "trala", count: 1, per: 12000, rate: 2225 });
    check("1 trala with 120 q typed on the PO = 120 q", Number(trala.ordered_kg) === 12000);
    await expectError("an unknown vehicle type is refused", users.commercial,
      (tx) => tx.query("insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, vehicle_type, vehicle_count) values ($1, 2, $2, 1, 'bus', 1)", [trali.po_id, v]), /must be pickup, trali, trala or truck/);

    const t1 = await truck(9640, [trali.id]);
    check("a 96.40 q trali takes 1 vehicle and 90 q off the PO (not 96.40 q)",
      t1.alloc.length === 1 && t1.alloc[0].kg === 9640 && t1.alloc[0].po === 9000 && t1.alloc[0].veh === 1 && t1.alloc[0].wait, JSON.stringify(t1.alloc));
    let b = await bal(trali.id);
    check("PO: 180 q and 2 of 3 trali left, 1 deduction awaiting the accountant", Number(b.left) === 18000 && b.vehicles_used === 1 && b.awaiting_approval === 1, JSON.stringify(b));
    check("the slip pays the actual weight at the PO rate: 96.40 q × 2200 = ₹2,12,080, not flagged",
      Number(t1.slip.amount) === 212080 && Number(t1.slip.rate_per_qtl) === 2200 && t1.slip.flagged === false, `${t1.slip.amount}`);
    const ws = await as(users.weighbridge_operator, (tx) => one(tx, "select * from public.weighbridge_open_saudas('inbound') where line_id = $1", [trali.id]));
    check("the weighbridge sees 2 of 3 trali left", ws.vehicle_type === "trali" && ws.vehicle_count === 3 && ws.vehicles_left === 2, JSON.stringify(ws));

    // The slip cannot be approved while the PO deduction waits.
    let msg = "";
    try {
      await db.query("begin");
      await db.query("select set_config('app.via_rpc', 'on', true)");
      await db.query("update public.purchase_slips set status = 'final' where id = $1", [t1.slip.id]);
    } catch (e) { msg = e.message; } finally { await db.query("rollback"); }
    check("a slip is not approved while its PO deduction waits", /Approve the PO deduction/.test(msg), msg);
    const ded = await as(users.accountant, (tx) => all(tx, "select * from public.slip_po_deductions($1)", [t1.slip.id]));
    check("the accountant sees the deduction: PO, 1 trali, 90 q, waiting", ded.length === 1 && ded[0].po_no === trali.no && ded[0].vehicle_type === "trali" && ded[0].vehicles === 1 && Number(ded[0].po_kg) === 9000 && !ded[0].approved_at, JSON.stringify(ded));
    check("…and the slip is listed as awaiting the PO check", (await as(users.accountant, (tx) => all(tx, "select * from public.slips_awaiting_po_check() x"))).some((r) => Object.values(r)[0] === t1.qid));
    await expectError("QC cannot approve the PO deduction", users.qc_unloading, (tx) => tx.query("select public.approve_po_deduction($1)", [t1.slip.id]), /PERMISSION_DENIED/);
    await as(users.accountant, (tx) => tx.query("select public.approve_po_deduction($1)", [t1.slip.id]));
    b = await bal(trali.id);
    check("approved: nothing awaiting, the PO still shows 2 trali left", b.awaiting_approval === 0 && b.vehicles_used === 1 && Number(b.left) === 18000, JSON.stringify(b));

    // One trala booked, two come: the second is flagged.
    const t2 = await truck(13500, [trala.id]);
    check("the booked trala takes 120 q off its PO (actual 135 q)", t2.alloc[0].po === 12000 && t2.alloc[0].kg === 13500 && t2.slip.flagged === false);
    const t3 = await truck(11000, [trala.id]);
    check("a second trala on a 1-trala PO is flagged: no trala left", t3.slip.flagged === true && /has no trala left \(all 1 used\)/.test(t3.slip.flag_reason ?? ""), t3.slip.flag_reason);

    // A full vehicle PO first in the list is skipped; the next PO takes the truck.
    const wpo = await mkPo({ kg: 50000, rate: 2150 });
    const t4 = await truck(10000, [trala.id, wpo.id]);
    check("a vehicle PO with none left is skipped; the weight PO takes the actual 100 q",
      t4.alloc.length === 1 && t4.alloc[0].line === wpo.id && t4.alloc[0].po === 10000 && !t4.alloc[0].wait && t4.slip.flagged === false, JSON.stringify(t4.alloc));

    // The accountant moves the flagged truck to the weight PO.
    await as(users.accountant, (tx) => tx.query("select public.move_po_deduction($1, $2)", [t3.slip.id, wpo.id]));
    const s3 = await one(db, "select * from public.purchase_slips where id = $1", [t3.slip.id]);
    const a3 = await all(db, "select po_line_id, po_kg::numeric, needs_approval from public.qc_inbound_po_alloc where qc_id = $1", [t3.qid]);
    check("moved to the weight PO: 110 q off it, new rate ₹2150, amount ₹2,36,500, no longer flagged",
      a3.length === 1 && a3[0].po_line_id === wpo.id && Number(a3[0].po_kg) === 11000 && Number(s3.rate_per_qtl) === 2150 && Number(s3.amount) === 236500 && s3.flagged === false,
      JSON.stringify({ a3, r: s3.rate_per_qtl, amt: s3.amount }));
    check("the trala PO is back to 1 of 1 used", (await bal(trala.id)).vehicles_used === 1);
    await expectError("QC cannot move a truck to another PO", users.qc_unloading, (tx) => tx.query("select public.move_po_deduction($1, $2)", [t3.slip.id, trala.id]), /PERMISSION_DENIED/);
    const choices = await as(users.accountant, (tx) => all(tx, "select * from public.slip_po_choices($1)", [t3.slip.id]));
    const ch = (line) => choices.find((c) => c.po_line_id === line);
    check("the accountant's 'move to' list shows open POs of the variety, with vehicles or quintals left",
      ch(trali.id)?.vehicles_left === 2 && ch(trala.id)?.vehicles_left === 0 && ch(wpo.id)?.vehicle_type === null && Number(ch(wpo.id)?.remaining_kg) === 29000,
      JSON.stringify(choices.filter((c) => [trali.id, trala.id, wpo.id].includes(c.po_line_id))));

    // Client, 5 Dec: no approval after QC posting (the default).
    await db.query("update public.calc_settings set value = 0 where key = 'po_deduction_approval'");
    const t5 = await truck(9200, [trali.id]);
    check("approval off (default): the trali comes off the PO when QC posts, nothing waits",
      t5.alloc.length === 1 && t5.alloc[0].veh === 1 && t5.alloc[0].po === 9000 && !t5.alloc[0].wait, JSON.stringify(t5.alloc));
    b = await bal(trali.id);
    check("…the PO shows 1 of 3 trali left and nothing awaiting the accountant", b.vehicles_used === 2 && b.awaiting_approval === 0, JSON.stringify(b));
    check("…the slip is not in the PO check list", !(await as(users.accountant, (tx) => all(tx, "select * from public.slips_awaiting_po_check() x"))).some((r) => Object.values(r)[0] === t5.qid));
    let fin = "";
    try {
      await db.query("begin");
      await db.query("select set_config('app.via_rpc', 'on', true)");
      await db.query("update public.purchase_slips set status = 'final' where id = $1", [t5.slip.id]);
    } catch (e) { fin = e.message; } finally { await db.query("rollback"); }
    check("…and its slip can be approved straight away", fin === "", fin);
  }

  console.log("\nGross weight -> Assign sauda -> only then QC (client video, 3 Dec)");
  {
    await db.query("update public.calc_settings set value = 1 where key = 'qc_needs_sauda'");
    const v = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const pol = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning id", [PLANT, ann]);
      return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 50000, 2225) returning id", [p.id, v])).id;
    });
    // First weighing: gross only, sent by the weighbridge machine through the API.
    const sha = (k) => createHash("sha256").update(k).digest("hex");
    const KEY = "srswb_flow_" + randomUUID().replaceAll("-", "");
    await as(users.admin, (tx) => tx.query("select public.wb_device_create('Kanta flow', $1, 'srswb_fl')", [sha(KEY)]));
    const api = (fn, ...args) => one(db, `select public.${fn}(${args.map((_, i) => "$" + (i + 1)).join(", ")}) as r`, args).then((x) => x.r);
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 99501, vehicle_no: "UP41AX6953", direction: "inbound", gross_kg: 20500, ticket_ref: "FLOW-1" }));
    const tk = await one(db, "select id, status::text from public.weighbridge_tickets where ticket_ref = 'FLOW-1'");
    check("a truck with only its gross weight is waiting (not an exception)", tk.status === "awaiting_qc", tk.status);
    const findQc = () => as(users.qc_unloading, (tx) => all(tx, "select * from public.purchase_qc_search('99501')"));
    check("before the sauda: the QC man does not see the truck", (await findQc()).length === 0);
    await expectError("before the sauda: QC cannot start on it", users.qc_unloading,
      (tx) => tx.query("select public.start_qc_inbound($1)", [tk.id]), /has no sauda yet/);
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [pol]]));
    const seen = await findQc();
    check("after the sauda: the QC man sees the truck with its PO", seen.length === 1 && /^PO-/.test(seen[0].po_no ?? ""), JSON.stringify(seen));
    const qid = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [tk.id]))).id;
    check("after the sauda: QC starts", !!qid);
    // Second weighing after unloading completes the ticket.
    const r = await api("wb_api_update_ticket", sha(KEY), "FLOW-1", JSON.stringify({ second_weight_kg: 7500 }));
    check("the second (empty) weight after unloading completes the ticket: net 130 q", r.result === "completed" && Number(r.ticket.net_kg) === 13000, JSON.stringify(r));

    // RST typed in by hand, then the machine sends the same RST for another truck (seen live on 3 Dec).
    const typed = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
               values ($1, 99602, 'UP 32 HH 2342', 'inbound', 30000, 10000, now() - interval '1 hour') returning id, pid, status::text`, [PLANT]));
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 99602, vehicle_no: "UP41T7395", direction: "inbound", gross_kg: 19640, ticket_ref: "FLOW-2" }));
    const m2 = await one(db, "select status::text, resolution_note, exception_reason from public.weighbridge_tickets where ticket_ref = 'FLOW-2'");
    check("machine RST that was only typed in by hand before: the machine's truck goes to Assign sauda, not Exceptions",
      m2.status === "awaiting_qc" && m2.exception_reason === null && m2.resolution_note?.includes(typed.pid), JSON.stringify(m2));
    check("…and the typed entry is left as it was", (await one(db, "select status::text from public.weighbridge_tickets where id = $1", [typed.id])).status === typed.status);
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 99602, vehicle_no: "UP41ZZ0001", direction: "inbound", gross_kg: 18000, ticket_ref: "FLOW-3" }));
    check("two machine tickets with one RST still go to Exceptions (a real clash)",
      (await one(db, "select status::text from public.weighbridge_tickets where ticket_ref = 'FLOW-3'")).status === "exception");
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 99603, vehicle_no: "UP41AA1111", direction: "inbound", gross_kg: 18000, ticket_ref: "FLOW-4" }));
    const typed2 = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
               values ($1, 99603, 'UP 41 BB 2222', 'inbound', 21000, now()) returning status::text`, [PLANT]));
    check("typing by hand an RST the machine already used goes to Exceptions", typed2.status === "exception");
    const second = await api("wb_api_update_ticket", sha(KEY), "FLOW-2", JSON.stringify({ second_weight_kg: 7000 }));
    check("the machine's second weight lands on its own ticket, not the typed one with the same RST",
      second.result === "completed" && second.ticket.vehicle_no === "UP41T7395" && Number(second.ticket.net_kg) === 12640, JSON.stringify(second.ticket));
  }

  console.log("\nAssign sauda: the operator picks PO or SO (client, 5 Dec)");
  {
    const v = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const cust = (await one(db, "select id from public.parties where name = 'Sunrise Exports'")).id;
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const sol = await as(users.commercial, async (tx) => {
      const s = await one(tx, "insert into public.sales_orders (plant_id, customer_id) values ($1, $2) returning id, so_no", [PLANT, cust]);
      return { ...(await one(tx, "insert into public.so_lines (so_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 30000, 3100) returning id", [s.id, v])), so_no: s.so_no };
    });
    const pol = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning id", [PLANT, ann]);
      return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 50000, 2225) returning id", [p.id, v])).id;
    });
    const sha = (k) => createHash("sha256").update(k).digest("hex");
    const KEY = "srswb_so_" + randomUUID().replaceAll("-", "");
    await as(users.admin, (tx) => tx.query("select public.wb_device_create('Kanta SO', $1, 'srswb_so')", [sha(KEY)]));
    const api = (fn, ...args) => one(db, `select public.${fn}(${args.map((_, i) => "$" + (i + 1)).join(", ")}) as r`, args).then((x) => x.r);
    // The machine sends no direction: the empty sales lorry arrives as a purchase with its one weight as gross.
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 99701, vehicle_no: "HR55AB1234", direction: "inbound", gross_kg: 9000, ticket_ref: "SO-FLOW-1" }));
    const tk = await one(db, "select id from public.weighbridge_tickets where ticket_ref = 'SO-FLOW-1'");
    const outList = await as(users.weighbridge_operator, (tx) => all(tx, "select * from public.weighbridge_open_saudas('outbound')"));
    const mine = outList.find((l) => l.line_id === sol.id);
    check("the SO list at the weighbridge shows open SOs with what is left", mine?.order_no === sol.so_no && Number(mine.remaining_kg) === 30000, JSON.stringify(mine));
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [pol]]));
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_sale($1, $2)", [tk.id, sol.id]));
    let t = await one(db, "select direction::text, gross_kg, tare_kg, so_line_id, po_line_id, po_line_ids, party_id from public.weighbridge_tickets where id = $1", [tk.id]);
    check("choosing an SO makes it a sales truck: the first weight is its empty weight (tare), the PO is taken off, the customer is set",
      t.direction === "outbound" && t.gross_kg === null && Number(t.tare_kg) === 9000 && t.so_line_id === sol.id && t.po_line_id === null && t.po_line_ids === null && t.party_id === cust,
      JSON.stringify(t));
    check("…it leaves the purchase QC list", (await as(users.qc_unloading, (tx) => all(tx, "select * from public.purchase_qc_search('99701')"))).length === 0);
    const sq = await as(users.qc_loading, (tx) => all(tx, "select * from public.sales_qc_search('99701')"));
    check("…and shows in Sales QC with its SO", sq.length === 1 && sq[0].so_no === sol.so_no && sq[0].party === "Sunrise Exports", JSON.stringify(sq));

    // Back to a purchase, then a sale again.
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [pol]]));
    t = await one(db, "select direction::text, gross_kg, tare_kg, so_line_id, po_line_id from public.weighbridge_tickets where id = $1", [tk.id]);
    check("choosing a PO again makes it a purchase truck: the weight is the gross again, the SO is taken off",
      t.direction === "inbound" && Number(t.gross_kg) === 9000 && t.tare_kg === null && t.so_line_id === null && t.po_line_id === pol, JSON.stringify(t));
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_sale($1, $2)", [tk.id, sol.id]));

    const qo = (await as(users.qc_loading, (tx) => one(tx, "select public.start_qc_outbound($1) as id", [tk.id]))).id;
    check("Sales QC starts on it", !!qo);
    await expectError("once Sales QC has started it cannot be turned back into a purchase", users.weighbridge_operator,
      (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [pol]]), /Sales QC has already started/);
    // The loaded lorry is weighed: the second weight is the gross.
    const r = await api("wb_api_update_ticket", sha(KEY), "SO-FLOW-1", JSON.stringify({ second_weight_kg: 39000 }));
    check("the loaded weight completes the sales ticket: net 300 q", r.result === "completed" && Number(r.ticket.gross_kg) === 39000 && Number(r.ticket.net_kg) === 30000, JSON.stringify(r));

    // A purchase truck already in Purchase QC cannot be made a sale.
    await api("wb_api_create_ticket", sha(KEY), JSON.stringify({ rst: 99702, vehicle_no: "UP41AX0002", direction: "inbound", gross_kg: 21000, ticket_ref: "SO-FLOW-2" }));
    const tk2 = await one(db, "select id from public.weighbridge_tickets where ticket_ref = 'SO-FLOW-2'");
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk2.id, [pol]]));
    await as(users.qc_unloading, (tx) => tx.query("select public.start_qc_inbound($1)", [tk2.id]));
    await expectError("a truck already in Purchase QC cannot be made a sale", users.weighbridge_operator,
      (tx) => tx.query("select public.set_ticket_sale($1, $2)", [tk2.id, sol.id]), /Purchase QC has already started/);
    await expectError("only the weighbridge / admin / management choose it", users.qc_loading,
      (tx) => tx.query("select public.set_ticket_sale($1, $2)", [tk.id, sol.id]), /./);
  }

  console.log("\nTransport: every sales dispatch is tracked to its destination");
  {
    const trip = await as(users.accountant, (tx) => one(tx, "select * from public.transport_trip_list where qc_id = $1", [oq]));
    check("a posted sales dispatch makes a transport entry automatically, with vehicle, customer, SO, bags and weight",
      !!trip && /^TR-\d{5}$/.test(trip.pid) && trip.vehicle_no === "HR 38 AE 5567" && trip.customer === "Sunrise Exports" && trip.so_no === so.so_no
        && trip.bags === 65 && Number(trip.net_kg) === 3250 && trip.trip_status === "in_transit" && trip.unloaded === false,
      JSON.stringify(trip && { pid: trip.pid, v: trip.vehicle_no, c: trip.customer, so: trip.so_no, bags: trip.bags, kg: trip.net_kg, st: trip.trip_status }));
    check("a dispatch that is not posted has no transport entry", !(await one(db, "select 1 as x from public.transport_trips where qc_id = $1", [oq2])));

    // Dispatched 5 days ago, 2 days to Gandhidham: 3 days overdue.
    await db.query("update public.transport_trips set dispatched_at = now() - interval '5 days' where id = $1", [trip.id]);
    await as(users.commercial, (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [trip.id,
      JSON.stringify({ from_place: "Barabanki", to_place: "Gandhidham", transporter: "Shiv Roadlines", freight_amount: "42000", eta_days: "2" })]));
    let t = await as(users.commercial, (tx) => one(tx, "select * from public.transport_trip_list where id = $1", [trip.id]));
    check("route, transporter, freight and 2 days to reach are saved; expected date = dispatch + 2 days",
      t.to_place === "Gandhidham" && t.transporter === "Shiv Roadlines" && Number(t.freight_amount) === 42000 && t.eta_days === 2, JSON.stringify({ to: t.to_place, eta: t.eta_days, exp: t.expected_on }));
    check("past the expected date and not unloaded: overdue by 3 days", t.trip_status === "overdue" && t.days_overdue === 3, `${t.trip_status} ${t.days_overdue}`);
    check("the overdue count reaches the people who handle transport", (await as(users.accountant, (tx) => one(tx, "select public.transport_overdue_count() as n"))).n >= 1);
    check("…but not others", (await as(users.foreman, (tx) => one(tx, "select public.transport_overdue_count() as n"))).n === 0);

    await as(users.commercial, (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [trip.id, JSON.stringify({ unloaded: true })]));
    t = await as(users.commercial, (tx) => one(tx, "select * from public.transport_trip_list where id = $1", [trip.id]));
    check("ticking Unloaded records who and the date, and it is no longer overdue",
      t.unloaded === true && !!t.unloaded_on && t.unloaded_by === users.commercial && t.trip_status === "unloaded" && t.days_overdue === 0, JSON.stringify({ st: t.trip_status, by: t.unloaded_by_name }));
    await as(users.accountant, (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [trip.id, JSON.stringify({ freight_paid: true, payment_received: true })]));
    t = await as(users.accountant, (tx) => one(tx, "select * from public.transport_trip_list where id = $1", [trip.id]));
    check("freight paid and payment received ticked by the accountant: the trip is closed",
      t.freight_paid && t.payment_received && t.freight_paid_by === users.accountant && t.trip_status === "closed", JSON.stringify({ st: t.trip_status }));
    await as(users.accountant, (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [trip.id, JSON.stringify({ payment_received: false })]));
    t = await as(users.accountant, (tx) => one(tx, "select * from public.transport_trip_list where id = $1", [trip.id]));
    check("a tick can be taken off again (who / when cleared)", t.payment_received === false && t.payment_received_by === null && t.trip_status === "unloaded");

    await expectError("a QC loader cannot change transport", users.qc_loading,
      (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [trip.id, JSON.stringify({ unloaded: false })]), /PERMISSION_DENIED/);
    check("a foreman cannot see transport", (await as(users.foreman, (tx) => all(tx, "select * from public.transport_trips"))).length === 0);
    await expectError("estimated days are checked", users.commercial,
      (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [trip.id, JSON.stringify({ eta_days: "90" })]), /between 0 and 60/);
    let direct = "";
    try { await as(users.commercial, (tx) => tx.query("update public.transport_trips set unloaded = false where id = $1", [trip.id])); } catch (e) { direct = e.message; }
    check("the table cannot be changed directly, only through the transport actions",
      (await one(db, "select unloaded from public.transport_trips where id = $1", [trip.id])).unloaded === true, direct);

    // Reversing the dispatch cancels its transport entry.
    await as(users.qc_head, (tx) => tx.query("select public.reverse_qc_outbound($1, 'Wrong truck')", [oq]));
    const c = await one(db, "select cancelled, cancel_reason from public.transport_trips where id = $1", [trip.id]);
    check("a reversed dispatch cancels its transport entry", c.cancelled === true && /Wrong truck/.test(c.cancel_reason ?? ""), JSON.stringify(c));
    await expectError("a cancelled entry cannot be changed", users.commercial,
      (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [trip.id, JSON.stringify({ unloaded: true })]), /cancelled/);
  }

  console.log("\nClient 16 Dec: purchase QC posts without approval");
  {
    await db.query("update public.calc_settings set value = 0 where key in ('purchase_qc_approval', 'qc_needs_sauda')");
    const ticket = (rst, vehicle) => as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
               values ($1, $2, $3, 'inbound', 20000, '2026-10-20 10:00+05:30') returning *`, [PLANT, rst, vehicle]));
    const qcOn = async (t) => {
      const id = (await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [t.id]))).id;
      await as(users.qc_unloading, async (tx) => {
        await tx.query("update public.qc_inbound set location_id = $2 where id = $1", [id, loc["YARD-A"]]);
        await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received, rejected_bags) values ($1, 1, $2, 14, 100, 0)", [id, ids.PB1121]);
        await tx.query("select public.submit_qc_inbound($1)", [id]);
      });
      return id;
    };
    const st = async (id) => (await one(db, "select status from public.qc_inbound where id = $1", [id])).status;

    const tA = await ticket(8801, "UP 41 AA 8801");
    const qA = await qcOn(tA);
    check("QC submitted before the tare: waits (cannot post without the second weight)", (await st(qA)) === "submitted");
    await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 8000)", [tA.id]));
    check("…and posts on its own the moment the tare is recorded", (await st(qA)) === "posted");
    const mv = await one(db, "select sum(qty_kg) as kg from public.stock_movements where reference_id = $1", [qA]);
    check("posting on its own adds the stock (12,000 kg net)", Number(mv.kg) === 12000, mv.kg);
    check("the ticket shows posted", (await one(db, "select status from public.weighbridge_tickets where id = $1", [tA.id])).status === "posted");

    const tB = await ticket(8802, "UP 41 AA 8802");
    await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 9000)", [tB.id]));
    const qB = await qcOn(tB);
    check("truck already weighed: the QC man's submit posts it straight away", (await st(qB)) === "posted");

    await db.query("update public.calc_settings set value = 1 where key = 'purchase_qc_approval'");
    const tC = await ticket(8803, "UP 41 AA 8803");
    await as(users.weighbridge_operator, (tx) => tx.query("select public.complete_weighing($1, null, 9000)", [tC.id]));
    const qC = await qcOn(tC);
    check("setting purchase_qc_approval = 1 brings the manager approval back", (await st(qC)) === "submitted");
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [qC]));
    check("…and the manager can still post by hand", (await st(qC)) === "posted");
    await db.query("update public.calc_settings set value = 0 where key = 'purchase_qc_approval'");
  }

  console.log("\nClient 16 Dec: sales posting with transporter, freight per quintal and 1% TDS");
  {
    const s16 = await as(users.commercial, async (tx) => {
      const s = await one(tx, `insert into public.sales_orders (plant_id, customer_id, for_place, billing_name, packing_kg, cd_pct, cd_days, brokerage_pct,
                                 moisture_max_pct, daane_g, kett, grain_length_mm, loading_from)
                               values ($1, $2, 'Gharunda', 'Suryansh Enterprise', 50, 1, 12, 1, 13, 300, 32, 6.80, '2026-12-18') returning *`, [PLANT, party["Sunrise Exports"]]);
      await tx.query("insert into public.so_lines (so_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 84000, 4550)", [s.id, ids.PB1121]);
      return s;
    });
    check("a sales order keeps the sauda terms (F.O.R Gharunda, 50 kg packing, CD 1% on day 12, brokerage 1%, moisture 13%, daane 300 g, Kett 32, 6.80 mm, billing, loading from)",
      s16.for_place === "Gharunda" && Number(s16.packing_kg) === 50 && Number(s16.cd_pct) === 1 && s16.cd_days === 12 && Number(s16.brokerage_pct) === 1
        && Number(s16.moisture_max_pct) === 13 && Number(s16.daane_g) === 300 && Number(s16.kett) === 32 && Number(s16.grain_length_mm) === 6.8
        && s16.billing_name === "Suryansh Enterprise" && String(s16.loading_from).length > 0, JSON.stringify(s16));
    const l16 = await one(db, "select id from public.so_lines where so_id = $1", [s16.id]);
    const ot = await as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, tare_kg, weighed_at)
               values ($1, 8810, 'HR 05 AB 8810', 'outbound', 10000, '2026-10-21 10:00+05:30') returning *`, [PLANT]));
    const oq16 = (await as(users.qc_loading, (tx) => one(tx, "select public.start_qc_outbound($1) as id", [ot.id]))).id;
    await as(users.qc_loading, async (tx) => {
      await tx.query("update public.qc_outbound set location_id = $2, driver_phone = '9800000016' where id = $1", [oq16, loc["FG-1"]]);
      await tx.query("insert into public.qc_outbound_lines (qc_id, line_no, variety_id, so_line_id, bags, bag_weight_kg) values ($1, 1, $2, $3, 20, 50)", [oq16, ids.PB1121, l16.id]);
      await tx.query("select public.submit_qc_outbound($1)", [oq16]);
    });
    await expectError("the QC loader cannot approve & post a sale", users.qc_loading,
      (tx) => tx.query("select public.post_qc_outbound_with_freight($1, 'ok', 'Shiv Roadlines', 50)", [oq16]), /PERMISSION_DENIED/);
    await expectError("freight per quintal cannot be negative", users.qc_head,
      (tx) => tx.query("select public.post_qc_outbound_with_freight($1, 'ok', 'Shiv Roadlines', -5)", [oq16]), /negative/);
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_outbound_with_freight($1, 'Stock checked', 'Shiv Roadlines', 50)", [oq16]));
    const tr = await as(users.commercial, (tx) => one(tx, "select * from public.transport_trip_list where qc_id = $1", [oq16]));
    check("manager's transporter and ₹50/q are on the transport entry; freight = 10 q × 50 = ₹500",
      tr?.transporter === "Shiv Roadlines" && Number(tr.freight_rate_per_qtl) === 50 && Number(tr.freight_amount) === 500, JSON.stringify(tr && { t: tr.transporter, r: tr.freight_rate_per_qtl, f: tr.freight_amount, kg: tr.net_kg }));
    check("1% TDS (₹5) is deducted: ₹495 payable to the transporter",
      Number(tr.tds_pct) === 1 && Number(tr.tds_amount) === 5 && Number(tr.freight_payable) === 495, JSON.stringify({ tds: tr.tds_amount, pay: tr.freight_payable }));
    await as(users.commercial, (tx) => tx.query("select public.update_transport_trip($1, $2::jsonb)", [tr.id, JSON.stringify({ freight_rate_per_qtl: "60" })]));
    const tr2 = await as(users.commercial, (tx) => one(tx, "select * from public.transport_trip_list where id = $1", [tr.id]));
    check("changing the rate on Transport recalculates: ₹600 freight, ₹6 TDS, ₹594 payable",
      Number(tr2.freight_amount) === 600 && Number(tr2.tds_amount) === 6 && Number(tr2.freight_payable) === 594, JSON.stringify({ f: tr2.freight_amount, tds: tr2.tds_amount }));

    console.log("\nClient 16 Dec: only an admin edits a sales order");
    await expectError("commercial cannot change the order details", users.commercial,
      (tx) => tx.query("update public.sales_orders set billing_name = 'Other' where id = $1", [s16.id]), /Only an admin/);
    await expectError("commercial cannot change a line", users.commercial,
      (tx) => tx.query("update public.so_lines set rate_per_qtl = 1 where so_id = $1", [s16.id]), /Only an admin/);
    await as(users.commercial, (tx) => tx.query("update public.sales_orders set status = 'closed', status_reason = 'Done' where id = $1", [s16.id]));
    check("commercial can still close / reopen an order", (await one(db, "select status from public.sales_orders where id = $1", [s16.id])).status === "closed");
    await as(users.commercial, (tx) => tx.query("update public.sales_orders set status = 'open', status_reason = null where id = $1", [s16.id]));
    await expectError("only an admin can use the edit function", users.commercial,
      (tx) => tx.query("select public.edit_sales_order($1, '{}'::jsonb, $2::jsonb)", [s16.id, JSON.stringify([{ id: l16.id, variety_id: ids.PB1121, ordered_kg: 90000 }])]), /PERMISSION_DENIED/);
    await as(users.admin, (tx) => tx.query("select public.edit_sales_order($1, $2::jsonb, $3::jsonb)", [s16.id,
      JSON.stringify({ for_place: "Karnal", billing_name: "Suryansh Enterprise", packing_kg: "50", cd_pct: "1", cd_days: "12", brokerage_pct: "1" }),
      JSON.stringify([{ id: l16.id, variety_id: ids.PB1121, ordered_kg: 90000, rate_per_qtl: 4600 }, { variety_id: ids.IR64, ordered_kg: 5000, rate_per_qtl: 3000 }])]));
    const ed = await one(db, "select for_place, (select json_agg(json_build_object('kg', ordered_kg, 'rate', rate_per_qtl) order by line_no) from public.so_lines where so_id = $1) as lines from public.sales_orders where id = $1", [s16.id]);
    check("admin edits the terms and lines (84 → 90 MT at ₹4600, one line added)",
      ed.for_place === "Karnal" && ed.lines.length === 2 && Number(ed.lines[0].kg) === 90000 && Number(ed.lines[0].rate) === 4600, JSON.stringify(ed));
    const manoj = await one(db, "insert into public.brokers (name) values ('Manoj (SO test)') returning id");
    const l16b = await one(db, "select id from public.so_lines where so_id = $1 and line_no = 2", [s16.id]);
    await as(users.admin, (tx) => tx.query("select public.edit_sales_order($1, $2::jsonb, $3::jsonb)", [s16.id,
      JSON.stringify({ broker_id: manoj.id, for_place: "Karnal" }), JSON.stringify([{ id: l16.id, variety_id: ids.PB1121, ordered_kg: 90000, rate_per_qtl: 4600 }, { id: l16b.id, variety_id: ids.IR64, ordered_kg: 5000, rate_per_qtl: 3000 }])]));
    check("client 17 Dec: admin sets the broker on a sales order", (await one(db, "select broker_id from public.sales_orders where id = $1", [s16.id])).broker_id === manoj.id);
    await as(users.admin, (tx) => tx.query("select public.edit_sales_order($1, $2::jsonb, $3::jsonb)", [s16.id,
      JSON.stringify({ for_place: "Karnal" }), JSON.stringify([{ id: l16.id, variety_id: ids.PB1121, ordered_kg: 90000, rate_per_qtl: 4600 }, { id: l16b.id, variety_id: ids.IR64, ordered_kg: 5000, rate_per_qtl: 3000 }])]));
    check("…an edit that does not send the broker leaves it as it was", (await one(db, "select broker_id from public.sales_orders where id = $1", [s16.id])).broker_id === manoj.id);
    await expectError("commercial cannot change the broker directly", users.commercial,
      (tx) => tx.query("update public.sales_orders set broker_id = null where id = $1", [s16.id]), /Only an admin/);
    await expectError("a line cannot go below what is already dispatched", users.admin,
      (tx) => tx.query("select public.edit_sales_order($1, '{}'::jsonb, $2::jsonb)", [s16.id, JSON.stringify([{ id: l16.id, variety_id: ids.PB1121, ordered_kg: 500 }])]), /already dispatched/);
    await expectError("a line with trucks against it cannot be removed", users.admin,
      (tx) => tx.query("select public.edit_sales_order($1, '{}'::jsonb, $2::jsonb)", [s16.id, JSON.stringify([{ variety_id: ids.IR64, ordered_kg: 5000 }])]), /cannot be removed/);
  }

  console.log("\nClient 20 Dec: store room (items, in / out log)");
  {
    const cust = randomUUID();
    await db.query("insert into auth.users (id, email) values ($1, 'store@test.local')", [cust]);
    await db.query("update public.profiles set role = 'store_custodian', plant_id = $2 where id = $1", [cust, PLANT]);
    const res = await as(cust, (tx) => one(tx, "select public.store_import($1::jsonb) as r", [JSON.stringify([
      { item_no: "40MM", store_no: "1", box_no: "", qty: "11", item_name: "Steam valve" },
      { item_no: "50MM", store_no: "1", qty: "2", item_name: "Gate valve" },
      { item_no: "50MM", store_no: "1", qty: "1", item_name: "Ball valve" },
      { item_no: "", store_no: "1", qty: "1", item_name: "No number" },
    ])]));
    check("the Google Sheet rows come in (same item number, different item names are separate)", res.r.added === 3 && res.r.not_read === 1, JSON.stringify(res.r));
    const again = await as(cust, (tx) => one(tx, "select public.store_import($1::jsonb) as r", [JSON.stringify([{ item_no: "40mm", store_no: "1", qty: "99", item_name: "steam valve" }])]));
    check("importing again does not add the same item twice or change its stock", again.r.already_there === 1 && again.r.added === 0, JSON.stringify(again.r));
    const sv = await one(db, "select * from public.store_items where item_name = 'STEAM VALVE' and item_no = '40MM'");
    check("opening stock 11, with an opening entry in the log", Number(sv.qty) === 11 && !!(await one(db, "select 1 as x from public.store_entries where item_id = $1 and direction = 'opening' and qty = 11", [sv.id])));
    const no = (await as(cust, (tx) => one(tx, "select public.store_entry($1, 'out', 3, 'Ramesh fitter', 'Boiler line') as n", [sv.id]))).n;
    let e = await one(db, "select * from public.store_entries where entry_no = $1", [no]);
    check("3 taken out by Ramesh: stock 8, the log shows who took it", /^ST-\d{5}$/.test(no) && Number(e.balance_after) === 8 && e.taken_by === "Ramesh fitter" && e.entered_by === cust,
      JSON.stringify(e));
    await as(cust, (tx) => tx.query("select public.store_entry($1, 'in', 5, 'From Lucknow supplier')", [sv.id]));
    check("5 came in: stock 13", Number((await one(db, "select qty from public.store_items where id = $1", [sv.id])).qty) === 13);
    await expectError("cannot take out more than is in the store", cust, (tx) => tx.query("select public.store_entry($1, 'out', 50, 'Ramesh')", [sv.id]), /Only 13/);
    await expectError("taking out needs a name", cust, (tx) => tx.query("select public.store_entry($1, 'out', 1, '')", [sv.id]), /who is taking/);
    await expectError("the weighbridge operator cannot use the store room", users.weighbridge_operator,
      (tx) => tx.query("select public.store_entry($1, 'out', 1, 'x')", [sv.id]), /PERMISSION_DENIED/);
    check("…nor see it", (await as(users.weighbridge_operator, (tx) => all(tx, "select * from public.store_items"))).length === 0);
    let direct = "";
    try { await as(cust, (tx) => tx.query("update public.store_items set qty = 100 where id = $1", [sv.id])); } catch (err) { direct = err.message; }
    check("stock cannot be changed directly, only by entries", Number((await one(db, "select qty from public.store_items where id = $1", [sv.id])).qty) === 13, direct);
    const sum = await one(db, "select sum(case direction when 'out' then -qty else qty end) as s from public.store_entries where item_id = $1", [sv.id]);
    check("the log adds up to the stock", Number(sum.s) === 13, sum.s);
  }

  console.log("\nClient 25 Dec: the accountant approves a sauda assigned after weighing");
  {
    await db.query("update public.calc_settings set value = 1 where key in ('sauda_needs_approval', 'qc_needs_sauda')");
    const v = (await one(db, "select id from public.varieties where code = 'HYB'")).id;
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const cust = (await one(db, "select id from public.parties where name = 'Sunrise Exports'")).id;
    const newPo = () => as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning id", [PLANT, ann]);
      return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 90000, 2225) returning id", [p.id, v])).id;
    });
    const [pol, pol2] = [await newPo(), await newPo()];
    const sol = await as(users.commercial, async (tx) => {
      const s = await one(tx, "insert into public.sales_orders (plant_id, customer_id) values ($1, $2) returning id", [PLANT, cust]);
      return (await one(tx, "insert into public.so_lines (so_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 30000, 3100) returning id", [s.id, v])).id;
    });
    const weigh = (rst, veh, dir = "inbound") => as(users.weighbridge_operator, (tx) =>
      one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, ${dir === "inbound" ? "gross_kg" : "tare_kg"}, weighed_at)
               values ($1, $2, $3, $4, 15000, now()) returning id, status::text`, [PLANT, rst, veh, dir]));
    const tick = (id) => one(db, "select po_line_id, so_line_id, direction::text, sauda_approved_at, sauda_approved_by, sauda_return_note, tare_kg from public.weighbridge_tickets where id = $1", [id]);
    const op = (sql, args) => as(users.weighbridge_operator, (tx) => tx.query(sql, args));
    const acc = (sql, args) => as(users.accountant, (tx) => tx.query(sql, args));

    const a = await weigh(99901, "UP41AP0001");
    check("a truck is weighed without any PO or SO", a.status === "awaiting_qc", a.status);
    await op("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [a.id, [pol]]);
    await expectError("assigned but not approved: QC cannot start", users.qc_unloading, (tx) => tx.query("select public.start_qc_inbound($1)", [a.id]), /waiting for the accountant/);
    check("…and the QC man does not see it", (await as(users.qc_unloading, (tx) => all(tx, "select * from public.purchase_qc_search('99901')"))).length === 0);
    const list = await as(users.accountant, (tx) => all(tx, "select * from public.sauda_approvals()"));
    const row = list.find((r) => r.ticket_id === a.id);
    check("the accountant sees it with PO, party and rate", /^PO-/.test(row?.order_no ?? "") && row.party === "Annapurna Trading Co" && Number(row.rate_per_qtl) === 2225, JSON.stringify(row));
    await expectError("the weighbridge operator cannot approve", users.weighbridge_operator, (tx) => tx.query("select public.approve_ticket_sauda($1, $2)", [a.id, pol]), /PERMISSION|not allowed/i);
    await op("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [a.id, [pol2]]);
    await expectError("a sauda changed meanwhile is not approved unseen", users.accountant, (tx) => tx.query("select public.approve_ticket_sauda($1, $2)", [a.id, pol]), /changed meanwhile/);
    await expectError("the weighbridge operator cannot use the accountant's change", users.weighbridge_operator, (tx) => tx.query("select public.change_ticket_sauda($1, 'po', $2)", [a.id, pol]), /PERMISSION|not allowed/i);
    let t;
    await op("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [a.id, [pol]]);
    await op("select public.complete_weighing($1, null, 5000)", [a.id]);
    check("the second weight does not wait for the approval", true);
    await acc("select public.approve_ticket_sauda($1, $2)", [a.id, pol]);
    t = await tick(a.id);
    check("approved: who and when are kept, the note is cleared", t.sauda_approved_at !== null && t.sauda_approved_by === users.accountant && t.sauda_return_note === null);
    await expectError("after approval the operator cannot change the PO", users.weighbridge_operator,
      (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [a.id, [pol2]]), /already approved/);
    check("QC sees it and starts", (await as(users.qc_unloading, (tx) => all(tx, "select * from public.purchase_qc_search('99901')"))).length === 1
      && !!(await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [a.id]))).id);

    const b = await weigh(99902, "UP41AP0002");
    await op("select public.set_sauda_at_weighing($1, 'po', $2)", [b.id, pol]);
    check("PO picked on the weighing screen: it goes to the accountant too", (await tick(b.id)).sauda_approved_at === null
      && (await as(users.accountant, (tx) => all(tx, "select * from public.sauda_approvals()"))).some((r) => r.ticket_id === b.id));
    await acc("select public.approve_ticket_sauda($1, $2)", [b.id, pol]);
    check("…approved: QC starts", !!(await as(users.qc_unloading, (tx) => one(tx, "select public.start_qc_inbound($1) as id", [b.id]))).id);
    await expectError("that short cut works only once, at weighing", users.weighbridge_operator, (tx) => tx.query("select public.set_sauda_at_weighing($1, 'po', $2)", [b.id, pol2]), /Use Assign sauda/);
    const c = await weigh(99903, "UP41AP0003", "outbound");
    await op("select public.set_sauda_at_weighing($1, 'so', $2)", [c.id, sol]);
    t = await tick(c.id);
    check("SO picked on the weighing screen: customer order set, empty weight kept", t.so_line_id === sol && t.direction === "outbound" && Number(t.tare_kg) === 15000);
    await acc("select public.approve_ticket_sauda($1, $2)", [c.id, sol]);
    check("…and Sales QC starts once approved", !!(await as(users.qc_loading, (tx) => one(tx, "select public.start_qc_outbound($1) as id", [c.id]))).id);
    const d = await weigh(99904, "UP41AP0004", "outbound");
    await expectError("a sales lorry without an SO waits too", users.qc_loading, (tx) => tx.query("select public.start_qc_outbound($1)", [d.id]), /no sales order yet/);
    await op("select public.set_ticket_sale($1, $2)", [d.id, sol]);
    await expectError("…and after assignment waits for the approval", users.qc_loading, (tx) => tx.query("select public.start_qc_outbound($1)", [d.id]), /waiting for the accountant/);
    await acc("select public.approve_ticket_sauda($1, $2)", [d.id, sol]);
    check("…approved: Sales QC starts", !!(await as(users.qc_loading, (tx) => one(tx, "select public.start_qc_outbound($1) as id", [d.id]))).id);
    check("approved trucks are listed for the accountant", (await as(users.accountant, (tx) => all(tx, "select * from public.sauda_approvals(true)"))).length >= 2);

    console.log("\nClient 26 Dec: QC does not wait for the sauda; the accountant corrects a wrong one");
    await db.query("update public.calc_settings set value = 0 where key in ('qc_waits_for_sauda', 'purchase_qc_approval')");
    const v2 = (await one(db, "insert into public.varieties (code, name) values ('QCB', 'Paddy QCB') returning id")).id;
    const pol3 = await as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id) values ($1, $2) returning id", [PLANT, ann]);
      return (await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl) values ($1, 1, $2, 90000, 2300) returning id", [p.id, v2])).id;
    });
    const store = (await one(db, "select id from public.locations where active order by code limit 1")).id;
    const qcIn = (ticket, variety, po = null) => as(users.qc_unloading, async (tx) => {
      const q = (await one(tx, "select public.start_qc_inbound($1) as id", [ticket])).id;
      await tx.query("update public.qc_inbound set location_id = $2 where id = $1", [q, store]);
      await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, po_line_id, moisture_pct, sacks_received, returned_sacks, rejected_bags) values ($1, 1, $2, $3, 13, 200, 0, 0)", [q, variety, po]);
      return q;
    });
    const submit = (q) => as(users.qc_unloading, (tx) => tx.query("select public.submit_qc_inbound($1)", [q]));
    const st = async (q) => (await one(db, "select q.status::text as s, q.supplier_id, l.po_line_id, (select count(*)::int from public.stock_movements m where m.reference_id = q.id) as moves from public.qc_inbound q join public.qc_inbound_lines l on l.qc_id = q.id where q.id = $1", [q]));
    const e1 = await weigh(99911, "UP41QB0001");
    check("a truck just weighed is in the QC list with its number, no sauda", (await as(users.qc_unloading, (tx) => all(tx, "select * from public.purchase_qc_search('99911')"))).length === 1);
    const q1 = await qcIn(e1.id, v);
    await op("select public.complete_weighing($1, null, 5000)", [e1.id]);
    await submit(q1);
    let q = await st(q1);
    check("QC is entered and kept; nothing is posted without a sauda", q.s === "submitted" && q.moves === 0, JSON.stringify(q));
    await expectError("…not by hand either", users.qc_head, (tx) => tx.query("select public.post_qc_inbound($1)", [q1]), /no sauda yet/);
    await op("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [e1.id, [pol3]]);
    q = await st(q1);
    check("assigned by the operator, still not posted", q.s === "submitted" && q.moves === 0);
    const w1 = (await as(users.accountant, (tx) => all(tx, "select * from public.sauda_approvals()"))).find((r) => r.ticket_id === e1.id);
    check("the accountant sees what QC recorded", w1?.variety === "Paddy QCB" && w1.qc_variety && w1.qc_variety !== w1.variety, JSON.stringify(w1));
    await expectError("a sauda of another variety than QC found is not approved", users.accountant, (tx) => tx.query("select public.approve_ticket_sauda($1, $2)", [e1.id, pol3]), /QC recorded/);
    await acc("select public.change_ticket_sauda($1, 'po', $2)", [e1.id, pol]);
    q = await st(q1); t = await tick(e1.id);
    check("the accountant puts the right PO on: approved, linked and posted by itself", t.po_line_id === pol && t.sauda_approved_by === users.accountant && q.s === "posted" && q.po_line_id === pol && q.supplier_id === ann && q.moves === 1, JSON.stringify([t, q]));
    check("…with its purchase slip", !!(await one(db, "select id from public.purchase_slips where qc_id = $1", [q1])));
    await expectError("after posting it is not changed here", users.accountant, (tx) => tx.query("select public.change_ticket_sauda($1, 'po', $2)", [e1.id, pol2]), /already posted/);

    const e2 = await weigh(99912, "UP41QB0002");
    const q2 = await qcIn(e2.id, v);
    await op("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [e2.id, [pol]]);
    await acc("select public.approve_ticket_sauda($1, $2)", [e2.id, pol]);
    await submit(q2);
    check("approved while QC was open: the entry takes the sauda, and waits for the second weight", (await st(q2)).po_line_id === pol && (await st(q2)).s === "submitted");
    await acc("select public.change_ticket_sauda($1, 'po', $2)", [e2.id, pol2]);
    await op("select public.complete_weighing($1, null, 5000)", [e2.id]);
    q = await st(q2);
    check("an approved sauda is corrected too, and the second weight posts it", q.po_line_id === pol2 && q.s === "posted", JSON.stringify(q));

    const e3 = await weigh(99913, "UP41QB0003", "outbound");
    const q3 = await as(users.qc_loading, async (tx) => {
      const x = (await one(tx, "select public.start_qc_outbound($1) as id", [e3.id])).id;
      await tx.query("update public.qc_outbound set location_id = $2, driver_phone = '9876543210' where id = $1", [x, store]);
      await tx.query("insert into public.qc_outbound_lines (qc_id, line_no, variety_id, bags, bag_weight_kg) values ($1, 1, $2, 10, 50)", [x, v]);
      await tx.query("select public.submit_qc_outbound($1)", [x]);
      return x;
    });
    check("Sales QC is entered without an SO", !!(await as(users.qc_loading, (tx) => one(tx, "select public.dispatch_loading_details($1) as d", [q3]))));
    await op("select public.complete_weighing($1, 25000, null)", [e3.id]);
    await expectError("…but not posted", users.qc_head, (tx) => tx.query("select public.post_qc_outbound($1, 'x')", [q3]), /no sales order/);
    await op("select public.set_ticket_sale($1, $2)", [e3.id, sol]);
    await expectError("…nor before the approval", users.qc_head, (tx) => tx.query("select public.post_qc_outbound($1, 'x')", [q3]), /waiting for the accountant/);
    await acc("select public.approve_ticket_sauda($1, $2)", [e3.id, sol]);
    await as(users.qc_head, (tx) => tx.query("select public.post_qc_outbound($1, 'x')", [q3]));
    check("approved: it posts on the SO", (await one(db, "select so_line_id from public.qc_outbound_lines where qc_id = $1", [q3])).so_line_id === sol);

    console.log("\nClient 27 Dec: party of the truck, bulk approval");
    const other = (await one(db, "select id from public.parties where name = 'Kaveri Agro'")).id;
    const f1 = await weigh(99921, "UP41BK0001"), f2 = await weigh(99922, "UP41BK0002"), f3 = await weigh(99923, "UP41BK0003");
    await op("select public.set_sauda_at_weighing($1, 'po', $2, $3)", [f1.id, pol, other]);
    await op("select public.set_sauda_at_weighing($1, 'po', $2)", [f2.id, pol]);
    await op("select public.set_sauda_at_weighing($1, 'po', $2)", [f3.id, pol3]);
    const qf1 = await qcIn(f1.id, v, pol), qf3 = await qcIn(f3.id, v);
    await submit(qf1); await submit(qf3);
    for (const f of [f1, f2, f3]) await op("select public.complete_weighing($1, null, 5000)", [f.id]);
    q = await st(qf1);
    check("QC is entered before the approval, with the truck's own party", q.s === "submitted" && q.supplier_id === other && q.po_line_id === pol && q.moves === 0, JSON.stringify(q));
    const items = JSON.stringify([{ ticket: f3.id, line: pol3 }, { ticket: f1.id, line: pol }, { ticket: f2.id, line: pol }]);
    await expectError("the weighbridge operator cannot approve in bulk", users.weighbridge_operator, (tx) => tx.query("select * from public.approve_ticket_saudas($1::jsonb)", [items]), /PERMISSION|not allowed/i);
    const res = await as(users.accountant, (tx) => all(tx, "select * from public.approve_ticket_saudas($1::jsonb)", [items]));
    check("bulk approval: the wrong one is named, the others go through", res.length === 3 && res[0].rst === 99923 && /QC recorded/.test(res[0].error ?? "") && !res[1].error && !res[2].error, JSON.stringify(res));
    q = await st(qf1);
    check("…approved: posted, and its slip is in the truck's party", q.s === "posted" && q.moves === 1
      && (await one(db, "select party_id from public.purchase_slips where qc_id = $1", [qf1])).party_id === other, JSON.stringify(q));
    check("…the wrong one still waits", (await tick(f3.id)).sauda_approved_at === null && (await tick(f2.id)).sauda_approved_by === users.accountant);
    await acc("select public.change_ticket_sauda($1, 'po', $2)", [f3.id, pol]);
    check("the accountant's change takes the new PO's party", (await one(db, "select party_id from public.weighbridge_tickets where id = $1", [f3.id])).party_id === ann);
  }

  console.log("\nClient 25 Dec: tanks per variety, packing from the tank, recovery per variety");
  {
    await db.query("update public.calc_settings set value = 1 where key = 'keep_varieties_apart'");
    const pm = (sql, args) => as(users.production_manager, (tx) => one(tx, sql, args));
    const mo = (sql, args) => as(users.milling_operator, (tx) => one(tx, sql, args));
    const g = (await all(db, "select id, code from public.rice_grades")).reduce((x, r) => ({ ...x, [r.code]: r.id }), {});
    const v680 = (await one(db, "insert into public.varieties (code, name) values ('L680', 'Paddy 680') returning id")).id;
    const v640 = (await one(db, "insert into public.varieties (code, name) values ('L640', 'Paddy 640') returning id")).id;
    await pm("select public.set_variety_recovery($1, '680', 62)", [v680]);
    await pm("select public.set_variety_recovery($1, '640', 58)", [v640]);
    const set = await all(db, "select rice_length, est_yield_pct from public.varieties where id = any($1::uuid[]) order by rice_length", [[v680, v640]]);
    check("each length has its own rice %", Number(set[0].est_yield_pct) === 58 && Number(set[1].est_yield_pct) === 62, JSON.stringify(set));
    await expectError("a milling operator cannot change the %", users.milling_operator, (tx) => tx.query("select public.set_variety_recovery($1, '680', 70)", [v680]), /PERMISSION|not allowed/i);

    // Batches put in directly: only the variety rules are under test here.
    const mk = async (stage, equipment, variety, extra = {}) => {
      const r = { status: "completed", input_kg: 10000, output_kg: null, grade_id: null, target_dryer_id: null, ...extra };
      await db.exec("select set_config('app.via_rpc', 'on', false)");
      try {
        return (await one(db, `insert into public.production_batches (batch_no, stage, plant_id, status, equipment_id, variety_id, input_kg, output_kg, grade_id, target_dryer_id, started_at, ended_at)
          values (public.next_batch_no($1::public.production_stage), $1::public.production_stage, $2, $3::public.batch_status, $4, $5, $6, $7, $8, $9, now(), now()) returning id`,
          [stage, PLANT, r.status, equipment, variety, r.input_kg, r.output_kg, r.grade_id, r.target_dryer_id])).id;
      } finally { await db.exec("select set_config('app.via_rpc', 'off', false)"); }
    };
    const fails = async (name, p, re) => { let m = ""; try { await p(); } catch (e) { m = e.message; } check(name, re.test(m), `(got: ${m || "success"})`); };
    const toDryer = async (id, d) => {
      await db.exec("select set_config('app.via_rpc', 'on', false)");
      try { await db.query("update public.production_batches set target_dryer_id = $2 where id = $1", [id, d]); } finally { await db.exec("select set_config('app.via_rpc', 'off', false)"); }
    };
    const s1 = await mk("steaming", null, v680, { output_kg: 10000 });
    const s2 = await mk("steaming", null, v640, { output_kg: 10000 });
    const s3 = await mk("steaming", null, v680, { output_kg: 10000 });
    const used = new Set((await all(db, "select target_dryer_id from public.production_batches where stage = 'steaming' and status = 'completed' and target_dryer_id is not null and public.batch_available_kg(id) >= 1")).map((r) => r.target_dryer_id));
    const [free] = ["DRYER-1", "DRYER-2", "DRYER-3"].map((k) => eq[k]).filter((x) => !used.has(x));
    await toDryer(s1, free);
    await fails("a dryer filling with 680 refuses 640", () => toDryer(s2, free), /DRYER_VARIETY/);
    await toDryer(s3, free);
    check("…and takes more 680", true);

    // Two varieties milled at the same time.
    const m680 = await mk("milling", eq["MILL-1"], v680, { input_kg: 10000, output_kg: 7000 });
    const m640 = await mk("milling", eq["MILL-1"], v640, { input_kg: 8000, output_kg: 5000 });
    const rec = (m, gr, kg) => mo("select public.record_production_output($1, $2, $3) as id", [m, gr, kg]).then((r) => r.id);
    const o680 = await rec(m680, g.WAND1, 6100);
    const b680 = await rec(m680, g.BROKEN, 500);
    const o640 = await rec(m640, g.WAND1, 4480);
    const tank = (name, v, cap = null, gr = null) => pm("select public.save_rice_tank(null, $1, $2, $3, $4) as id", [name, cap, v, gr]).then((r) => r.id);
    const T680 = await tank("Rice Tank 1", v680, 6000);
    const T640 = await tank("Rice Tank 2", v640);
    await expectError("broken cannot go into a rice tank", users.milling_operator, (tx) => tx.query("select public.fill_rice_tank($1, $2)", [T680, b680]), /TANK_GRADE/);
    await expectError("a tank is not filled over its capacity", users.milling_operator, (tx) => tx.query("select public.fill_rice_tank($1, $2)", [T680, o680]), /TANK_FULL/);
    const fill = (await mo("select public.fill_rice_tank($1, $2, 6000) as id", [T680, o680])).id;
    await expectError("640 rice cannot go into the 680 tank", users.milling_operator, (tx) => tx.query("select public.fill_rice_tank($1, $2)", [T680, o640]), /TANK_VARIETY/);
    await mo("select public.fill_rice_tank($1, $2) as id", [T640, o640]);
    const left = await as(users.management, (tx) => all(tx, "select * from public.outputs_for_tanks() where variety_id = any($1::uuid[])", [[v680, v640]]));
    check("outputs still to be put in a tank: 100 kg of 680 and the broken", left.length === 2 && left.reduce((x, r) => x + Number(r.left_kg), 0) === 600, JSON.stringify(left));
    const req = randomUUID();
    const p1 = await mo("select public.pack_from_tank($1, 50, 100, null, null, $2) as no", [T680, req]);
    const p1b = await mo("select public.pack_from_tank($1, 50, 100, null, null, $2) as no", [T680, req]);
    check("packing takes bags x weight out of the tank; a double press counts once", p1.no === p1b.no && Number((await one(db, "select public.rice_tank_balance_kg($1) as b", [T680])).b) === 1000);
    await expectError("no more can be packed than the tank holds", users.milling_operator, (tx) => tx.query("select public.pack_from_tank($1, 50, 21)", [T680]), /TANK_SHORT/);
    await expectError("a tank with rice in it cannot change variety", users.production_manager, (tx) => tx.query("select public.save_rice_tank($1, 'Rice Tank 1', 6000, $2, null)", [T680, v640]), /TANK_NOT_EMPTY/);
    await expectError("a fill already packed cannot be taken out", users.production_manager, (tx) => tx.query("select public.cancel_tank_fill($1, 'x')", [fill]), /already packed/);
    await expectError("an output in a tank cannot be cancelled", users.production_manager, (tx) => tx.query("select public.cancel_production_batch($1, 'x')", [o680]), /rice tank/);
    await mo("select public.pack_from_tank($1, 26, 100) as no", [T640]);
    const today = (await one(db, "select (now() at time zone 'Asia/Kolkata')::date::text as d")).d;
    const recov = async () => (await as(users.management, (tx) => all(tx, "select * from public.variety_recovery($1::date, $1::date)", [today]))).reduce((x, r) => ({ ...x, [r.variety]: r }), {});
    let r = await recov();
    const R = r["Paddy 680"], Q = r["Paddy 640"];
    check("recovery is separate per variety: 680 made 61% (standard 62), 640 made 56% (standard 58)",
      Number(R.rice_kg) / Number(R.paddy_kg) === 0.61 && Number(R.standard_pct) === 62 && Number(Q.rice_kg) / Number(Q.paddy_kg) === 0.56 && Number(Q.standard_pct) === 58, JSON.stringify([R, Q]));
    check("…with by-products apart, and what is packed and still in the tanks", Number(R.by_product_kg) === 500 && Number(R.packed_kg) === 5000 && Number(R.in_tanks_kg) === 1000 && Number(Q.packed_kg) === 2600, JSON.stringify([R, Q]));
    const pid = (await one(db, "select id from public.rice_packings where packing_no = $1", [p1.no])).id;
    await expectError("only the production manager or admin cancels a packing", users.milling_operator, (tx) => tx.query("select public.cancel_packing($1, 'x')", [pid]), /PERMISSION|not allowed/i);
    await pm("select public.cancel_packing($1, 'Counted wrong')", [pid]);
    r = await recov();
    check("a cancelled packing goes back into the tank", Number(r["Paddy 680"].packed_kg) === 0 && Number(r["Paddy 680"].in_tanks_kg) === 6000);
  }

  console.log("\nClient 26 Dec: rice length from the grader, one length at a time in a rice tank");
  {
    const pm = (sql, args) => as(users.production_manager, (tx) => one(tx, sql, args));
    const mo = (sql, args) => as(users.milling_operator, (tx) => one(tx, sql, args));
    const g = (await all(db, "select id, code from public.rice_grades")).reduce((x, r) => ({ ...x, [r.code]: r.id }), {});
    const v = async (code, pct) => (await one(db, "insert into public.varieties (code, name, est_yield_pct) values ($1, $1, $2) returning id", [code, pct])).id;
    const paddy = await v("GPADDY", 65), L68 = await v("G68", 60), L67 = await v("G67", 50);
    const raw = async (sql, args) => { await db.exec("select set_config('app.via_rpc', 'on', false)"); try { return await one(db, sql, args); } finally { await db.exec("select set_config('app.via_rpc', 'off', false)"); } };
    const mill = (kg, out, from, to) => raw(`insert into public.production_batches (batch_no, stage, plant_id, status, equipment_id, variety_id, input_kg, output_kg, started_at, ended_at)
      values (public.next_batch_no('milling'), 'milling', $1, $2::public.batch_status, $3, $4, $5, $6, now() + $7::interval, now() + $8::interval) returning id`,
      [PLANT, to ? "completed" : "running", eq["MILL-1"], paddy, kg, out, from, to]).then((r) => r.id);
    const soak = await raw(`insert into public.production_batches (batch_no, stage, plant_id, status, equipment_id, variety_id, input_kg, started_at)
      values (public.next_batch_no('soaking'), 'soaking', $1, 'running', $2, $3, 100, now()) returning id`, [PLANT, eq["TANK-1"], paddy]);
    check("a soaking tank takes whatever paddy comes", !!soak.id);
    await raw("update public.production_batches set status = 'cancelled' where id = $1 returning id", [soak.id]);

    await expectError("a soaking operator cannot change the grader", users.soaking_operator, (tx) => tx.query("select public.set_grader($1, $2)", [eq["MILL-1"], L68]), /PERMISSION|not allowed/i);
    const run = await mill(10000, null, "-2 hours", null);
    const std = async (id) => Number((await one(db, "select public.milling_standard_output_kg($1) as k", [id])).k);
    check("no grader setting: the paddy's own standard is used", (await std(run)) === 6500);
    await mo("select public.set_grader($1, $2)", [eq["MILL-1"], L68]);
    await db.query("update public.grader_runs set started_at = now() - interval '2 hours' where variety_id = $1", [L68]);
    check("grader on 6.8: its standard is used", (await std(run)) === 6000);
    await db.query("update public.grader_runs set ended_at = now() - interval '1 hour' where variety_id = $1", [L68]);
    await db.query("insert into public.grader_runs (line_id, variety_id, started_at) values ($1, $2, now() - interval '1 hour')", [eq["MILL-1"], L67]);
    check("grader changed half way: both standards by time", Math.abs((await std(run)) - 5500) < 5, String(await std(run)));
    await raw("update public.production_batches set status = 'cancelled' where id = $1 returning id", [run]);
    await mo("select public.set_grader($1, $2)", [eq["MILL-1"], L67]);
    check("setting the same length again adds nothing", Number((await one(db, "select count(*) as n from public.grader_runs where variety_id = $1", [L67])).n) === 1);

    // Two batches: the first on 6.8, the second made both lengths.
    const m1 = await mill(10000, 6000, "-110 minutes", "-80 minutes");
    const m2 = await mill(12000, 6500, "-70 minutes", "-30 minutes");
    const out = (m, kg, len = null, gr = g.WAND1) => mo("select public.record_production_output($1, $2, $3, null, null, null, null, $4) as id", [m, gr, kg, len]).then((r) => r.id);
    const varOf = async (id) => (await one(db, "select variety_id from public.production_batches where id = $1", [id])).variety_id;
    const o1 = await out(m1, 5800), o2 = await out(m2, 4000), o3 = await out(m2, 2000, L68);
    check("an output takes the length the grader was on, or the one chosen", (await varOf(o1)) === L68 && (await varOf(o2)) === L67 && (await varOf(o3)) === L68);
    const today = (await one(db, "select (now() at time zone 'Asia/Kolkata')::date::text as d, ((now() - interval '80 minutes') at time zone 'Asia/Kolkata')::date::text as f"));
    const rec = (await as(users.management, (tx) => all(tx, "select * from public.variety_recovery($1::date, $2::date)", [today.f, today.d]))).reduce((x, r) => ({ ...x, [r.variety]: r }), {});
    check("recovery per length; a batch with two lengths shares its paddy by the rice made", Number(rec.G68.paddy_kg) === 14000 && Number(rec.G68.rice_kg) === 7800 && Number(rec.G68.standard_pct) === 60
      && Number(rec.G67.paddy_kg) === 8000 && Number(rec.G67.rice_kg) === 4000 && !rec.GPADDY, JSON.stringify(rec));

    const T = (await pm("select public.save_rice_tank(null, 'Shared tank', null, null, null) as id")).id;
    const bal = async () => Number((await one(db, "select public.rice_tank_balance_kg($1) as b", [T])).b);
    const len = async () => (await one(db, "select variety_id from public.rice_tanks where id = $1", [T])).variety_id;
    await mo("select public.fill_rice_tank($1, $2)", [T, o1]);
    check("an empty tank takes the length put in it", (await len()) === L68 && (await bal()) === 5800);
    await expectError("6.7 does not go on top of 6.8", users.milling_operator, (tx) => tx.query("select public.fill_rice_tank($1, $2)", [T, o2]), /TANK_VARIETY/);
    const pk = (await mo("select public.pack_from_tank($1, 50, 114) as no", [T])).no;
    await expectError("an operator cannot write off more than 1 q", users.milling_operator, (tx) => tx.query("select public.set_rice_tank_count($1, 300, 'x')", [T]), /production manager/);
    await mo("select public.set_rice_tank_count($1, 0, 'Tank is empty')", [T]);
    await mo("select public.fill_rice_tank($1, $2)", [T, o2]);
    check("once empty, the same tank takes 6.7", (await len()) === L67 && (await bal()) === 4000);
    const pid = (await one(db, "select id from public.rice_packings where packing_no = $1", [pk])).id;
    await expectError("an old 6.8 packing cannot go back on top of 6.7", users.production_manager, (tx) => tx.query("select public.cancel_packing($1, 'x')", [pid]), /TANK_VARIETY/);

    console.log("\nClient 26 Dec: opening stock per variety, slip format");
    await db.query("update public.varieties set std_tank_kg = 3000 where id = $1", [paddy]);
    const loc = async (kind) => (await one(db, "insert into public.locations (plant_id, code, name, kind) values ($1, 'OP' || $2, 'Opening ' || $2, $2::public.location_kind) returning id", [PLANT, kind])).id;
    const yard = await loc("yard"), store = await loc("finished_store");
    const req = randomUUID();
    const add = (role, kind, l, lines, r = null) => as(users[role], (tx) => one(tx, "select public.add_opening_stock($1, $2, $3::jsonb, null, null, $4) as n", [kind, l, JSON.stringify(lines), r]));
    await expectError("a weighbridge operator cannot enter opening stock", users.weighbridge_operator, (tx) => tx.query("select public.add_opening_stock('paddy', $1, $2::jsonb)", [yard, JSON.stringify([{ variety_id: paddy, qty_kg: 1 }])]), /PERMISSION|not allowed/i);
    await expectError("rice does not go to the yard", users.admin, (tx) => tx.query("select public.add_opening_stock('rice', $1, $2::jsonb)", [yard, JSON.stringify([{ variety_id: L68, qty_kg: 1 }])]), /not a rice store/);
    await add("admin", "paddy", yard, [{ variety_id: paddy, qty_kg: 5000 }], req);
    await add("admin", "paddy", yard, [{ variety_id: paddy, qty_kg: 5000 }], req);
    await add("management", "rice", store, [{ variety_id: L68, qty_kg: 9000 }, { variety_id: L67, qty_kg: 700, tank_id: T }]);
    const stock = async (vr, l) => Number((await one(db, "select coalesce(sum(qty_kg), 0) as k from public.stock_movements where variety_id = $1 and location_id = $2", [vr, l])).k);
    check("opening stock is in inventory once, though saved twice", (await stock(paddy, yard)) === 5000 && (await stock(L68, store)) === 9000 && (await stock(L67, store)) === 700);
    check("…and rice lying in a tank is in that tank", (await bal()) === 4700);
    const waiting = async () => Number((await as(users.management, (tx) => one(tx, "select waiting_kg from public.unloaded_paddy_summary() where variety_id = $1", [paddy])))?.waiting_kg ?? 0);
    check("opening paddy waits for soaking", (await waiting()) === 5000);
    const busy = new Set((await all(db, "select equipment_id from public.production_batches where stage = 'soaking' and (status = 'running' or (status = 'completed' and public.batch_available_kg(id) >= 1))")).map((r) => r.equipment_id));
    const freeTank = ["TANK-1", "TANK-2", "TANK-3", "TANK-4", "TANK-5", "TANK-6"].map((k) => eq[k]).find((x) => x && !busy.has(x));
    const s1 = (await as(users.soaking_operator, (tx) => one(tx, "select public.start_soaking_standard($1, $2) as id", [freeTank, paddy]))).id;
    check("a tank takes only its standard weight from it", (await waiting()) === 2000 && (await stock(paddy, yard)) === 2000);
    const op = await all(db, "select id, variety_id from public.opening_stock where cancelled_at is null");
    const idOf = (x) => op.find((r) => r.variety_id === x).id;
    await expectError("an entry partly used cannot be cancelled", users.admin, (tx) => tx.query("select public.cancel_opening_stock($1, 'x')", [idOf(paddy)]), /partly used/);
    await as(users.admin, (tx) => one(tx, "select public.cancel_opening_stock($1, 'Wrong')", [idOf(L67)]));
    check("a wrong entry leaves inventory and the tank", (await stock(L67, store)) === 0 && (await bal()) === 4000);
    await pm("select public.cancel_production_batch($1, 'x')", [s1]);
    check("a cancelled soaking gives the paddy back", (await waiting()) === 5000);

    await expectError("a category is paddy or rice only", users.admin, (tx) => tx.query("update public.varieties set category = 'dal' where id = $1", [L68]), /check constraint/);
    await as(users.admin, (tx) => tx.query("update public.varieties set category = 'rice', variety_type = 'Hybrid' where id = $1", [L68]));
    await as(users.weighbridge_operator, (tx) => one(tx, "select public.save_weighment_slip_format($1::jsonb)", [JSON.stringify({ party: false, signatures: true })]));
    const f = await as(users.weighbridge_operator, (tx) => one(tx, "select parts from public.weighment_slip_format"));
    check("the slip format is kept", f.parts.party === false && f.parts.signatures === true);
    await expectError("a soaking operator cannot change the slip", users.soaking_operator, (tx) => tx.query("select public.save_weighment_slip_format('{}'::jsonb)"), /PERMISSION|not allowed/i);
    const so = await one(db, "select t.id, s.so_no from public.weighbridge_tickets t join public.so_lines l on l.id = t.so_line_id join public.sales_orders s on s.id = l.so_id limit 1");
    if (so) check("the slip can show the order number", (await as(users.weighbridge_operator, (tx) => one(tx, "select public.weighment_slip_order($1) as o", [so.id]))).o.order_no === so.so_no);
  }

  console.log("\nClient 30 Dec: notifications and tasks for the person concerned");
  {
    const inbox = async (u) => (await as(u, (tx) => one(tx, "select public.my_inbox() as j"))).j;
    const keys = (j, mine = true) => j.work.filter((w) => w.mine === mine).map((w) => w.key);
    const base = Object.fromEntries((await inbox(users.admin)).work.map((w) => [w.key, w.count]));
    const cnt = async (u, k) => (await inbox(u)).work.find((w) => w.key === k)?.count ?? 0;
    const tk = await as(users.weighbridge_operator, (tx) => one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at)
      values ($1, 99931, 'UP41TK0001', 'inbound', 15000, now()) returning id`, [PLANT]));
    check("a truck just weighed is waiting for the weighbridge and for purchase QC", (await cnt(users.weighbridge_operator, "assign_sauda")) === (base.assign_sauda ?? 0) + 1
      && (await cnt(users.weighbridge_operator, "second_weight")) === (base.second_weight ?? 0) + 1 && (await cnt(users.qc_unloading, "purchase_qc")) === (base.purchase_qc ?? 0) + 1);
    const acc0 = await inbox(users.accountant), qc0 = await inbox(users.qc_unloading);
    check("each person sees only their own work", !keys(acc0).includes("purchase_qc") && !keys(acc0).includes("assign_sauda") && keys(qc0).every((k) => k === "purchase_qc") && keys(qc0, false).length === 0, JSON.stringify([acc0.work, qc0.work]));
    check("the administrator sees it as the team's, not as their own", keys(await inbox(users.admin), false).includes("purchase_qc"));
    const pl = (await one(db, "select pl.id from public.po_lines pl join public.purchase_orders po on po.id = pl.po_id where po.status = 'open' limit 1")).id;
    await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, null, null, $2::uuid[])", [tk.id, [pl]]));
    check("sauda assigned: it moves to the accountant", (await cnt(users.accountant, "sauda_approval")) === (base.sauda_approval ?? 0) + 1 && (await cnt(users.weighbridge_operator, "assign_sauda")) === (base.assign_sauda ?? 0));

    await expectError("an operator cannot give tasks", users.weighbridge_operator, (tx) => tx.query("select public.give_task($1, 'x')", [users.accountant]), /PERMISSION/);
    check("…nor read the list of people", (await as(users.weighbridge_operator, (tx) => all(tx, "select * from public.task_people()"))).length === 0);
    const id = (await as(users.management, (tx) => one(tx, "select public.give_task($1, ' Check dryer 2 ', null, current_date) as id", [users.drying_operator]))).id;
    let mine = (await inbox(users.drying_operator)).tasks;
    check("a task shows on the person's screen, as new", mine.length === 1 && mine[0].id === id && mine[0].title === "Check dryer 2" && mine[0].new);
    check("…and on nobody else's", (await inbox(users.accountant)).tasks.length === 0 && (await as(users.accountant, (tx) => all(tx, "select * from public.tasks"))).length === 0);
    await as(users.drying_operator, (tx) => tx.query("select public.tasks_seen()"));
    check("…opened: no longer new, and the giver sees that", !(await inbox(users.drying_operator)).tasks[0].new && (await inbox(users.management)).given.find((g) => g.id === id)?.seen === true);
    await expectError("another person cannot close it", users.accountant, (tx) => tx.query("select public.finish_task($1)", [id]), /not found/);
    await expectError("the person cannot cancel it", users.drying_operator, (tx) => tx.query("select public.cancel_task($1)", [id]), /not found/);
    const sly = await as(users.drying_operator, (tx) => tx.query("update public.tasks set title = 'x' where id = $1", [id])).catch(() => ({ affectedRows: 0 }));
    check("…nor change it directly", (sly.affectedRows ?? 0) === 0 && (await one(db, "select title from public.tasks where id = $1", [id])).title === "Check dryer 2");
    await as(users.drying_operator, (tx) => tx.query("select public.finish_task($1, 'All fine')", [id]));
    const d = (await inbox(users.management)).done.find((x) => x.id === id);
    check("done: off the person's list, and the giver is told", (await inbox(users.drying_operator)).tasks.length === 0 && d?.new === true && d.done_note === "All fine");
    const id2 = (await as(users.qc_head, (tx) => one(tx, "select public.give_task($1, 'Second') as id", [users.qc_unloading]))).id;
    await as(users.qc_head, (tx) => tx.query("select public.cancel_task($1)", [id2]));
    check("a cancelled task disappears", (await inbox(users.qc_unloading)).tasks.length === 0);
  }

  console.log("\nClient 30 Dec: edit an open PO; a truck on the wrong PO is moved");
  {
    await db.query("update public.calc_settings set value = 0 where key in ('qc_waits_for_sauda', 'purchase_qc_approval')");
    const v = (await one(db, "insert into public.varieties (code, name) values ('EDP', 'Paddy EDP') returning id")).id;
    const ann = (await one(db, "select id from public.parties where name = 'Annapurna Trading Co'")).id;
    const kav = (await one(db, "select id from public.parties where name = 'Kaveri Agro'")).id;
    const [b1, b2] = [await one(db, "insert into public.brokers (name) values ('Edit One') returning id"), await one(db, "insert into public.brokers (name) values ('Edit Two') returning id")].map((x) => x.id);
    const mk = (party, broker, line) => as(users.commercial, async (tx) => {
      const p = await one(tx, "insert into public.purchase_orders (plant_id, supplier_id, broker_id) values ($1, $2, $3) returning id", [PLANT, party, broker]);
      const l = await one(tx, "insert into public.po_lines (po_id, line_no, variety_id, ordered_kg, rate_per_qtl, vehicle_type, vehicle_count, kg_per_vehicle) values ($1, 1, $2, $3, $4, $5, $6, $7) returning id",
        [p.id, v, line.kg ?? 1, line.rate, line.type ?? null, line.count ?? null, line.each ?? null]);
      return { po: p.id, line: l.id };
    });
    const edit = (u, o, l, h = {}) => as(u, (tx) => tx.query("select public.edit_purchase_order($1, $2::jsonb, $3::jsonb)", [o.po, JSON.stringify({ supplier_id: ann, broker_id: b1, ...h }), JSON.stringify([{ id: o.line, variety_id: v, rate_per_qtl: 2325, ...l }])]));
    const bal = (l) => one(db, "select ordered_kg::numeric as o, remaining_kg::numeric as r, vehicles_used as u, rate_per_qtl::numeric as rate from public.po_line_balances where po_line_id = $1", [l]);
    const A = await mk(ann, b1, { rate: 2325, type: "trala", count: 1, each: 12000 });
    await edit(users.commercial, A, { vehicle_type: "trala", vehicle_count: 1, kg_per_vehicle: 10000 }, { notes: "CD 1%" });
    let r = await bal(A.line);
    check("a PO of 120 q is made 100 q while it stays open", Number(r.o) === 10000 && (await one(db, "select status::text as s, notes from public.purchase_orders where id = $1", [A.po])).s === "open");
    await expectError("the weighbridge operator cannot edit a PO", users.weighbridge_operator, (tx) => tx.query("select public.edit_purchase_order($1, '{}', '[]')", [A.po]), /PERMISSION/);
    const W = await mk(ann, b1, { kg: 50000, rate: 2300 }), X = await mk(kav, b2, { kg: 60000, rate: 2400 });

    const store = (await one(db, "select id from public.locations where active order by code limit 1")).id;
    const truck = async (rst, line, approve) => {
      const t = (await as(users.weighbridge_operator, (tx) => one(tx, `insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, tare_kg, weighed_at)
        values ($1, $2, $3, 'inbound', 15000, 5000, now()) returning id`, [PLANT, rst, `UP41EP${rst}`]))).id;
      const o = await one(db, "select po.supplier_id, po.broker_id from public.po_lines l join public.purchase_orders po on po.id = l.po_id where l.id = $1", [line]);
      await as(users.weighbridge_operator, (tx) => tx.query("select public.set_ticket_saudas($1, $2, $3, $4::uuid[])", [t, o.supplier_id, o.broker_id, [line]]));
      if (approve) {
        const q = await as(users.qc_unloading, async (tx) => {
          const x = (await one(tx, "select public.start_qc_inbound($1) as id", [t])).id;
          await tx.query("update public.qc_inbound set location_id = $2 where id = $1", [x, store]);
          await tx.query("insert into public.qc_inbound_lines (qc_id, line_no, variety_id, moisture_pct, sacks_received, returned_sacks, rejected_bags) values ($1, 1, $2, 13, 200, 0, 0)", [x, v]);
          await tx.query("select public.submit_qc_inbound($1)", [x]);
          return x;
        });
        await as(users.accountant, (tx) => tx.query("select public.approve_ticket_sauda($1, $2)", [t, line]));
        check("(truck posted on its PO)", (await one(db, "select status::text as s from public.qc_inbound where id = $1", [q])).s === "posted");
      }
      return t;
    };
    const tk = (id) => one(db, "select po_line_id, party_id, broker_id, sauda_approved_at from public.weighbridge_tickets where id = $1", [id]);
    const move = (u, t, a, b) => as(u, (tx) => tx.query("select public.move_truck_po($1, $2, $3)", [t, a, b]));

    const t1 = await truck(99941, W.line, false);
    await move(users.management, t1, W.line, X.line);
    let k1 = await tk(t1);
    check("a truck not posted yet moves, with the new PO's party and broker, and still waits for approval", k1.po_line_id === X.line && k1.party_id === kav && k1.broker_id === b2 && k1.sauda_approved_at === null, JSON.stringify(k1));

    const t2 = await truck(99942, W.line, true);
    r = await bal(W.line);
    check("the posted truck is off its PO", Number(r.r) < 50000, JSON.stringify(r));
    const taken = 50000 - Number(r.r);
    await expectError("a PO is not made smaller than what trucks took", users.commercial, (tx) => tx.query("select public.edit_purchase_order($1, '{}', $2::jsonb)", [W.po, JSON.stringify([{ id: W.line, variety_id: v, ordered_kg: 5000 }])]), /already taken off/);
    await edit(users.commercial, W, { ordered_kg: taken, rate_per_qtl: 2300 });
    check("…but down to that is fine", Number((await bal(W.line)).r) === 0);
    await expectError("a line with trucks is not removed", users.commercial, (tx) => tx.query("select public.edit_purchase_order($1, '{}', $2::jsonb)", [W.po, JSON.stringify([{ variety_id: v, ordered_kg: 5000 }])]), /cannot be removed/);
    const b4 = await one(db, "select * from public.purchase_slips where ticket_id = $1", [t2]);
    await expectError("management cannot move a posted truck (it changes the payment)", users.management, (tx) => tx.query("select public.move_truck_po($1, $2, $3)", [t2, W.line, X.line]), /PERMISSION/);
    await move(users.admin, t2, W.line, X.line);
    const sl = await one(db, "select * from public.purchase_slips where ticket_id = $1", [t2]);
    check("a posted truck moves: the first PO gets it back, the other goes down", Number((await bal(W.line)).r) === taken && Number((await bal(X.line)).r) === 60000 - taken);
    check("…its slip has the new rate, party and broker", Number(b4.rate_per_qtl) === 2300 && Number(sl.rate_per_qtl) === 2400 && sl.party_id === kav && sl.broker_id === b2 && Number(sl.amount) > Number(b4.amount), JSON.stringify([b4.rate_per_qtl, sl.rate_per_qtl, sl.amount]));
    await expectError("a truck moved meanwhile is not moved again unseen", users.admin, (tx) => tx.query("select public.move_truck_po($1, $2, $3)", [t2, W.line, X.line]), /changed meanwhile/);
    await as(users.commercial, (tx) => tx.query("update public.purchase_orders set status = 'closed', status_reason = 'x' where id = $1", [A.po]));
    await expectError("a closed PO is not edited", users.commercial, (tx) => tx.query("select public.edit_purchase_order($1, '{}', '[{}]')", [A.po]), /Only an open one/);
  }

  console.log("\nGo-live clean-up script (supabase/cleanup_2026-12-20_clear_truck_data.sql)");
  {
    // The test data has production made from truck paddy; the script refuses that, so check the refusal first.
    let refused = "";
    try { await db.exec(readFileSync(join(root, "supabase/cleanup_2026-12-20_clear_truck_data.sql"), "utf8")); } catch (err) { refused = err.message; await db.exec("rollback"); }
    const hasProd = Number((await one(db, "select count(*) as n from public.production_batches where source_qc_line_id is not null")).n) > 0;
    check("stops (and deletes nothing) if production used paddy from the trucks", !hasProd || (/Production batches/.test(refused) && Number((await one(db, "select count(*) as n from public.weighbridge_tickets")).n) > 0), refused);
    // Remove the test production so the clean-up itself can be tried.
    for (const t of ["production_faults", "milling_stage_events", "batch_quantity_ledger", "batch_events", "batch_inputs", "production_batches"]) {
      await db.exec(`alter table public.${t} disable trigger user; delete from public.${t}; alter table public.${t} enable trigger user;`);
    }
    await db.exec("alter table public.stock_movements disable trigger user; delete from public.stock_movements where reference_type is distinct from 'qc_inbound' and reference_type is distinct from 'qc_outbound'; alter table public.stock_movements enable trigger user;");
    const before = await one(db, "select (select count(*) from public.purchase_orders) as po, (select count(*) from public.sales_orders) as so, (select count(*) from public.parties) as pa, (select count(*) from public.payments) as pay, (select count(*) from public.weighbridge_tickets) as t");
    await db.exec(readFileSync(join(root, "supabase/cleanup_2026-12-20_clear_truck_data.sql"), "utf8"));
    const after = await one(db, `select (select count(*) from public.weighbridge_tickets) as t, (select count(*) from public.qc_inbound) + (select count(*) from public.qc_outbound) as qc,
      (select count(*) from public.purchase_slips) as slips, (select count(*) from public.transport_trips) as trips, (select count(*) from public.stock_movements) as mv,
      (select count(*) from public.labour_entries where source <> 'manual') as lab,
      (select count(*) from public.purchase_orders) as po, (select count(*) from public.sales_orders) as so, (select count(*) from public.parties) as pa, (select count(*) from public.payments) as pay`);
    check(`all ${before.t} trucks and everything from them are gone`, Number(after.t) === 0 && Number(after.qc) === 0 && Number(after.slips) === 0 && Number(after.trips) === 0 && Number(after.mv) === 0 && Number(after.lab) === 0, JSON.stringify(after));
    check("orders, parties and payments are kept", after.po === before.po && after.so === before.so && after.pa === before.pa && after.pay === before.pay, JSON.stringify({ before, after }));
    const del = await db.query("delete from public.weighbridge_tickets where false").catch(() => null);
    let locked = "";
    try { await db.exec("insert into public.weighbridge_tickets (plant_id, rst, vehicle_no, direction, gross_kg, weighed_at) values ('00000000-0000-0000-0000-000000000001', 1, 'X', 'inbound', 1000, now()); delete from public.weighbridge_tickets;"); } catch (err) { locked = err.message; }
    check("the no-delete locks are back on afterwards", /cannot be edited or deleted/.test(locked), locked || String(del));
    const nums = await one(db, "select nextval('public.transport_trip_seq') as tr, nextval('public.purchase_slip_seq') as slip, nextval('public.dispatch_no_seq') as d");
    check("numbering starts again (TR 1, slip 1, dispatch 3001)", Number(nums.tr) === 1 && Number(nums.slip) === 1 && Number(nums.d) === 3001, JSON.stringify(nums));
  }

  console.log("\nClean-up for the full test run (supabase/cleanup_2026-12-20_clear_orders.sql)");
  {
    const before = await one(db, "select (select count(*) from public.purchase_orders) as po, (select count(*) from public.sales_orders) as so, (select count(*) from public.parties) as pa, (select count(*) from public.labour_gangs) as g");
    await db.exec(readFileSync(join(root, "supabase/cleanup_2026-12-20_clear_orders.sql"), "utf8"));
    const after = await one(db, `select (select count(*) from public.purchase_orders) + (select count(*) from public.sales_orders) as orders,
      (select count(*) from public.labour_entries) + (select count(*) from public.labour_payments) as lab, (select count(*) from public.payments) as pay,
      (select count(*) from public.production_batches) as prod, (select count(*) from public.stock_movements) as mv,
      (select count(*) from public.parties) as pa, (select count(*) from public.labour_gangs) as g`);
    check(`all ${before.po} POs and ${before.so} SOs, labour, payments, production and stock are gone`,
      Number(after.orders) === 0 && Number(after.lab) === 0 && Number(after.pay) === 0 && Number(after.prod) === 0 && Number(after.mv) === 0, JSON.stringify(after));
    check("parties and labour gangs are kept", after.pa === before.pa && after.g === before.g, JSON.stringify({ before, after }));
    const n = await one(db, "select nextval('public.po_no_seq') as po, nextval('public.so_no_seq') as so");
    check("PO and SO numbers start again from 1", Number(n.po) === 1 && Number(n.so) === 1, JSON.stringify(n));
    let locked = "";
    try { await db.exec("delete from public.payments"); await db.exec("delete from public.so_lines where false"); } catch (err) { locked = err.message; }
    check("the locks are back on afterwards", !!(await one(db, "select 1 as x from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relname = 'payments' and not t.tgisinternal and t.tgenabled = 'O'")), locked);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e.message, e.where ?? "");
  process.exit(1);
});
