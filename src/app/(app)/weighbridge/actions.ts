"use server";

import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient as createPlainClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { supabaseEnv } from "@/lib/supabase/env";
import { getPlantId, getSession, hasRole } from "@/lib/auth";
import { TICKET_CAPTURERS } from "@/lib/roles";
import { back, optNum, optStr, str } from "@/lib/actions";
import { SLIP_PARTS } from "@/lib/slip-parts";
import { KEY_PREFIX, hashKey } from "@/lib/weighbridge-api";

/**
 * Manual weight entry: an administrator proves it with their own sign-in. The check runs on a
 * separate client that keeps no session, so whoever is signed in on this computer stays signed in.
 */
export async function verifyAdminPassword(email: string, password: string): Promise<{ ok: boolean; error?: string; name?: string }> {
  const session = await getSession();
  if (!session?.profile?.active || !hasRole(session.profile, TICKET_CAPTURERS)) return { ok: false, error: "Not allowed" };
  const env = supabaseEnv();
  if (!env || !email || !password) return { ok: false, error: "Enter the administrator's email and password" };
  const admin = createPlainClient(env.url, env.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const { data, error } = await admin.auth.signInWithPassword({ email, password });
  if (error || !data.user) return { ok: false, error: "Wrong email or password" };
  const { data: p } = await admin.from("profiles").select("full_name, role, extra_roles, active").eq("id", data.user.id).maybeSingle();
  await admin.auth.signOut({ scope: "local" });
  const roles = p?.active ? [p.role, ...((p.extra_roles as string[] | null) ?? [])] : [];
  if (!roles.includes("admin")) return { ok: false, error: "This person is not an administrator" };
  return { ok: true, name: (p?.full_name as string) || email };
}

/** The truck's party: one from the list, or a typed name (reused if it is in the masters, else added). */
async function truckParty(supabase: Awaited<ReturnType<typeof createClient>>, fd: FormData): Promise<{ party: string | null; error: { message: string } | null }> {
  const id = optStr(fd, "party_id");
  const name = optStr(fd, "party_name");
  if (id || !name) return { party: id, error: null };
  const { data, error } = await supabase.rpc("weighbridge_party", { p_name: name });
  return { party: (data as string | null) ?? null, error };
}

export async function captureTicket(fd: FormData) {
  let rst = Number(str(fd, "rst"));
  const vehicle = str(fd, "vehicle_no");
  const direction = str(fd, "direction");
  const gross = optNum(fd, "gross_kg");
  const tare = optNum(fd, "tare_kg");
  const weighedAt = str(fd, "weighed_at");

  if (!Number.isInteger(rst) || rst <= 0) back("/weighbridge/capture", { error: "RST must be a positive whole number" });
  if (!vehicle) back("/weighbridge/capture", { error: "Vehicle number is required" });
  if (direction !== "inbound" && direction !== "outbound") back("/weighbridge/capture", { error: "Choose inbound or outbound" });
  if (Number.isNaN(gross) || Number.isNaN(tare)) back("/weighbridge/capture", { error: "Weights must be numbers" });
  const charges = optNum(fd, "charges");
  if (Number.isNaN(charges) || (charges !== null && charges < 0)) back("/weighbridge/capture", { error: "Charges must be a number" });
  if (gross === null && tare === null) back("/weighbridge/capture", { error: "Enter at least the first weight" });
  // The QC man no longer picks these, so the ticket carries them. Party and broker are optional
  // (no broker = no brokerage; the party may not be known yet).
  const broker = optStr(fd, "broker_id");
  // PO line for a purchase, SO line for a sale; empty = not known, the truck waits in Assign sauda.
  const line = optStr(fd, "sauda_line_id");

  const supabase = await createClient();
  const { party, error: partyError } = direction === "inbound" ? await truckParty(supabase, fd) : { party: null, error: null };
  if (partyError) back("/weighbridge/capture", { error: partyError });
  // The RST is not the operator's to choose: it runs on from the last ticket of the open cycle.
  // Only the first ticket of a cycle takes the number entered.
  const { data: last } = await supabase
    .from("weighbridge_tickets")
    .select("rst, rst_cycles!inner(ends_on)")
    .is("rst_cycles.ends_on", null)
    .order("rst", { ascending: false })
    .limit(1);
  if (last?.[0]?.rst) rst = Number(last[0].rst) + 1;
  const manualBy = optStr(fd, "manual_by");
  const remarks = [optStr(fd, "source_payload"), manualBy ? `Manual entry unlocked by ${manualBy}` : null].filter(Boolean).join("\n") || null;
  const { data, error } = await supabase
    .from("weighbridge_tickets")
    .insert({
      plant_id: await getPlantId(),
      rst,
      vehicle_no: vehicle,
      vehicle_type: optStr(fd, "vehicle_type"),
      direction,
      gross_kg: gross,
      tare_kg: tare,
      ticket_ref: optStr(fd, "ticket_ref"),
      weighed_at: weighedAt ? new Date(`${weighedAt}:00+05:30`).toISOString() : new Date().toISOString(),
      capture_method: "manual",
      source_payload: remarks,
      material: optStr(fd, "material"),
      charges,
      party_id: line ? null : party,
      broker_id: line ? null : broker,
    })
    .select("id, pid, status, exception_reason")
    .single();

  if (error) back("/weighbridge/capture", { error });
  // A sauda picked here goes through the same checks as Assign sauda, and to the accountant's list like it.
  if (line && data.status === "awaiting_qc") {
    const sale = direction === "outbound";
    let { error: sErr } = await supabase.rpc("set_sauda_at_weighing", { p_ticket: data.id, p_kind: sale ? "so" : "po", p_line: line, p_party: party, p_broker: broker });
    // Until the approval step is in the database.
    if (sErr?.code === "PGRST202") {
      ({ error: sErr } = sale
        ? await supabase.rpc("set_ticket_sale", { p_ticket: data.id, p_so_line: line })
        : await supabase.rpc("set_ticket_parties", { p_ticket: data.id, p_party: party, p_broker: broker, p_po_line: line }));
    }
    if (sErr) redirect(`/weighbridge/assign?t=${data.id}&error=${encodeURIComponent(`Ticket ${data.pid} saved, but the sauda was not: ${sErr.message}`)}`);
  }
  revalidatePath("/weighbridge");
  revalidatePath("/dashboard");
  const notice =
    data.status === "awaiting_qc"
      ? line
        ? `RST ${rst} saved. It is in the QC list and in the accountant's approval list.`
        : `RST ${rst} saved without a PO or SO. It is in the QC list, and waits in Assign sauda.`
      : `Ticket ${data.pid} saved as ${data.status}: ${data.exception_reason}`;
  // "Save + print slip": straight to the weighment slip, print dialog open.
  if (str(fd, "after") === "print") redirect(`/weighbridge/slip/${data.id}?print=1&notice=${encodeURIComponent(notice)}`);
  redirect(`/weighbridge?id=${data.id}&notice=${encodeURIComponent(notice)}`);
}

export async function completeWeighing(fd: FormData) {
  const id = str(fd, "id");
  // From the weighing screen (truck recalled with F3), or from the ticket panel of the register.
  const recalled = str(fd, "from") === "capture";
  const gross = optNum(fd, "gross_kg");
  const tare = optNum(fd, "tare_kg");
  const path = recalled ? `/weighbridge/capture?t=${id}` : `/weighbridge?id=${id}`;
  if (Number.isNaN(gross) || Number.isNaN(tare) || (gross === null && tare === null)) back(path, { error: "Enter the missing weight" });
  const supabase = await createClient();
  if (recalled && (gross === null || tare === null)) back(path, { error: "Take the second weight first" });
  const { error } = await supabase.rpc("complete_weighing", { p_ticket: id, p_gross: gross, p_tare: tare });
  if (error) back(path, { error });
  // PO / SO, party or broker that has become known since the first weight.
  if (recalled && str(fd, "direction")) {
    const line = optStr(fd, "sauda_line_id");
    const broker = optStr(fd, "broker_id");
    const sale = str(fd, "direction") === "outbound";
    const { party, error: partyError } = sale ? { party: null, error: null } : await truckParty(supabase, fd);
    const { error: sErr } = partyError
      ? { error: partyError }
      : sale
      ? line
        ? await supabase.rpc("set_ticket_sale", { p_ticket: id, p_so_line: line })
        : { error: null }
      : line || party || broker
        ? await supabase.rpc("set_ticket_parties", { p_ticket: id, p_party: party, p_broker: broker, p_po_line: line })
        : { error: null };
    if (sErr) redirect(`/weighbridge/assign?t=${id}&error=${encodeURIComponent(`The weight is saved, but the party or sauda was not: ${sErr.message}`)}`);
  }
  revalidatePath("/weighbridge", "layout");
  if (recalled && str(fd, "after") !== "print") back("/weighbridge/capture", { notice: `RST ${str(fd, "rst")} completed.` });
  // "Save + Ticket": straight to the weighment slip, print dialog open.
  redirect(`/weighbridge/slip/${id}?print=1`);
}

export async function acceptTicket(fd: FormData) {
  return resolveTicket(fd, "accept");
}

export async function cancelTicket(fd: FormData) {
  return resolveTicket(fd, "cancel");
}

async function resolveTicket(fd: FormData, action: "accept" | "cancel") {
  const id = str(fd, "id");
  const note = str(fd, "note");
  const path = `/weighbridge?id=${id}`;
  if (!note) back(path, { error: "A resolution note is required" });
  const supabase = await createClient();
  const { error } = await supabase.rpc("resolve_ticket", { p_ticket: id, p_action: action, p_note: note });
  if (error) back(path, { error });
  revalidatePath("/weighbridge");
  back(path, { notice: action === "cancel" ? "Ticket cancelled" : "Ticket accepted. A purchase truck now waits for its sauda (Assign sauda); QC follows." });
}

export async function startCycle(fd: FormData) {
  const label = str(fd, "label");
  const startsOn = str(fd, "starts_on");
  const path = "/weighbridge?tab=cycles";
  if (!label || !startsOn) back(path, { error: "Label and start date are required" });
  const supabase = await createClient();
  const { error } = await supabase.rpc("start_rst_cycle", {
    p_plant: await getPlantId(),
    p_label: label,
    p_starts_on: startsOn,
    p_notes: optStr(fd, "notes"),
  });
  if (error) back(path, { error });
  revalidatePath("/weighbridge");
  back(path, { notice: `RST cycle ${label} started` });
}

/** Register a weighbridge machine. The key is shown once and only its hash is stored. */
export async function createDevice(_prev: { key?: string; name?: string; error?: string } | null, fd: FormData) {
  const name = str(fd, "name");
  if (!name) return { error: "Name the machine, e.g. Kanta 1" };
  const key = KEY_PREFIX + randomBytes(24).toString("base64url");
  const supabase = await createClient();
  const { error } = await supabase.rpc("wb_device_create", { p_name: name, p_key_hash: hashKey(key), p_key_prefix: key.slice(0, 10) });
  if (error) return { error: error.message };
  revalidatePath("/weighbridge");
  return { key, name };
}

export async function revokeDevice(fd: FormData) {
  const supabase = await createClient();
  const { error } = await supabase.rpc("wb_device_revoke", { p_id: str(fd, "id") });
  if (error) back("/weighbridge?tab=machines", { error });
  revalidatePath("/weighbridge");
  back("/weighbridge?tab=machines", { notice: `Key for ${str(fd, "name")} revoked. The machine can no longer send data.` });
}

/** Where the truck goes after its sauda is assigned. */
async function nextStep(supabase: Awaited<ReturnType<typeof createClient>>, ticket: string, qc: string) {
  const [{ data: t }, { data: s }] = await Promise.all([
    supabase.from("weighbridge_tickets").select("*").eq("id", ticket).maybeSingle(),
    supabase.from("calc_settings").select("value").eq("key", "sauda_needs_approval").maybeSingle(),
  ]);
  return Number(s?.value ?? 0) === 1 && !t?.sauda_approved_at ? "It waits for the accountant's approval." : `It is on the ${qc} list.`;
}

/** Weighbridge operator screen: put the truck on a sauda (PO). Broker optional = no brokerage. */
export async function assignSauda(fd: FormData) {
  const ticket = str(fd, "ticket_id");
  const here = `/weighbridge/assign?t=${ticket}`;
  // A sale: the truck goes on the SO and becomes a sales truck (Sales QC).
  if (str(fd, "kind") === "so") {
    const soLine = str(fd, "so_line_id");
    if (!/^[0-9a-f-]{36}$/.test(soLine)) back(here, { error: "Choose the SO" });
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_ticket_sale", { p_ticket: ticket, p_so_line: soLine });
    if (error) back(here, { error });
    revalidatePath("/weighbridge");
    revalidatePath("/sales-qc");
    back("/weighbridge/assign", { notice: `RST ${str(fd, "rst")} is a sale on ${str(fd, "po_no")}. ${await nextStep(supabase, ticket, "Sales QC")}` });
  }
  // One or more POs, in the order they are filled.
  const poLines = fd.getAll("po_line_ids").map(String).filter((x) => /^[0-9a-f-]{36}$/.test(x));
  if (!poLines.length) back(here, { error: "Choose the PO" });
  const supabase = await createClient();
  // Party is optional: typed by the operator when the PO has none, or the truck is another party's.
  const partyName = optStr(fd, "party_name");
  const { party, error: partyError } = await truckParty(supabase, fd);
  if (partyError) back(here, { error: partyError });
  const { error } = await supabase.rpc("set_ticket_saudas", {
    p_ticket: ticket,
    p_party: party,
    p_broker: optStr(fd, "broker_id"),
    p_po_lines: poLines,
  });
  if (error) back(here, { error });
  revalidatePath("/weighbridge");
  revalidatePath("/purchase-qc");
  revalidatePath("/accounts/sauda-approval");
  back("/weighbridge/assign", {
    notice: `RST ${str(fd, "rst")} is on ${str(fd, "po_no")}${partyName ? ` · party ${partyName}` : ""}. ${await nextStep(supabase, ticket, "QC")}`,
  });
}

/** What the weighment slip prints. */
export async function saveSlipFormat(fd: FormData) {
  const path = "/weighbridge/slip-format";
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(str(fd, "parts")) as Record<string, unknown>;
  } catch {
    back(path, { error: "The format could not be read. Try again." });
  }
  const parts = Object.fromEntries(SLIP_PARTS.map((p) => [p.key, raw[p.key] === true]));
  const supabase = await createClient();
  const { error } = await supabase.rpc("save_weighment_slip_format", { p_parts: parts });
  if (error) back(path, { error });
  revalidatePath("/weighbridge", "layout");
  back(path, { notice: "Slip format saved. Every slip prints like this now." });
}
