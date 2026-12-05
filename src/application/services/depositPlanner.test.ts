import { describe, expect, it } from "vitest";
import { defaultTargets, fillGaps, fixedSplit, planDeposit } from "./depositPlanner";

const prices = { A: 100, B: 50, C: 10 };

describe("fillGaps", () => {
  it("never allocates to an overweight name and spends exactly the cash", () => {
    const out = fillGaps(1000, { A: 5000, B: 1000, C: 0 }, { A: 0.4, B: 0.3, C: 0.3 }, ["A", "B", "C"]);
    expect(out.A).toBe(0);
    expect(out.B + out.C).toBeCloseTo(1000, 6);
  });
  it("brings underweight names to the same level", () => {
    const out = fillGaps(1000, { A: 0, B: 0 }, { A: 0.5, B: 0.5 }, ["A", "B"]);
    expect(out.A).toBeCloseTo(500, 6);
    expect(out.B).toBeCloseTo(500, 6);
  });
  it("ignores names without a target", () => {
    const out = fillGaps(100, { A: 0, X: 0 }, { A: 1, X: 0 }, ["A", "X"]);
    expect(out.X).toBeUndefined();
    expect(out.A).toBeCloseTo(100, 6);
  });
});

describe("fixedSplit", () => {
  it("splits evenly while both have room", () => {
    const out = fixedSplit(1000, { A: 0, B: 0 }, { A: 0.5, B: 0.5 }, { A: 0.5, B: 0.5 }, ["A", "B"], 1000);
    expect(out.A).toBeCloseTo(500, 6);
    expect(out.B).toBeCloseTo(500, 6);
  });
  it("moves the excess of a capped name to the other", () => {
    const out = fixedSplit(1000, { A: 450, B: 0 }, { A: 0.5, B: 0.5 }, { A: 0.5, B: 0.5 }, ["A", "B"], 1450);
    expect(out.A).toBeCloseTo(275, 6);
    expect(out.B).toBeCloseTo(725, 6);
  });
});

describe("planDeposit", () => {
  const holdings = [
    { ticker: "A", shares: 50, value: 5000 },
    { ticker: "B", shares: 20, value: 1000 },
  ];
  const targets = { A: 0.4, B: 0.3, C: 0.3 };

  it("buys whole shares only, never sells, and never overspends", () => {
    const plan = planDeposit({ deposit: 2000, holdings, prices, targets, feeRate: 0.002 });
    expect(plan.committed).toBeLessThanOrEqual(2000 + 1e-6);
    expect(plan.leftover).toBeGreaterThanOrEqual(-1e-6);
    for (const r of plan.rows) {
      expect(Number.isInteger(r.sharesNow)).toBe(true);
      expect(Number.isInteger(r.sharesLimit)).toBe(true);
      expect(r.sharesNow).toBeGreaterThanOrEqual(0);
    }
    expect(plan.rows.find((r) => r.ticker === "A")!.sharesNow).toBe(0);
  });

  it("splits each purchase into a market tranche and a lower limit tranche", () => {
    const plan = planDeposit({ deposit: 3000, holdings, prices, targets, firstTranche: 0.5, dipPct: 0.05 });
    const c = plan.rows.find((r) => r.ticker === "C")!;
    expect(c.sharesNow + c.sharesLimit).toBeGreaterThan(1);
    expect(c.limitPrice).toBeCloseTo(9.5, 6);
    expect(c.sharesNow).toBeGreaterThanOrEqual(c.sharesLimit);
  });

  it("leaves leftover below the cheapest useful share", () => {
    const plan = planDeposit({ deposit: 1234.5, holdings, prices, targets });
    expect(plan.leftover).toBeLessThan(100);
  });

  it("flags a target ticker with no price instead of guessing one", () => {
    const plan = planDeposit({ deposit: 1000, holdings, prices: { A: 100, B: 50 }, targets });
    expect(plan.warnings.some((w) => w.code === "no-price" && w.tickers?.includes("C"))).toBe(true);
    expect(plan.rows.find((r) => r.ticker === "C")!.sharesNow).toBe(0);
  });

  it("respects an on-hold name", () => {
    const plan = planDeposit({ deposit: 3000, holdings, prices, targets, eligible: ["B"] });
    expect(plan.rows.find((r) => r.ticker === "C")!.sharesNow).toBe(0);
    expect(plan.rows.find((r) => r.ticker === "C")!.note).toBe("on-hold");
    expect(plan.rows.find((r) => r.ticker === "B")!.sharesNow).toBeGreaterThan(0);
  });

  it("warns when targets do not add to 100%", () => {
    const plan = planDeposit({ deposit: 100, holdings, prices, targets: { A: 0.5, B: 0.2, C: 0.2 } });
    expect(plan.warnings.some((w) => w.code === "targets-sum")).toBe(true);
  });

  it("reports a deposit too small for any share", () => {
    const plan = planDeposit({ deposit: 5, holdings, prices, targets });
    expect(plan.warnings.some((w) => w.code === "deposit-too-small")).toBe(true);
    expect(plan.leftover).toBeCloseTo(5, 6);
  });

  it("reports distance from the recent high", () => {
    const plan = planDeposit({ deposit: 100, holdings, prices, targets, history: { A: [120, 110, 100] } });
    expect(plan.rows.find((r) => r.ticker === "A")!.fromHighPct).toBeCloseTo(-1 / 6, 6);
  });

  it("follows a fixed split between the two named tickers", () => {
    const plan = planDeposit({
      deposit: 1000,
      holdings: [{ ticker: "A", shares: 0, value: 0 }, { ticker: "B", shares: 0, value: 0 }],
      prices: { A: 10, B: 10 },
      targets: { A: 0.5, B: 0.5 },
      strategy: { kind: "fixed-split", split: { A: 0.5, B: 0.5 } },
    });
    const a = plan.rows.find((r) => r.ticker === "A")!;
    const b = plan.rows.find((r) => r.ticker === "B")!;
    expect(a.sharesNow + a.sharesLimit).toBe(50);
    expect(b.sharesNow + b.sharesLimit).toBe(50);
  });
});

describe("defaultTargets", () => {
  const u = ["EAST", "TMGH", "IRON", "ORAS", "ORHD", "ARCC", "CSAG", "PHAR", "ORWE", "ABUK", "COMI"];
  it("sums to 100% and keeps IRON at zero", () => {
    const t = defaultTargets(u);
    expect(Object.values(t).reduce((s, w) => s + w, 0)).toBeCloseTo(1, 9);
    expect(t.IRON).toBe(0);
    expect(t.COMI).toBe(0.2);
    expect(t.TMGH).toBe(0.15);
  });
});
