/** The current weight in large figures: kilograms as on the machine's display, quintals beside it. */
export function BigWeight({ kg }: { kg: number | null }) {
  return (
    <p className="text-[56px] leading-none font-extrabold tabular-nums text-ink">
      {kg === null ? "—" : kg.toLocaleString("en-IN")}
      {kg !== null && (
        <span className="ml-2 text-[16px] font-semibold text-muted">
          kg · {(kg / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} q
        </span>
      )}
    </p>
  );
}
