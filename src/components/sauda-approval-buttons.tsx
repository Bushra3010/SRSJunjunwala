import { approveSauda, returnSauda } from "@/lib/sauda-approval-actions";

/** Approve the PO / SO on a truck, or send it back with a reason. Once approved, it can only be sent back (until QC starts). */
export function SaudaApprovalButtons({ ticketId, lineId, rst, back, approved = false }: { ticketId: string; lineId: string; rst: number; back: string; approved?: boolean }) {
  const hidden = (
    <>
      <input type="hidden" name="ticket_id" value={ticketId} />
      <input type="hidden" name="line_id" value={lineId} />
      <input type="hidden" name="rst" value={rst} />
      <input type="hidden" name="back" value={back} />
    </>
  );
  return (
    <div className="flex flex-wrap items-start gap-2">
      {!approved && (
        <form action={approveSauda}>
          {hidden}
          <button className="btn-primary">Approve</button>
        </form>
      )}
      <details>
        <summary className="btn-secondary cursor-pointer list-none">Send back</summary>
        <form action={returnSauda} className="mt-2 flex flex-wrap gap-2">
          {hidden}
          <input name="reason" className="input w-56" placeholder="What is wrong? (required)" aria-label="Reason" required />
          <button className="btn-danger">Send back</button>
        </form>
      </details>
    </div>
  );
}
