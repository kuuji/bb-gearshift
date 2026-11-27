import { describe, expect, it } from "vitest";
import { describePace, selectPace, type PaceSnapshot } from "./pace";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 10, 26, 23, 30);
const OPTIONS = { overPaceMargin: 10, underPaceMargin: 15, maxSnapshotAgeMinutes: 5 };
const DURATIONS = { "five-hour": 5 * HOUR, weekly: 7 * 24 * HOUR };

function windowAt(kind: keyof typeof DURATIONS, usedPercent: number, elapsedPercent: number, observedAt = NOW) {
  return { kind, usedPercent, resetsAt: observedAt + DURATIONS[kind] * (100 - elapsedPercent) / 100 };
}

function candidate(providerId: string, windows: PaceSnapshot["windows"], observedAt: number | null = NOW) {
  return { providerId, snapshot: { observedAt, windows } };
}

describe("selectPace", () => {
  it("vetoes 80% usage at 30% elapsed and prefers 80% usage at 95% elapsed", () => {
    const decision = selectPace([
      candidate("favorite", [windowAt("five-hour", 80, 30)]),
      candidate("alternate", [windowAt("weekly", 80, 95)]),
    ], OPTIONS, NOW);

    expect(decision).toEqual({
      selectedProvider: "alternate",
      reason: "comfortably-under-pace",
      candidates: [
        { providerId: "favorite", vetoed: true, windows: [{ kind: "five-hour", delta: 50 }] },
        { providerId: "alternate", vetoed: false, windows: [{ kind: "weekly", delta: -15 }] },
      ],
    });
  });

  it("uses the observation time and includes the exact age and over-pace boundaries", () => {
    const observedAt = NOW - OPTIONS.maxSnapshotAgeMinutes * MINUTE;
    const decision = selectPace([
      candidate("favorite", [windowAt("five-hour", 40, 30, observedAt)], observedAt),
      candidate("alternate", [windowAt("weekly", 20, 30)]),
    ], OPTIONS, NOW);

    expect(decision).toMatchObject({ selectedProvider: "favorite", reason: "within-pace" });
    expect(decision.candidates[0].windows[0].delta).toBe(10);
  });

  it("prefers comfortably under pace and breaks ties in candidate order", () => {
    const decision = selectPace([
      candidate("favorite", [windowAt("weekly", 15, 29)]),
      candidate("first-under", [windowAt("weekly", 5, 20), windowAt("five-hour", 30, 80)]),
      candidate("second-under", [windowAt("weekly", 0, 90)]),
    ], OPTIONS, NOW);

    expect(decision).toMatchObject({ selectedProvider: "first-under", reason: "comfortably-under-pace" });
  });

  it("treats decimal margin endpoints as inclusive despite floating-point rounding", () => {
    const options = { ...OPTIONS, overPaceMargin: 0.7, underPaceMargin: 0.1 };
    const overBoundary = candidate("over-boundary", [windowAt("five-hour", 0.8, 0.1)]);
    const underBoundary = candidate("under-boundary", [windowAt("weekly", 0.6, 0.7)]);
    const above = candidate("above", [windowAt("five-hour", 0.800000001, 0.1)]);

    expect(selectPace([overBoundary], options, NOW).reason).toBe("within-pace");
    expect(selectPace([overBoundary, underBoundary], options, NOW)).toMatchObject({
      selectedProvider: "under-boundary", reason: "comfortably-under-pace",
    });
    expect(selectPace([above], options, NOW).reason).toBe("all-over-pace");
  });

  it("uses the worst window, including scoped weekly windows", () => {
    const decision = selectPace([
      candidate("favorite", [windowAt("weekly", 5, 50), windowAt("weekly", 61, 50)]),
      candidate("alternate", [windowAt("five-hour", 30, 20)]),
    ], OPTIONS, NOW);

    expect(decision).toMatchObject({ selectedProvider: "alternate", reason: "within-pace" });
    expect(decision.candidates[0].windows.map(({ delta }) => delta)).toEqual([-45, 11]);
  });

  it("uses the first candidate when all candidates are vetoed", () => {
    const decision = selectPace([
      candidate("favorite", [windowAt("weekly", 90, 20)]),
      candidate("alternate", [windowAt("five-hour", 35, 20)]),
    ], OPTIONS, NOW);

    expect(decision).toMatchObject({ selectedProvider: "favorite", reason: "all-over-pace" });
  });

  it("keeps absent evidence unknown and uses the first candidate when all are unknown", () => {
    const decision = selectPace([
      candidate("favorite", []),
      candidate("alternate", [
        { kind: "five-hour", usedPercent: 0, resetsAt: null },
        { kind: "daily", usedPercent: 90, resetsAt: NOW + HOUR },
      ]),
    ], OPTIONS, NOW);

    expect(decision).toEqual({
      selectedProvider: "favorite",
      reason: "unknown-pace",
      candidates: [
        { providerId: "favorite", vetoed: false, windows: [] },
        { providerId: "alternate", vetoed: false, windows: [{ kind: "five-hour", delta: null }, { kind: "daily", delta: null }] },
      ],
    });
  });

  it("keeps unknown and within-margin candidates in preference order", () => {
    const over = candidate("over", [windowAt("weekly", 70, 30)]);
    const unknown = candidate("unknown", []);
    const within = candidate("within", [windowAt("weekly", 35, 30)]);

    expect(selectPace([over, unknown, within], OPTIONS, NOW)).toMatchObject({
      selectedProvider: "unknown", reason: "unknown-pace",
    });
    expect(selectPace([over, within, unknown], OPTIONS, NOW)).toMatchObject({
      selectedProvider: "within", reason: "within-pace",
    });
  });

  it("uses a known window alongside missing resets and absent window kinds", () => {
    const decision = selectPace([
      candidate("favorite", [windowAt("weekly", 10, 50), { kind: "five-hour", usedPercent: 0, resetsAt: null }]),
      candidate("alternate", [windowAt("weekly", 30, 30)]),
    ], OPTIONS, NOW);

    expect(decision).toMatchObject({ selectedProvider: "favorite", reason: "comfortably-under-pace" });
    expect(decision.candidates[0].windows.map(({ delta }) => delta)).toEqual([-40, null]);
  });

  it.each([
    ["missing observation", null, NOW + HOUR],
    ["future observation", NOW + 1, NOW + HOUR],
    ["stale observation", NOW - OPTIONS.maxSnapshotAgeMinutes * MINUTE - 1, NOW + HOUR],
    ["reset at selection time", NOW - MINUTE, NOW],
    ["reset before selection time", NOW - MINUTE, NOW - 1],
    ["observation before window start", NOW - MINUTE, NOW + DURATIONS["five-hour"]],
  ] as const)("reports unknown pace for %s", (_, observedAt, resetsAt) => {
    const decision = selectPace([
      candidate("favorite", [{ kind: "five-hour", usedPercent: 80, resetsAt }], observedAt),
    ], OPTIONS, NOW);

    expect(decision.reason).toBe("unknown-pace");
    expect(decision.candidates[0].windows[0].delta).toBeNull();
  });

  it("reports an empty candidate list", () => {
    expect(selectPace([], OPTIONS, NOW)).toEqual({ selectedProvider: "", reason: "no-candidate", candidates: [] });
  });
});

describe("describePace", () => {
  it("explains a vetoed earlier preference using its worst window", () => {
    const decision = selectPace([
      candidate("favorite", [windowAt("weekly", 80, 50), windowAt("five-hour", 80, 30)]),
      candidate("alternate", [windowAt("weekly", 30, 30)]),
    ], OPTIONS, NOW);
    expect(describePace(decision)).toBe("within pace · favorite 50 pp over pace on its five-hour window");
  });

  it("describes the reason without including provider details", () => {
    expect(describePace({ selectedProvider: "favorite", reason: "usage-unavailable", candidates: [] }))
      .toBe("usage unavailable");
  });
});
