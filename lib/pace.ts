export const MAX_PACE_PROVIDERS = 16;
export const MAX_PACE_SNAPSHOT_AGE_MINUTES = 24 * 60;

/** Usage observation and reset timestamps are in epoch milliseconds. */
export type PaceSnapshot = {
  observedAt: number | null;
  windows: readonly { kind: string; usedPercent: number; resetsAt: number | null }[];
};

export type PaceDecision = {
  selectedProvider: string;
  reason: "within-pace" | "comfortably-under-pace" | "all-over-pace" | "unknown-pace" | "usage-unavailable" | "no-candidate";
  candidates: { providerId: string; vetoed: boolean; windows: { kind: string; delta: number | null }[] }[];
};

type PaceOptions = { overPaceMargin: number; underPaceMargin: number; maxSnapshotAgeMinutes: number };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WINDOW_DURATION = new Map([
  ["five-hour", 5 * HOUR],
  ["weekly", 7 * 24 * HOUR],
]);

// Allow roundoff from the elapsed percentage and its subtraction at a margin.
const MARGIN_EPSILON = 2 * 100 * Number.EPSILON;

function windowDelta(window: PaceSnapshot["windows"][number], observedAt: number | null, now: number): number | null {
  const duration = WINDOW_DURATION.get(window.kind);
  const { resetsAt, usedPercent } = window;
  if (observedAt === null || duration === undefined || resetsAt === null || resetsAt <= now ||
      !Number.isFinite(resetsAt) || !Number.isFinite(usedPercent) || usedPercent < 0) return null;

  const elapsed = observedAt - (resetsAt - duration);
  if (elapsed < 0) return null;
  return usedPercent - elapsed * 100 / duration;
}

export function selectPace(
  candidates: readonly { providerId: string; snapshot: PaceSnapshot }[],
  options: PaceOptions,
  now: number,
): PaceDecision {
  const assessed = candidates.map(({ providerId, snapshot }) => {
    const observedAt = snapshot.observedAt;
    const fresh = observedAt !== null && Number.isFinite(observedAt) &&
      observedAt <= now && now - observedAt <= options.maxSnapshotAgeMinutes * MINUTE;
    const windows = snapshot.windows.map((window) => ({
      kind: window.kind,
      delta: windowDelta(window, fresh ? observedAt : null, now),
    }));
    const worstDelta = windows.reduce<number | null>((worst, { delta }) => {
      if (delta === null) return worst;
      return worst === null ? delta : Math.max(worst, delta);
    }, null);
    const vetoed = worstDelta !== null && worstDelta - options.overPaceMargin > MARGIN_EPSILON;
    return { providerId, windows, vetoed, worstDelta };
  });
  const evidence = assessed.map(({ providerId, windows, vetoed }) => ({ providerId, windows, vetoed }));
  const eligible = assessed.filter(({ vetoed }) => !vetoed);
  const under = eligible.find(({ worstDelta }) =>
    worstDelta !== null && worstDelta + options.underPaceMargin <= MARGIN_EPSILON,
  );
  if (under) return { selectedProvider: under.providerId, reason: "comfortably-under-pace", candidates: evidence };

  const first = eligible[0];
  if (first) {
    const reason = first.worstDelta === null ? "unknown-pace" : "within-pace";
    return { selectedProvider: first.providerId, reason, candidates: evidence };
  }
  if (assessed[0]) return { selectedProvider: assessed[0].providerId, reason: "all-over-pace", candidates: evidence };
  return { selectedProvider: "", reason: "no-candidate", candidates: evidence };
}

const REASON_DESCRIPTION: Record<PaceDecision["reason"], string> = {
  "within-pace": "within pace",
  "comfortably-under-pace": "comfortably under pace",
  "all-over-pace": "all candidates over pace",
  "unknown-pace": "pace unknown",
  "usage-unavailable": "usage unavailable",
  "no-candidate": "no candidate",
};

export function describePace(decision: PaceDecision): string {
  const reason = REASON_DESCRIPTION[decision.reason];
  const selectedIndex = decision.candidates.findIndex(({ providerId }) => providerId === decision.selectedProvider);
  if (selectedIndex <= 0) return reason;

  const skipped = decision.candidates.slice(0, selectedIndex).find(({ vetoed }) => vetoed);
  if (!skipped) return reason;

  let worst: { kind: string; delta: number } | undefined;
  for (const { kind, delta } of skipped.windows) {
    if (delta !== null && delta > (worst?.delta ?? 0)) worst = { kind, delta };
  }
  if (!worst) return reason;
  const delta = Number(worst.delta.toFixed(1));
  const amount = delta > 0 ? `${delta} pp` : "<0.1 pp";
  return `${reason} · ${skipped.providerId} ${amount} over pace on its ${worst.kind} window`;
}
