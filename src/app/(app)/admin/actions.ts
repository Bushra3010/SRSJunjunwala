"use server";

import { revalidatePath } from "next/cache";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { getSession, getPlantId } from "@/lib/auth";
import { NAV_KEYS, ROLES, rolesOf, type Role } from "@/lib/roles";
import { back, optNum, optStr, str } from "@/lib/actions";
import { BULK_SPECS, cleanName, cleanPhone, codeFrom, locationKind, nameKey, parseBulk, partyKind, varietyCategory, type BulkKind } from "@/lib/bulk-masters";

async function requireAdmin(path: string) {
  const s = await getSession();
  if (s?.profile?.role !== "admin" || !s.profile.active) back(path, { error: "Only administrators can do this" });
  return s!.profile!;
}

/** Supabase auth admin client (server-only, service role). */
function authAdmin(path: string) {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!serviceKey || !url) back(path, { error: "SUPABASE_SERVICE_ROLE_KEY is not set on the server" });
  return createAdminClient(url!, serviceKey!, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
}

const BLOCK_FOR = "876000h"; // ~100 years: effectively blocks sign-in until restored

export async function updateUser(fd: FormData) {
  const id = str(fd, "id");
  const path = `/admin?tab=users&edit=${id}`;
  const me = await requireAdmin(path);
  const role = str(fd, "role");
  const active = str(fd, "active") === "on";
  const fullName = str(fd, "full_name");
  if (role && !(ROLES as readonly string[]).includes(role)) back(path, { error: "Unknown role" });
  if (!fullName) back(path, { error: "Name is required" });
  if (id === me.id && (!active || role !== "admin")) back(path, { error: "You can't remove your own administrator access or deactivate yourself." });

  const supabase = await createClient();
  const { data: before } = await supabase.from("profiles").select("active").eq("id", id).single();
  const { error } = await supabase.from("profiles").update({ role: role || null, active, full_name: fullName }).eq("id", id);
  if (error) back(path, { error });

  // Keep Supabase Auth in step: a deactivated user cannot sign in at all.
  if (before && before.active !== active) {
    const { error: aErr } = await authAdmin(path).updateUserById(id, { ban_duration: active ? "none" : BLOCK_FOR });
    if (aErr) back(path, { error: `Profile saved, but sign-in access was not changed: ${aErr.message}` });
    await supabase.rpc("record_user_event", { p_user: id, p_action: active ? "access_restored" : "access_blocked", p_reason: str(fd, "reason") || null });
  }
  revalidatePath("/admin");
  back(path, { notice: before && before.active !== active ? (active ? "User reactivated — they can sign in again" : "User deactivated — sign-in is blocked") : "User updated" });
}

/**
 * Per-user permissions: extra roles (each gives that role's access, checked again in the database)
 * and modules switched off for this user. Administrators always see every module.
 */
export async function updatePermissions(fd: FormData) {
  const id = str(fd, "id");
  const path = `/admin?tab=users&edit=${id}`;
  await requireAdmin(path);
  const supabase = await createClient();
  const { data: user } = await supabase.from("profiles").select("role").eq("id", id).single();
  if (!user) back(path, { error: "User not found" });
  if (!user.role) back(path, { error: "Give the user a main role first" });

  const picked = new Set(fd.getAll("extra_roles").map(String));
  const extra = ROLES.filter((r): r is Exclude<Role, "admin"> => picked.has(r) && r !== "admin" && r !== user.role);
  const listed = new Set(fd.getAll("listed_module").map(String));
  const shown = new Set(fd.getAll("module").map(String));
  const hidden = NAV_KEYS.filter((k) => k !== "overview" && listed.has(k) && !shown.has(k));

  const { error } = await supabase.from("profiles").update({ extra_roles: extra, hidden_modules: user.role === "admin" ? [] : hidden }).eq("id", id);
  if (error) back(path, { error: /extra_roles|hidden_modules/.test(error.message) ? "Database not updated yet: run migration 27 (user permissions) in Supabase first." : error });
  await supabase.rpc("record_user_event", {
    p_user: id,
    p_action: "permissions_changed",
    p_reason: `Extra roles: ${extra.join(", ") || "none"} · Hidden modules: ${hidden.join(", ") || "none"}`,
  });
  revalidatePath("/admin");
  back(path, { notice: "Permissions saved. They apply the next time the user opens a page." });
}

