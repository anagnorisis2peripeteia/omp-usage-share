import { expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { choose } from "../index.ts";

const model = getBundledModel("openai", "gpt-4o");
const a = { model, pct: 60 },
  b = { model, pct: 70 },
  c = { model, pct: 35 };
const pool = [a, b, c];
const read = async (m: typeof a) => ({
  spent: false,
  surplus: m === a ? -0.1 : m === b ? 0.05 : 0.2,
});

test("a new or cold session chooses the largest surplus, not the next entry or largest share", async () => {
  expect(await choose(pool, undefined, false, read)).toBe(c);
  expect(await choose(pool, a, true, read)).toBe(c);
});

test("warm or unconfirmed cache only checks the current provider", async () => {
  const checked: number[] = [];
  expect(
    await choose(pool, a, false, async (m) => {
      checked.push(m.pct);
      return read(m);
    }),
  ).toBe(a);
  expect(checked).toEqual([60]);
});

test("a cold cache does not displace the incumbent on a tie or an unknown clock", async () => {
  expect(await choose(pool, b, true, async () => ({ spent: false, surplus: -0.2 }))).toBe(b);
  expect(await choose(pool, b, true, async (m) => (m === b ? { spent: false } : read(m)))).toBe(b);
});

test("hard caps override cache affinity; exhausting every plan returns control to fallback", async () => {
  expect(await choose(pool, c, false, async (m) => (m === c ? { spent: true } : read(m)))).toBe(b);
  expect(await choose(pool, c, false, async () => ({ spent: true }))).toBeUndefined();
});
