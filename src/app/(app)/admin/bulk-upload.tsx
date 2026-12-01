"use client";

import { useActionState, useMemo, useState } from "react";
import { Download, FileUp, Upload } from "lucide-react";
import { BULK_SPECS, parseBulk, templateCsv, type BulkKind } from "@/lib/bulk-masters";
import { bulkUploadMasters } from "./actions";

const KINDS = Object.keys(BULK_SPECS) as BulkKind[];

/** Admin → Masters → Bulk upload: paste rows from Excel or choose a CSV, check the preview, upload. */
export function BulkUpload() {
  const [kind, setKind] = useState<BulkKind>("parties");
  const [text, setText] = useState("");
  const [state, action, pending] = useActionState(bulkUploadMasters, null);
  const spec = BULK_SPECS[kind];
  const rows = useMemo(() => parseBulk(kind, text), [kind, text]);
  const ok = rows.filter((r) => !r.error).length;
  const bad = rows.length - ok;

  const download = () => {
    const url = URL.createObjectURL(new Blob([templateCsv(kind)], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${kind}-template.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <form action={action} className="space-y-4 p-4">
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="text" value={text} />

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="What to upload">
        {KINDS.map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={kind === k}
            onClick={() => setKind(k)}
            className={kind === k ? "btn-primary py-1.5" : "btn-secondary py-1.5"}
          >
            {BULK_SPECS[k].title}
          </button>
        ))}
      </div>

      <div className="rounded-lg border border-line bg-gray-50 p-3 text-[13px]">
        <p className="font-semibold text-ink">Columns, in this order (or with these headings):</p>
        <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-muted">
          {spec.cols.map((c) => (
            <li key={c.key}>
              <b className="text-ink">{c.label}</b>
              {c.hint && <span> — {c.hint}</span>}
            </li>
          ))}
        </ol>
        <p className="mt-2 text-[12px] text-muted">A name already in the list is not added twice; its empty phone, GSTIN or brokerage is filled in.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={download} className="btn-secondary">
          <Download className="size-4" /> Template (CSV)
        </button>
        <label className="btn-secondary cursor-pointer">
          <FileUp className="size-4" /> Choose CSV file
          <input
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            className="sr-only"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setText(await f.text());
              e.target.value = "";
            }}
          />
        </label>
        <span className="text-[12px] text-muted">For an Excel file: select the rows and paste them below, or save it as CSV.</span>
      </div>

      <label className="label block">
        Rows
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={7}
          placeholder={spec.example.map((r) => r.join("\t")).join("\n")}
          className="input mt-1 font-mono text-[12px]"
          spellCheck={false}
        />
      </label>

      {rows.length > 0 && (
        <div>
          <p className="text-[13px] font-semibold text-ink">
            {ok} ready{bad > 0 && <span className="text-danger"> · {bad} with a problem (skipped)</span>}
          </p>
          <div className="mt-2 max-h-72 overflow-auto rounded-lg border border-line">
            <table className="table text-[12px]">
              <thead>
                <tr>
                  <th>#</th>
                  {spec.cols.map((c) => (
                    <th key={c.key}>{c.label.replace(" (optional)", "")}</th>
                  ))}
                  <th>Check</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 200).map((r) => (
                  <tr key={r.line} className={r.error ? "bg-red-50" : ""}>
                    <td className="text-muted">{r.line}</td>
                    {spec.cols.map((c) => (
                      <td key={c.key}>{r.values[c.key] || <span className="text-muted">—</span>}</td>
                    ))}
                    <td className={r.error ? "font-semibold text-danger" : "text-[#14632f]"}>{r.error ?? "OK"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > 200 && <p className="mt-1 text-[12px] text-muted">Showing the first 200 of {rows.length} rows.</p>}
        </div>
      )}

      <button className="btn-primary w-full" disabled={pending || ok === 0}>
        <Upload className="size-4" /> {pending ? "Uploading…" : `Upload ${ok || ""} ${spec.title.toLowerCase()}`}
      </button>

      {state?.error && <p className="text-[13px] font-semibold text-danger">{state.error}</p>}
      {state && !state.error && (
        <div className="rounded-lg border border-[#bfe3cb] bg-[#f1faf4] p-3 text-[13px]">
          <p className="font-bold text-[#14632f]">
            {BULK_SPECS[state.kind!].title}: {state.added} added
            {state.updated ? `, ${state.updated} filled in` : ""}
            {state.skipped?.length ? `, ${state.skipped.length} skipped` : ""}.
          </p>
          {!!state.skipped?.length && (
            <ul className="mt-1 max-h-40 list-disc overflow-auto pl-5 text-[12px] text-muted">
              {state.skipped.map((x, i) => (
                <li key={i}>
                  {x.line ? `Row ${x.line}: ` : ""}
                  {x.name} — {x.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </form>
  );
}
