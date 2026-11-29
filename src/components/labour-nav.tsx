import Link from "next/link";
import clsx from "clsx";

const TABS = [
  { key: "register", label: "Daily register", href: "/labour" },
  { key: "gangs", label: "Gangs & payments", href: "/labour/gangs" },
  { key: "rates", label: "Rate card", href: "/labour/rates" },
];

export function LabourNav({ active }: { active: string }) {
  return (
    <nav aria-label="Labour" className="-mx-4 mb-5 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <div className="flex w-max gap-1.5">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={t.href}
            aria-current={t.key === active ? "page" : undefined}
            className={clsx(
              "rounded-md border px-3 py-1.5 text-[13px] font-semibold whitespace-nowrap",
              t.key === active ? "border-[#1f6b32] bg-[#1f6b32] text-white" : "border-line bg-white text-ink hover:border-[#c08a24] hover:text-[#7b5e2a]",
            )}
          >
            {t.label}
          </Link>
        ))}
      </div>
    </nav>
  );
}

export const inr = (n: number | string | null | undefined) =>
  `₹${Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
