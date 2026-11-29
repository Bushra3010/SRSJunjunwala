import { Card, Note } from "@/components/ui";
import { BASIS_LABEL } from "@/lib/slips";
import { resetVarietyRates, saveVarietyRates } from "./actions";

type Slab = { upto: number | null; per_point: number };
type Types = Record<string, { value?: number | null; alt_value?: number | null }>;
export type SlipParams = {
  moisture_pass_pct?: number;
  moisture_progressive?: number;
  moisture_slabs?: Slab[];
  khad_free_pct?: number;
  khad_per_point?: number;
  types?: Types;
};
type DeductionType = { code: string; label: string; basis: string; value: number | null; alt_value: number | null; alt_label: string | null; active: boolean };

const val = (v: unknown) => (v === undefined || v === null ? "" : String(v));

/** One variety's rates: an empty box uses the default, shown as the grey hint. */
export function VarietyRates({
  varietyId,
  varietyName,
  own,
  defaults,
  types,
  readOnly,
}: {
  varietyId: string;
  varietyName: string;
  own: SlipParams;
  defaults: SlipParams;
  types: DeductionType[];
  readOnly: boolean;
}) {
  const ownBands = Array.isArray(own.moisture_slabs);
  const bands: Slab[] = [...(own.moisture_slabs ?? defaults.moisture_slabs ?? [])];
  while (bands.length < 5) bands.push({ upto: null, per_point: NaN });
  const rated = types.filter((t) => t.active && !["moisture", "manual", "khad"].includes(t.basis));

  return (
    <form action={saveVarietyRates} className="space-y-6">
      <input type="hidden" name="variety_id" value={varietyId} />
      <Note>
        Rates for <b>{varietyName}</b>. Leave a box empty to use the default (shown in grey). New slips of this variety use these rates; existing slips
        keep theirs.
      </Note>
      <fieldset disabled={readOnly} className="space-y-6">
        <div className="grid gap-6 xl:grid-cols-2">
          <Card tone="#3e6fc0" title="Moisture">
            <div className="space-y-4 p-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="label">
                  Pass up to (%)
                  <input name="moisture_pass_pct" type="number" step="0.1" min="0" max="60" className="input mt-1" defaultValue={val(own.moisture_pass_pct)} placeholder={`Default ${defaults.moisture_pass_pct}`} />
                </label>
                <label className="label">
                  How the bands add up
                  <select name="moisture_progressive" className="input mt-1" defaultValue={val(own.moisture_progressive)}>
                    <option value="">Default ({Number(defaults.moisture_progressive) === 1 ? "each band at its own rate" : "all points at the band's rate"})</option>
                    <option value="1">Each band at its own rate</option>
                    <option value="0">All points at the band&apos;s rate</option>
                  </select>
                </label>
              </div>
              <label className="flex items-center gap-2 text-[13px] font-semibold">
                <input type="checkbox" name="own_bands" defaultChecked={ownBands} /> Own moisture bands for this variety
              </label>
              <table className="table rounded-lg border border-line">
                <thead>
                  <tr>
                    <th>Band up to (%) — empty = and above</th>
                    <th>Deduction per point (%)</th>
                  </tr>
                </thead>
                <tbody>
                  {bands.map((b, i) => (
                    <tr key={i}>
                      <td>
                        <input name={`band_upto_${i}`} type="number" step="0.1" min="0" max="60" className="input" defaultValue={Number.isNaN(b.per_point) ? "" : val(b.upto)} aria-label={`Band ${i + 1} up to`} />
                      </td>
                      <td>
                        <input name={`band_per_${i}`} type="number" step="0.001" min="0" className="input" defaultValue={Number.isNaN(b.per_point) ? "" : val(b.per_point)} aria-label={`Band ${i + 1} per point`} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-xs text-muted">
                {ownBands ? "This variety uses its own bands." : "Unticked: the default bands are used (shown above). Tick and edit to give this variety its own."}
              </p>
            </div>
          </Card>

          <Card tone="#c08a24" title="Khad">
            <div className="grid gap-3 p-4 sm:grid-cols-2">
              <label className="label">
                Free up to (%)
                <input name="khad_free_pct" type="number" step="0.1" min="0" max="100" className="input mt-1" defaultValue={val(own.khad_free_pct)} placeholder={`Default ${defaults.khad_free_pct}`} />
              </label>
              <label className="label">
                Deduction per point (%)
                <input name="khad_per_point" type="number" step="0.01" min="0" className="input mt-1" defaultValue={val(own.khad_per_point)} placeholder={`Default ${defaults.khad_per_point}`} />
              </label>
            </div>
          </Card>
        </div>

        <Card title="Deduction rates">
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Deduction</th>
                  <th>Calculated as</th>
                  <th>Rate for {varietyName}</th>
                  <th>Second rate</th>
                </tr>
              </thead>
              <tbody>
                {rated.map((t) => {
                  const d = defaults.types?.[t.code] ?? {};
                  const o = own.types?.[t.code] ?? {};
                  return (
                    <tr key={t.code}>
                      <td className="font-semibold text-ink">{t.label}</td>
                      <td className="text-xs">{BASIS_LABEL[t.basis as keyof typeof BASIS_LABEL] ?? t.basis}</td>
                      <td className="w-36">
                        <input name={`type_${t.code}_value`} type="number" step="0.001" min="0" className="input" defaultValue={val(o.value)} placeholder={`Default ${val(d.value) || "—"}`} aria-label={`${t.label} rate`} />
                      </td>
                      <td className="w-44">
                        {t.alt_label ? (
                          <label className="text-xs">
                            {t.alt_label}
                            <input name={`type_${t.code}_alt`} type="number" step="0.001" min="0" className="input mt-0.5" defaultValue={val(o.alt_value)} placeholder={`Default ${val(d.alt_value) || "—"}`} aria-label={`${t.label} ${t.alt_label}`} />
                          </label>
                        ) : (
                          <span className="text-xs text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="border-t border-line p-4 text-xs text-muted">
            Brokerage: a broker&apos;s own rate (Brokers list) always comes first; this rate is used for brokers without one.
          </p>
        </Card>

        {!readOnly && (
          <div className="flex flex-wrap gap-2">
            <button className="btn-primary">Save rates for {varietyName}</button>
            <button formAction={resetVarietyRates} formNoValidate className="btn-secondary">
              Use the default for everything
            </button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