export async function resetPassword(fd: FormData) {
  const id = str(fd, "id");
  const path = `/admin?tab=users&edit=${id}`;
  await requireAdmin(path);
  const password = str(fd, "password");
  if (password.length < 10) back(path, { error: "The new password must be at least 10 characters" });
  if (password !== str(fd, "confirm")) back(path, { error: "The two passwords don't match" });
  const { error } = await authAdmin(path).updateUserById(id, { password });
  if (error) back(path, { error });
  const supabase = await createClient();
  await supabase.rpc("record_user_event", { p_user: id, p_action: "password_reset", p_reason: "Reset by administrator" });
  back(path, { notice: "Password reset. Share it privately and ask the user to change it under My account." });
}

export async function createUser(fd: FormData) {
  const path = "/admin?tab=users";
  await requireAdmin(path);
  const email = str(fd, "email").toLowerCase();
  const password = str(fd, "password");
  const role = str(fd, "role");
  const fullName = str(fd, "full_name");
  if (!email || password.length < 10) back(path, { error: "Email and a temporary password of at least 10 characters are required" });
  if (!(ROLES as readonly string[]).includes(role)) back(path, { error: "Choose a role" });

  const { data, error } = await authAdmin(path).createUser({ email, password, email_confirm: true, user_metadata: { full_name: fullName } });
  if (error) back(path, { error });
  const userId = data.user.id;

  // Role is set by the signed-in admin through RLS, not by the service key.
  const supabase = await createClient();
  const { error: pErr } = await supabase.from("profiles").update({ role, plant_id: await getPlantId(), full_name: fullName }).eq("id", userId);
  if (pErr) back(path, { error: pErr });
  await supabase.rpc("record_user_event", { p_user: userId, p_action: "user_created", p_reason: null });
  revalidatePath("/admin");
  back(`/admin?tab=users&edit=${userId}`, { notice: `User ${email} created. Share the temporary password privately.` });
}

/** Paddy / rice, type and length. Only what is filled in is sent when adding, so the form works before the columns exist. */
function varietyGroup(fd: FormData, clear = false) {
  const cat = str(fd, "category");
  const category = cat === "paddy" || cat === "rice" ? cat : null;
  const type = category === "rice" ? optStr(fd, "variety_type") : null;
  const length = category === "rice" ? optStr(fd, "rice_length") : null;
  if (clear) return fd.has("category") ? { category, variety_type: type, ...(category === "rice" ? { rice_length: length } : {}) } : {};
  return { ...(category ? { category } : {}), ...(type ? { variety_type: type } : {}), ...(length ? { rice_length: length } : {}) };
}

const MASTER_TABLES = ["varieties", "parties", "brokers", "locations"] as const;

export async function addMaster(fd: FormData) {
  const table = str(fd, "table") as (typeof MASTER_TABLES)[number];
  const path = "/admin?tab=masters";
  if (!MASTER_TABLES.includes(table)) back(path, { error: "Unknown master" });
  const name = str(fd, "name");
  if (!name) back(path, { error: "Name is required" });

  let row: Record<string, unknown>;
  switch (table) {
    case "varieties": {
      const bag = optNum(fd, "default_bag_weight_kg");
      const yieldPct = optNum(fd, "est_yield_pct");
      if (Number.isNaN(bag) || Number.isNaN(yieldPct)) back(path, { error: "Bag weight and yield must be numbers" });
      row = { name, code: str(fd, "code") || name.replace(/\s+/g, "").toUpperCase(), default_bag_weight_kg: bag ?? 50, est_yield_pct: yieldPct ?? 65, ...varietyGroup(fd) };
      break;
    }
    case "parties":
      row = { name, kind: str(fd, "kind") || "supplier", phone: optStr(fd, "phone"), gstin: optStr(fd, "gstin") };
      break;
    case "brokers":
      row = { name, phone: optStr(fd, "phone") };
      break;
    case "locations":
      row = { name, code: str(fd, "code") || name.replace(/\s+/g, "-").toUpperCase(), kind: str(fd, "kind") || "raw_store", plant_id: await getPlantId() };
      break;
  }
  const supabase = await createClient();
  const { error } = await supabase.from(table).insert(row!);
  if (error) back(path, { error });
  revalidatePath("/admin");
  back(path, { notice: `${name} added` });
}

