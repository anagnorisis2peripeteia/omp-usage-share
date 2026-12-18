import { expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { cacheState } from "../cache.ts";

const model = {
  ...getBundledModel("anthropic", "claude-3-5-sonnet-20241022"),
  provider: "test",
  id: "model",
  api: "anthropic-messages",
  promptCache: { short: 10 },
};
const base = {
  provider: model.provider,
  model: model.id,
  stopReason: "stop",
  usage: { input: 100, cacheRead: 100, cacheWrite: 0 },
};
const reply = {
  type: "message",
  message: { ...base, role: "assistant", timestamp: 1000 },
} as SessionEntry;
const refresh = (hit: boolean, cacheWrite = 0) =>
  ({
    ...base,
    type: "model_usage",
    usage: { ...base.usage, cacheWrite },
    cacheRefresh: { sentAt: 9000, hit },
  }) as SessionEntry;
const status = (branch: SessionEntry[], now: number) =>
  cacheState(branch, model, now, false, "short");

test("waits for actual expiry, including during a long tool call", () => {
  expect(status([reply], 10999)).toBe("warm");
  expect(status([reply], 11000)).toBe("cold");
});
test("the newest refresh hit or rewrite extends the clock, a miss ends it", () => {
  expect(status([reply, refresh(true)], 14000)).toBe("warm");
  expect(status([reply, refresh(true)], 19000)).toBe("cold");
  expect(status([reply, refresh(true), refresh(false)], 9500)).toBe("cold");
  expect(status([reply, refresh(false, 30)], 14000)).toBe("warm");
});
test("a rewrite invalidates an observed prefix, not an unobserved cache", () => {
  const compact = { type: "compaction" } as SessionEntry;
  expect(status([compact], 2000)).toBe("unknown");
  expect(status([reply, compact], 2000)).toBe("cold");
  expect(status([reply, { type: "reset_boundary" } as SessionEntry], 2000)).toBe("unknown");
});
