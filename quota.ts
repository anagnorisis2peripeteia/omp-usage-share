import type { Model } from "@oh-my-pi/pi-ai";
import { isUsageLimitExhausted, reserveUsageLimits } from "@oh-my-pi/pi-ai/auth/usage-report";
import { resolveUsedFraction, type UsageReport } from "@oh-my-pi/pi-ai/usage";

/** Measure the applicable quota without inventing usage or reset clocks. */
export function measure(
  report: UsageReport | undefined,
  model: Model,
  sharePct: number,
  nowMs: number,
): { spent: boolean; surplus?: number } {
  if (!report || report.provider !== model.provider) return { spent: false };

  const share = sharePct / 100;
  let spent = false;
  let surplus: number | undefined;
  for (const limit of reserveUsageLimits(undefined, report, { modelId: model.id })) {
    if (limit.scope.provider !== model.provider || limit.status === "unknown") continue;
    const window = limit.window;
    const reset = window?.resetsAt;
    if (reset !== undefined && Number.isFinite(reset) && reset <= nowMs) continue;

    const used = resolveUsedFraction(limit);
    const measured = used !== undefined && Number.isFinite(used) && used >= 0;
    if (isUsageLimitExhausted(limit) || (measured && used >= share)) spent = true;

    const duration = window?.durationMs;
    if (
      !measured ||
      share <= 0 ||
      !Number.isFinite(share) ||
      reset === undefined ||
      !Number.isFinite(reset) ||
      reset <= nowMs ||
      duration === undefined ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      (window?.resetLabel !== undefined && window.resetLabel !== "resets")
    )
      continue;

    const elapsed = 1 - Math.min(reset - nowMs, duration) / duration;
    const margin = elapsed - used / share;
    surplus = surplus === undefined ? margin : Math.min(surplus, margin);
  }
  return surplus === undefined ? { spent } : { spent, surplus };
}
