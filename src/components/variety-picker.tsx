"use client";

import { inCategory, riceTypes, typeOf, type SortableVariety, type VarietyCategory } from "@/lib/varieties";

export type VarietyPick = { variety_id: string; cat?: VarietyCategory; type?: string };

/** Paddy or rice -> type of rice -> variety, so a long list stays short to choose from. */
export function VarietyPicker({
  varieties,
  value,
  defaultCategory,
  label,
  onChange,
}: {
  varieties: SortableVariety[];
  value: VarietyPick;
  defaultCategory: VarietyCategory;
  label: string;
  onChange: (v: VarietyPick) => void;
}) {
  const current = varieties.find((v) => v.id === value.variety_id);
  const sorted = varieties.some((v) => v.category);
  const cat = value.cat ?? current?.category ?? defaultCategory;
  const types = sorted && cat === "rice" ? riceTypes(varieties) : [];
  const type = types.length ? (value.type ?? (current ? typeOf(current) : "")) : "";
  const list = (sorted ? inCategory(varieties, cat) : varieties).filter((v) => !type || typeOf(v) === type);
  const waiting = types.length > 0 && !type;

  return (
    <div className="grid min-w-[13rem] gap-1.5">
      {sorted && (
        <div className="flex gap-3 text-[13px]" role="radiogroup" aria-label={`Paddy or rice, ${label}`}>
          {(["paddy", "rice"] as const).map((c) => (
            <label key={c} className="flex items-center gap-1 font-semibold capitalize">
              <input type="radio" checked={cat === c} onChange={() => onChange({ variety_id: "", cat: c, type: undefined })} className="accent-[#1f6b32]" />
              {c}
            </label>
          ))}
        </div>
      )}
      {types.length > 0 && (
        <select className="input" aria-label={`Type of rice, ${label}`} value={type} onChange={(e) => onChange({ variety_id: "", cat, type: e.target.value || undefined })}>
          <option value="">Type of rice…</option>
          {types.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      )}
      <select className="input" aria-label={`Variety ${label}`} value={value.variety_id} onChange={(e) => onChange({ variety_id: e.target.value, cat, type: type || undefined })} required>
        <option value="">{waiting ? "Choose the type first" : "Select variety"}</option>
        {!waiting &&
          list.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
      </select>
    </div>
  );
}
