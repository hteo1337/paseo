import { describe, expect, test } from "vitest";
import { InflightBudget, inflightCeiling, type InflightTier } from "./inflight-budget.js";

function admitted(budget: InflightBudget, tier: InflightTier): number {
  let count = 0;
  while (budget.tryAcquire(tier)) count++;
  return count;
}

describe("InflightBudget tiers", () => {
  test("ordinary stops at cap, answer at cap + half, control at 2x cap", () => {
    expect(admitted(new InflightBudget(4), "ordinary")).toBe(4);
    expect(admitted(new InflightBudget(4), "answer")).toBe(6);
    expect(admitted(new InflightBudget(4), "control")).toBe(8);
  });

  test("answers never reach the control ceiling", () => {
    for (let cap = 1; cap <= 10; cap++) {
      expect(inflightCeiling(cap, "answer")).toBeLessThan(inflightCeiling(cap, "control"));
    }
  });
});
