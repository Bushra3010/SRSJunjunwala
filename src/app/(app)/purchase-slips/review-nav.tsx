"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { ChevronDown, ChevronUp, List } from "lucide-react";

/** Previous / next slip in the filtered list; the ↑ and ↓ keys move too (not while typing). */
export function ReviewNav({ prev, next, list, pos, total }: { prev: string | null; next: string | null; list: string; pos: number; total: number }) {
  const router = useRouter();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowUp" && prev) {
        e.preventDefault();
        router.push(prev);
      } else if (e.key === "ArrowDown" && next) {
        e.preventDefault();
        router.push(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev, next, router]);

  return (
    <div className="no-print mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-white px-3 py-2 text-[13px]">
      <Link href={list} className="inline-flex items-center gap-1 font-semibold text-accent">
        <List className="size-4" /> Back to list
      </Link>
      <span className="text-muted">
        Slip <b className="text-ink">{pos}</b> of {total}
      </span>
      <span className="ml-auto flex items-center gap-2">
        <span className="hidden text-[12px] text-muted sm:inline">Use ↑ ↓ keys</span>
        {prev ? (
          <Link href={prev} className="btn-secondary py-1" aria-label="Previous slip">
            <ChevronUp className="size-4" /> Previous
          </Link>
        ) : (
          <span className="btn-secondary pointer-events-none py-1 opacity-40">
            <ChevronUp className="size-4" /> Previous
          </span>
        )}
        {next ? (
          <Link href={next} className="btn-secondary py-1" aria-label="Next slip">
            Next <ChevronDown className="size-4" />
          </Link>
        ) : (
          <span className="btn-secondary pointer-events-none py-1 opacity-40">
            Next <ChevronDown className="size-4" />
          </span>
        )}
      </span>
    </div>
  );
}
