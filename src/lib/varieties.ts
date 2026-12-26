/** Paddy / rice, the type of rice, and the varieties (lengths) under it. Used by orders, masters and opening stock. */
export type VarietyCategory = "paddy" | "rice";
export type SortableVariety = { id: string; name: string; category?: VarietyCategory | null; variety_type?: string | null };

export const OTHER_TYPE = "Other";

/** A variety that is not sorted yet is offered under both. */
export function inCategory<T extends SortableVariety>(list: T[], cat: VarietyCategory): T[] {
  return list.filter((v) => !v.category || v.category === cat);
}

/** Types of rice in the list, "Other" last; empty when no type is filled in yet. */
export function riceTypes(list: SortableVariety[]): string[] {
  const rice = inCategory(list, "rice");
  const types = [...new Set(rice.map((v) => v.variety_type?.trim()).filter((t): t is string => !!t))].sort((a, b) => a.localeCompare(b));
  return types.length && rice.some((v) => !v.variety_type?.trim()) ? [...types, OTHER_TYPE] : types;
}

export const typeOf = (v: SortableVariety) => v.variety_type?.trim() || OTHER_TYPE;
