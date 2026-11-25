import { Badge } from "@/components/ui";

/** A machine counts as connected when it has sent anything in the last 10 minutes. */
export const CONNECTED_WINDOW_MS = 10 * 60_000;

export type MachineState = "connected" | "idle" | "never" | "revoked";

type Device = { active: boolean; last_seen_at: string | null };

/**
 * Latest time the ERP heard from a machine. `last_seen_at` is written at most once a minute,
 * so a newer live-weight reading is used when there is one.
 */
export function lastHeard(device: Device, liveReceivedAt?: string | null): string | null {
  const times = [device.last_seen_at, liveReceivedAt].filter((t): t is string => !!t);
  if (!times.length) return null;
  return times.reduce((a, b) => (new Date(a) > new Date(b) ? a : b));
}

export function machineState(device: Device, heard: string | null, now = Date.now()): MachineState {
  if (!device.active) return "revoked";
  if (!heard) return "never";
  return now - new Date(heard).getTime() <= CONNECTED_WINDOW_MS ? "connected" : "idle";
}

/** "3 min ago", "2 h ago", "4 days ago". */
export function ago(iso: string, now = Date.now()) {
  const min = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

const LABEL: Record<MachineState, { text: string; tone: "green" | "amber" | "slate"; dot: string }> = {
  connected: { text: "Connected", tone: "green", dot: "bg-white" },
  idle: { text: "No data now", tone: "amber", dot: "bg-[#1b2a1f]" },
  never: { text: "Not connected yet", tone: "slate", dot: "bg-[#9aa3af]" },
  revoked: { text: "Key revoked", tone: "slate", dot: "bg-[#9aa3af]" },
};

export function MachineStatusBadge({ state }: { state: MachineState }) {
  const l = LABEL[state];
  return (
    <Badge tone={l.tone}>
      <span className={`inline-block size-1.5 rounded-full ${l.dot}`} aria-hidden />
      {l.text}
    </Badge>
  );
}

/** One-line explanation shown under the badge. */
export function machineHint(state: MachineState, heard: string | null) {
  if (state === "never") return "No data received with this key yet";
  if (state === "revoked") return heard ? `Last data ${ago(heard)}` : "Never sent data";
  return `Last data ${ago(heard!)}`;
}