export async function toggleMaster(fd: FormData) {
  const table = str(fd, "table") as (typeof MASTER_TABLES)[number];
  const path = "/admin?tab=masters";
  if (!MASTER_TABLES.includes(table)) back(path, { error: "Unknown master" });
  const supabase = await createClient();
  const { error } = await supabase.from(table).update({ active: str(fd, "active") === "true" }).eq("id", str(fd, "id"));
  if (error) back(path, { error });
  revalidatePath("/admin");
  back(path, { notice: "Updated" });
}

export async function updateVariety(fd: FormData) {
  const path = "/admin?tab=masters";
  const bag = optNum(fd, "default_bag_weight_kg");
  const yieldPct = optNum(fd, "est_yield_pct");
  if (bag === null || yieldPct === null || Number.isNaN(bag) || Number.isNaN(yieldPct)) back(path, { error: "Enter bag weight and yield" });
  const stdQ = optNum(fd, "std_tank_q");
  if (Number.isNaN(stdQ) || (stdQ !== null && stdQ <= 0)) back(path, { error: "Standard tank weight must be a positive number of quintals" });
  const supabase = await createClient();
  const { error } = await supabase
    .from("varieties")
    .update({ default_bag_weight_kg: bag, est_yield_pct: yieldPct, std_tank_kg: stdQ === null ? null : Math.round(stdQ * 100 * 100) / 100, ...varietyGroup(fd, true) })
    .eq("id", str(fd, "id"));
  if (error) back(path, { error });
  revalidatePath("/admin");
  back(path, { notice: "Variety updated" });
}

export async function updateSetting(fd: FormData) {
  const path = "/admin?tab=settings";
  await requireAdmin(path);
  const value = optNum(fd, "value");
  if (value === null || Number.isNaN(value)) back(path, { error: "Enter a number" });
  const supabase = await createClient();
  const { error } = await supabase.from("calc_settings").update({ value }).eq("key", str(fd, "key"));
  if (error) back(path, { error });
  revalidatePath("/admin");
  back(path, { notice: "Setting saved. It applies to records posted from now on; posted records keep their snapshot." });
}


export type BulkResult = { kind?: BulkKind; added?: number; updated?: number; skipped?: { line: number; name: string; reason: string }[]; error?: string };

/**
 * Bulk upload of parties, brokers, varieties or locations from pasted Excel rows or a CSV file.
 * A name that already exists is not added again; its empty phone / GSTIN / brokerage is filled in.
 */
