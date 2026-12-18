import { join } from "node:path";
import {
  isUsageLimitOutcome,
  streamSimple,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { bareModelId } from "@oh-my-pi/pi-catalog/identity";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderModelConfig,
} from "@oh-my-pi/pi-coding-agent";
import { cacheState } from "./cache.ts";
import { measure } from "./quota.ts";

const provider = "usage-share";
type Shares = Record<string, number>;
type Member = { model: Model; pct: number };
type Budget = { spent: boolean; surplus?: number };

function describe(id: string, shares: Shares, pi: ExtensionAPI): ProviderModelConfig {
  if (!/^[\w.-]+$/.test(id) || !shares || Object.keys(shares).length < 2)
    throw new Error(`Invalid usage-share group: ${id}`);
  let reference: Model | undefined;
  for (const [alias, pct] of Object.entries(shares)) {
    if (!/^@[\w.-]+$/.test(alias) || !Number.isFinite(pct) || pct <= 0 || pct > 100) {
      throw new Error(`${id}: expected @alias and a share in (0, 100], got ${alias}: ${pct}`);
    }
    // The picker is built before session_start. Never copy the member's transport or auth.
    const spec = pi.pi.settings.getModelRole(alias.slice(1));
    if (!reference && spec?.includes("/")) {
      const slash = spec.indexOf("/");
      reference = getBundledModel(spec.slice(0, slash), spec.slice(slash + 1));
    }
  }
  return {
    id,
    name: id,
    reasoning: reference?.reasoning,
    thinking: reference?.thinking,
    input: reference?.input ?? ["text"],
    contextWindow: reference?.contextWindow ?? 32768,
    maxTokens: reference?.maxTokens ?? 4096,
    cost: reference?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function members(ctx: ExtensionContext, shares: Shares): Member[] {
  const resolved: Member[] = [];
  for (const [alias, pct] of Object.entries(shares)) {
    const model = ctx.models.resolve(alias);
    if (!model) continue;
    const key = (m: Model) => bareModelId(m.identity.logicalId ?? m.id).toLowerCase();
    if (
      model.provider === provider ||
      resolved.some((m) => m.model.provider === model.provider || key(m.model) !== key(model))
    ) {
      throw new Error(`${alias}: a pool needs the same model on distinct physical providers`);
    }
    resolved.push({ model, pct });
  }
  if (!resolved.length)
    throw new Error(`No authenticated model for ${Object.keys(shares).join(", ")}`);
  return resolved;
}

/** Keep the incumbent on ties. Missing clocks do not count as zero usage. */
export async function choose(
  candidates: Member[],
  current: Member | undefined,
  cold: boolean,
  read: (member: Member) => Promise<Budget>,
): Promise<Member | undefined> {
  const active = current && (await read(current));
  if (current && active && !active.spent && (!cold || active.surplus === undefined)) return current;
  let best = active?.spent ? undefined : current;
  let surplus = best && active?.surplus;
  const budgets = await Promise.all(
    candidates.map((member) => (member === current ? active : read(member))),
  );
  for (const [i, budget] of budgets.entries()) {
    if (!budget || budget.spent) continue;
    if (
      !best ||
      (budget.surplus !== undefined && (surplus === undefined || budget.surplus > surplus))
    ) {
      best = candidates[i];
      surplus = budget.surplus;
    }
  }
  return best;
}

async function dispatch(
  ctx: ExtensionContext,
  shares: Shares,
  context: Context,
  options: SimpleStreamOptions,
  out: AssistantMessageEventStream,
) {
  const registry = ctx.modelRegistry;
  const pool = members(ctx, shares);
  const branch = ctx.sessionManager.getBranch();
  const now = Date.now();
  let current: Member | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "reset_boundary") break;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const reply = entry.message;
    if (reply.stopReason === "error" || reply.stopReason === "aborted") continue;
    current = pool.find((m) => m.model.provider === reply.provider && m.model.id === reply.model);
    if (current) break;
  }
  const cold =
    current !== undefined &&
    cacheState(
      branch,
      current.model,
      now,
      registry.isUsingOAuth(current.model),
      options.cacheRetention,
    ) === "cold";
  const budgets = new Map<Member, Budget>();
  async function read(member: Member): Promise<Budget> {
    const cached = budgets.get(member);
    if (cached) return cached;
    const { model, pct } = member;
    const reports = await registry.authStorage.usage.reports({
      provider: model.provider,
      baseUrlResolver: () => model.baseUrl,
      signal: options.signal,
    });
    // A stock resolver can rotate credentials internally. Never send it to a pool with a known capped account.
    const result: Budget = { spent: false };
    for (const report of reports ?? []) {
      const { spent, surplus } = measure(report, model, pct, now);
      if (spent) result.spent = true;
      if (surplus !== undefined) result.surplus = Math.min(result.surplus ?? Infinity, surplus);
    }
    budgets.set(member, result);
    return result;
  }
  while (pool.length) {
    const selected = await choose(pool, current, cold, read);
    options.signal?.throwIfAborted();
    if (!selected)
      throw new ProviderHttpError("Usage limit reached: all configured shares are exhausted", 429);
    const { model } = selected;
    const sessionId = ctx.sessionManager.getSessionId();
    const inner = streamSimple(model, context, {
      ...options,
      apiKey: registry.resolver(model, sessionId),
      headers: undefined,
      oauthIdentity: undefined,
      credentialId: undefined,
      onResponse(response, actual, signal) {
        registry.authStorage.usage.ingestHeaders(model.provider, response.headers, {
          sessionId,
          baseUrl: model.baseUrl,
          responseStatus: response.status,
        });
        return options.onResponse?.(response, actual ?? model, signal);
      },
    });
    out.forwardLocalWorkFrom(inner);
    // Only a quota refusal before the first output is safe to replay on another plan.
    let start;
    let emitted = false;
    for await (const event of inner) {
      if (event.type === "start") {
        start = event;
        continue;
      }
      if (
        !emitted &&
        pool.length > 1 &&
        event.type === "error" &&
        event.error.stopReason === "error" &&
        isUsageLimitOutcome(event.error.errorStatus, event.error.errorMessage)
      )
        break;
      if (start) {
        out.push(start);
        start = undefined;
      }
      out.push(event);
      emitted = true;
    }
    if (emitted) {
      out.end(await inner.result());
      return;
    }
    pool.splice(pool.indexOf(selected), 1);
    current = undefined;
  }
}

export default async function usageShare(pi: ExtensionAPI) {
  const file = Bun.file(join(pi.pi.getAgentDir(), "usage-share.json"));
  if (!(await file.exists())) return;
  const groups: Record<string, Shares> = await file.json();
  const models = Object.entries(groups).map(([id, shares]) => describe(id, shares, pi));
  if (!models.length) return;
  let session: ExtensionContext | undefined;
  pi.on("session_start", (_event, ctx) => {
    session = ctx;
  });
  pi.on("session_switch", (_event, ctx) => {
    session = ctx;
  });
  pi.on("before_agent_start", (_event, ctx) => {
    session = ctx;
  });
  pi.registerProvider(provider, {
    api: "omp-usage-share",
    baseUrl: "https://usage-share.invalid",
    apiKey: pi.pi.kNoAuth,
    models,
    streamSimple(model, context, options = {}) {
      if (!session) throw new Error("usage-share needs a running omp session");
      const out = new AssistantMessageEventStream();
      void dispatch(session, groups[model.id], context, options, out).catch((error) =>
        out.fail(error),
      );
      return out;
    },
  });
}
