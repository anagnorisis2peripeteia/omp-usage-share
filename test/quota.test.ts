import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { measure } from "../quota.ts";

const model = { provider: "provider", id: "model-a" } as Model;
const now = 1_000_000;

function limit(overrides: Partial<UsageLimit> = {}): UsageLimit {
  return {
    id: "quota",
    label: "Quota",
    scope: { provider: model.provider },
    amount: { unit: "percent", usedFraction: 0.2 },
    ...overrides,
  };
}

function report(...limits: UsageLimit[]): UsageReport {
  return { provider: model.provider, fetchedAt: now, limits };
}

describe("measure", () => {
  test("detects the configured share threshold without a clock", () => {
    expect(measure(report(limit()), model, 25, now)).toEqual({ spent: false });
    expect(measure(report(limit()), model, 20, now)).toEqual({ spent: true });
    expect(
      measure(report(limit({ amount: { unit: "requests", remaining: 0 } })), model, 100, now),
    ).toEqual({ spent: true });
    expect(
      measure(
        report(limit({ amount: { unit: "percent", remainingFraction: 0.8 } })),
        model,
        20,
        now,
      ),
    ).toEqual({ spent: true });
    expect(
      measure(report(limit({ amount: { unit: "requests", used: 6, limit: 10 } })), model, 50, now),
    ).toEqual({ spent: true });
    expect(
      measure(report(limit({ status: "exhausted", amount: { unit: "unknown" } })), model, 90, now),
    ).toEqual({ spent: true });
  });

  test("does not score missing, unknown, or regenerating windows", () => {
    const noClock = limit({ amount: { unit: "percent", used: 10 } });
    const unknown = limit({ status: "unknown", amount: { unit: "percent", usedFraction: 1 } });
    const unmeasured = limit({
      amount: { unit: "unknown" },
      window: { id: "day", label: "Day", durationMs: 100, resetsAt: now + 50 },
    });
    const regen = limit({
      window: {
        id: "regen",
        label: "Regen",
        durationMs: 100,
        resetsAt: now + 50,
        resetLabel: "regen",
      },
    });
    expect(measure(undefined, model, 50, now)).toEqual({ spent: false });
    expect(measure(report(noClock, unknown, unmeasured, regen), model, 50, now)).toEqual({
      spent: false,
    });
    expect(
      measure(
        report(limit({ ...regen, amount: { unit: "percent", usedFraction: 0.6 } })),
        model,
        50,
        now,
      ),
    ).toEqual({ spent: true });
  });

  test("uses the tightest measured daily or monthly pacing margin", () => {
    const daily = limit({
      id: "daily",
      window: { id: "day", label: "Day", durationMs: 100, resetsAt: now + 25 },
      amount: { unit: "percent", usedFraction: 0.2 },
    });
    const monthly = limit({
      id: "monthly",
      window: { id: "month", label: "Month", durationMs: 1000, resetsAt: now + 500 },
      amount: { unit: "percent", usedFraction: 0.2 },
    });
    const result = measure(report(daily, monthly), model, 50, now);
    expect(result.spent).toBe(false);
    expect(result.surplus).toBeCloseTo(0.1);
    expect(measure(report(daily), model, 50, now).surplus).toBeCloseTo(0.35);
  });

  test("filters other providers, other models and expired windows", () => {
    const otherModel = limit({
      scope: { provider: model.provider, modelId: "model-b" },
      status: "exhausted",
    });
    const otherProvider = limit({ scope: { provider: "other" }, status: "exhausted" });
    const expired = limit({
      status: "exhausted",
      window: { id: "day", label: "Day", durationMs: 100, resetsAt: now },
    });
    const matching = limit({
      scope: { provider: model.provider, modelId: model.id },
      amount: { unit: "percent", usedFraction: 0.4 },
    });
    expect(measure(report(otherModel, otherProvider, expired), model, 50, now)).toEqual({
      spent: false,
    });
    expect(measure(report(otherModel, matching), model, 40, now)).toEqual({ spent: true });
    expect(measure({ ...report(matching), provider: "other" }, model, 40, now)).toEqual({
      spent: false,
    });
  });

  test("does not invent elapsed time beyond a window's start", () => {
    const future = limit({
      window: { id: "day", label: "Day", durationMs: 100, resetsAt: now + 200 },
      amount: { unit: "percent", usedFraction: 0.1 },
    });
    expect(measure(report(future), model, 50, now).surplus).toBeCloseTo(-0.2);
  });
});