export async function bulkUploadMasters(_prev: BulkResult | null, fd: FormData): Promise<BulkResult> {
  const kind = str(fd, "kind") as BulkKind;
  if (!(kind in BULK_SPECS)) return { error: "Choose what to upload" };
  const s = await getSession();
  if (!s?.profile?.active || !rolesOf(s.profile).some((r) => r === "admin" || r === "management")) return { error: "Only admin or management can upload masters" };
  const rows = parseBulk(kind, str(fd, "text"));
  if (!rows.length) return { kind, error: "Nothing to upload. Paste rows from Excel or choose a CSV file." };
  if (rows.length > 2000) return { kind, error: "Upload at most 2000 rows at a time." };

  const supabase = await createClient();
  const { data: existing, error: exErr } = await supabase.from(kind).select("*");
  if (exErr) return { kind, error: exErr.message };
  const byName = new Map((existing ?? []).map((r) => [nameKey(String(r.name)), r as Record<string, unknown>]));
  const codes = new Set((existing ?? []).map((r) => String((r as Record<string, unknown>).code ?? "").toUpperCase()));
  const plant = kind === "locations" ? await getPlantId() : null;
  const uniqueCode = (want: string) => {
    let c = want.toUpperCase();
    for (let i = 2; codes.has(c); i++) c = `${want.toUpperCase().slice(0, 17)}-${i}`;
    codes.add(c);
    return c;
  };

  const skipped: NonNullable<BulkResult["skipped"]> = [];
  const inserts: Record<string, unknown>[] = [];
  let updated = 0;
  const grouped = kind === "varieties" && rows.some((r) => r.values.category || r.values.type || r.values.length);
  for (const r of rows) {
    const v = r.values;
    if (r.error) {
      skipped.push({ line: r.line, name: v.name || "—", reason: r.error });
      continue;
    }
    const old = byName.get(nameKey(v.name));
    if (old) {
      // Fill in only what is empty on the existing record.
      const patch: Record<string, unknown> = {};
      const phone = cleanPhone(v.phone);
      if ((kind === "parties" || kind === "brokers") && phone && !old.phone) patch.phone = phone;
      if (kind === "parties" && v.gstin && !old.gstin) patch.gstin = v.gstin.toUpperCase();
      if (kind === "brokers" && v.commission && !Number(old.commission_per_qtl)) patch.commission_per_qtl = Number(v.commission);
      if (kind === "varieties" && "category" in old) {
        const cat = varietyCategory(v.category);
        if (cat && !old.category) patch.category = cat;
        if (v.type && !old.variety_type && (cat ?? old.category) === "rice") patch.variety_type = cleanName(v.type);
        if (v.length && !old.rice_length) patch.rice_length = v.length.trim();
      }
      if (Object.keys(patch).length) {
        const { error } = await supabase.from(kind).update(patch).eq("id", old.id as string);
        if (error) skipped.push({ line: r.line, name: v.name, reason: error.message });
        else updated++;
      } else skipped.push({ line: r.line, name: v.name, reason: "Already in the list" });
      continue;
    }
    switch (kind) {
      case "parties":
        inserts.push({ name: v.name, phone: cleanPhone(v.phone), kind: partyKind(v.kind), gstin: v.gstin ? v.gstin.toUpperCase() : null });
        break;
      case "brokers":
        inserts.push({ name: v.name, phone: cleanPhone(v.phone), ...(v.commission ? { commission_per_qtl: Number(v.commission) } : {}) });
        break;
      case "varieties":
        inserts.push({
          name: v.name,
          code: uniqueCode(v.code || codeFrom(v.name, "")),
          default_bag_weight_kg: v.bag ? Number(v.bag) : 50,
          est_yield_pct: v.yield ? Number(v.yield) : 65,
          // Every row carries the same keys, or none does: the rows of one insert must match.
          ...(grouped ? { category: varietyCategory(v.category), variety_type: varietyCategory(v.category) === "rice" ? cleanName(v.type ?? "") || null : null, rice_length: v.length?.trim() || null } : {}),
        });
        break;
      case "locations":
        inserts.push({ name: v.name, code: uniqueCode(v.code || codeFrom(v.name, "-")), kind: locationKind(v.kind), plant_id: plant });
        break;
    }
  }

  let added = 0;
  for (let i = 0; i < inserts.length; i += 200) {
    const chunk = inserts.slice(i, i + 200);
    const { error } = await supabase.from(kind).insert(chunk);
    if (!error) {
      added += chunk.length;
      continue;
    }
    // A bad row fails its chunk: save the rest one by one and report the bad ones.
    for (const row of chunk) {
      const { error: e } = await supabase.from(kind).insert(row);
      if (e) skipped.push({ line: 0, name: String(row.name), reason: e.message });
      else added++;
    }
  }
  revalidatePath("/admin");
  return { kind, added, updated, skipped };
}
