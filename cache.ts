import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import {
  observedPromptCacheTier,
  promptCacheTtlMs,
  promptTokensOf,
  resolvePromptCacheTier,
} from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { promptCacheStatus } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-status";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

// The extension API exposes the transcript, not the live warmer. Use the host's inferred-entry calculation.
export function cacheState(
  branch: readonly SessionEntry[],
  model: Model,
  nowMs: number,
  isOAuth: boolean,
  cacheRetention?: SimpleStreamOptions["cacheRetention"],
): "warm" | "cold" | "unknown" {
  let compacted = false;
  let refresh: { sentAt: number; cached: boolean } | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "reset_boundary") break;
    if (entry.type === "compaction") compacted = true;
    if (
      entry.type === "model_usage" &&
      entry.cacheRefresh &&
      entry.provider === model.provider &&
      entry.model === model.id
    ) {
      refresh ??= {
        sentAt: entry.cacheRefresh.sentAt,
        cached: entry.cacheRefresh.hit || entry.usage.cacheWrite > 0,
      };
    }
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const reply = entry.message;
    if (
      reply.provider !== model.provider ||
      reply.model !== model.id ||
      reply.stopReason === "error" ||
      reply.stopReason === "aborted"
    )
      continue;
    if (reply.usage.cacheRead + reply.usage.cacheWrite <= 0) return "unknown";
    const requested = resolvePromptCacheTier(model, { cacheRetention }, isOAuth);
    const tier =
      observedPromptCacheTier(reply.usage) ??
      requested ??
      resolvePromptCacheTier(model, undefined, isOAuth);
    if (!tier) return "unknown";
    return promptCacheStatus(
      {
        model,
        tier,
        inferred: true,
        promptTokens: promptTokensOf(reply.usage),
        ttlMs: promptCacheTtlMs(model, tier),
        touchedAt: Math.max(reply.timestamp, refresh?.cached ? refresh.sentAt : 0),
        refreshMissed: refresh?.cached === false,
        change:
          requested !== tier
            ? { kind: "retention" }
            : compacted
              ? { kind: "compaction" }
              : undefined,
      },
      { nowMs, nextTokens: 0 },
    ).state;
  }
  return "unknown";
}
