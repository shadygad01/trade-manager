export interface PlannerHolding {
  ticker: string;
  shares: number;
  /** Market value when a live price exists, otherwise cost basis. */
  value: number;
}

export type DepositStrategy =
  | { kind: "fill-gaps" }
  | { kind: "fixed-split"; split: Record<string, number> };

export interface DepositPlanInput {
  deposit: number;
  holdings: PlannerHolding[];
  prices: Record<string, number>;
  /** Target weights as fractions (0.2 = 20%). Tickers with weight 0 are never bought. */
  targets: Record<string, number>;
  /** Tickers allowed to receive money this round. Defaults to every ticker with a target above 0. */
  eligible?: string[];
  strategy?: DepositStrategy;
  /** Brokerage cost as a fraction of trade value, added to each purchase. */
  feeRate?: number;
  /** Share of each purchase placed at the market now; the rest waits as a limit order. */
  firstTranche?: number;
  /** How far below the market the second tranche waits (0.05 = 5%). */
  dipPct?: number;
  /** Ascending daily closes per ticker, used only to show distance from the recent high. */
  history?: Record<string, number[]>;
  tickSize?: number;
}

export interface DepositPlanRow {
  ticker: string;
  price: number | null;
  currentValue: number;
  currentWeight: number;
  targetWeight: number;
  gapValue: number;
  sharesNow: number;
  sharesLimit: number;
  limitPrice: number | null;
  costNow: number;
  costLimit: number;
  weightAfter: number;
  fromHighPct: number | null;
  note?: "no-price" | "excluded" | "on-hold" | "no-target";
}

export interface DepositPlan {
  rows: DepositPlanRow[];
  portfolioValue: number;
  deposit: number;
  committed: number;
  leftover: number;
  warnings: Array<{ code: "no-price" | "targets-sum" | "nothing-eligible" | "deposit-too-small" | "fixed-split-empty"; tickers?: string[] }>;
}

const EPS = 1e-9;

function roundToTick(value: number, tick: number): number {
  return Number((Math.round(value / tick) * tick).toFixed(6));
}

/**
 * Water-filling for a buy-only rebalance: finds the level L so that
 * sum(max(0, L * target - value)) equals the cash, which brings underweight
 * names up together and never asks for a sale.
 */
export function fillGaps(
  cash: number,
  values: Record<string, number>,
  targets: Record<string, number>,
  eligible: string[],
): Record<string, number> {
  const out: Record<string, number> = {};
  const live = eligible.filter((t) => (targets[t] ?? 0) > 0);
  for (const t of live) out[t] = 0;
  if (cash <= 0 || live.length === 0) return out;

  const need = (level: number) => live.reduce((s, t) => s + Math.max(0, level * targets[t] - (values[t] ?? 0)), 0);
  let lo = 0;
  let hi = 1;
  while (need(hi) < cash && hi < 1e18) hi *= 2;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (need(mid) < cash) lo = mid;
    else hi = mid;
  }
  for (const t of live) out[t] = Math.max(0, hi * targets[t] - (values[t] ?? 0));
  return out;
}

/**
 * Follows a fixed split (e.g. 50% / 50%) but never pushes a name past its
 * target after the deposit; whatever a capped name cannot take moves to the
 * others in the split, in proportion.
 */
export function fixedSplit(
  cash: number,
  values: Record<string, number>,
  targets: Record<string, number>,
  split: Record<string, number>,
  eligible: string[],
  portfolioAfter: number,
): Record<string, number> {
  const names = Object.keys(split).filter((t) => split[t] > 0 && eligible.includes(t) && (targets[t] ?? 0) > 0);
  const out: Record<string, number> = {};
  for (const t of names) out[t] = 0;
  let remaining = cash;
  let open = [...names];
  while (remaining > EPS && open.length > 0) {
    const weightSum = open.reduce((s, t) => s + split[t], 0);
    let spent = 0;
    const capped: string[] = [];
    for (const t of open) {
      const room = Math.max(0, targets[t] * portfolioAfter - values[t] - out[t]);
      const want = (remaining * split[t]) / weightSum;
      const give = Math.min(room, want);
      out[t] += give;
      spent += give;
      if (room <= want + EPS) capped.push(t);
    }
    remaining -= spent;
    if (capped.length === 0) break;
    open = open.filter((t) => !capped.includes(t));
  }
  return out;
}

export function planDeposit(input: DepositPlanInput): DepositPlan {
  const feeRate = input.feeRate ?? 0;
  const first = Math.min(1, Math.max(0, input.firstTranche ?? 0.5));
  const dip = Math.max(0, input.dipPct ?? 0.05);
  const tick = input.tickSize ?? 0.01;
  const warnings: DepositPlan["warnings"] = [];

  const valueByTicker: Record<string, number> = {};
  const sharesByTicker: Record<string, number> = {};
  for (const h of input.holdings) {
    valueByTicker[h.ticker] = (valueByTicker[h.ticker] ?? 0) + h.value;
    sharesByTicker[h.ticker] = (sharesByTicker[h.ticker] ?? 0) + h.shares;
  }
  const universe = Array.from(new Set([...Object.keys(valueByTicker), ...Object.keys(input.targets)]));
  const portfolioValue = universe.reduce((s, t) => s + (valueByTicker[t] ?? 0), 0);

  const targetSum = Object.values(input.targets).reduce((s, w) => s + w, 0);
  if (Math.abs(targetSum - 1) > 0.005) warnings.push({ code: "targets-sum" });

  const requested = input.eligible ?? universe.filter((t) => (input.targets[t] ?? 0) > 0);
  const noPrice = requested.filter((t) => (input.targets[t] ?? 0) > 0 && !(input.prices[t] > 0));
  if (noPrice.length > 0) warnings.push({ code: "no-price", tickers: noPrice });
  const eligible = requested.filter((t) => (input.targets[t] ?? 0) > 0 && input.prices[t] > 0);
  if (eligible.length === 0) warnings.push({ code: "nothing-eligible" });

  const deposit = Math.max(0, input.deposit);
  const portfolioAfter = portfolioValue + deposit;
  const strategy = input.strategy ?? { kind: "fill-gaps" as const };
  let budget: Record<string, number>;
  if (strategy.kind === "fixed-split") {
    budget = fixedSplit(deposit, valueByTicker, input.targets, strategy.split, eligible, portfolioAfter);
    if (Object.keys(budget).length === 0) warnings.push({ code: "fixed-split-empty" });
  } else {
    budget = fillGaps(deposit, valueByTicker, input.targets, eligible);
  }

  const totalShares: Record<string, number> = {};
  const limitPriceOf = (t: string) => roundToTick(input.prices[t] * (1 - dip), tick);
  const unitCost = (tranchePrice: number) => tranchePrice * (1 + feeRate);
  const nowOf = (n: number) => (n <= 0 ? 0 : Math.ceil(n * first - EPS));
  const blended = (t: string, n: number) => {
    const now = nowOf(n);
    return now * unitCost(input.prices[t]) + (n - now) * unitCost(limitPriceOf(t));
  };

  let committed = 0;
  for (const t of Object.keys(budget)) {
    const per = unitCost(input.prices[t]);
    totalShares[t] = Math.max(0, Math.floor((budget[t] + EPS) / per));
    committed += blended(t, totalShares[t]);
  }

  // Spend what whole shares left behind, one share at a time on the name
  // furthest below its post-deposit target that still fits the cash.
  let leftover = deposit - committed;
  for (let guard = 0; guard < 10000; guard++) {
    const candidates = Object.keys(budget)
      .map((t) => {
        const after = (valueByTicker[t] ?? 0) + (totalShares[t] ?? 0) * input.prices[t];
        const cost = blended(t, (totalShares[t] ?? 0) + 1) - blended(t, totalShares[t] ?? 0);
        return { t, gap: input.targets[t] * portfolioAfter - after, cost };
      })
      .filter((c) => c.gap > 0 && c.cost <= leftover + EPS)
      .sort((a, b) => b.gap / b.cost - a.gap / a.cost);
    if (candidates.length === 0) break;
    const pick = candidates[0];
    totalShares[pick.t] = (totalShares[pick.t] ?? 0) + 1;
    leftover -= pick.cost;
  }
  committed = deposit - leftover;
  if (deposit > 0 && committed <= EPS && eligible.length > 0) warnings.push({ code: "deposit-too-small" });

  const rows: DepositPlanRow[] = universe
    .map((t): DepositPlanRow => {
      const price = input.prices[t] > 0 ? input.prices[t] : null;
      const n = totalShares[t] ?? 0;
      const now = nowOf(n);
      const lim = n - now;
      const limitPrice = price === null ? null : limitPriceOf(t);
      const costNow = price === null ? 0 : now * unitCost(price);
      const costLimit = limitPrice === null ? 0 : lim * unitCost(limitPrice);
      const currentValue = valueByTicker[t] ?? 0;
      const series = input.history?.[t];
      const high = series && series.length > 0 ? Math.max(...series.slice(-252)) : null;
      let note: DepositPlanRow["note"];
      if ((input.targets[t] ?? 0) <= 0) note = "no-target";
      else if (price === null) note = "no-price";
      else if (!eligible.includes(t)) note = "on-hold";
      else if (strategy.kind === "fixed-split" && !(t in budget)) note = "excluded";
      return {
        ticker: t,
        price,
        currentValue,
        currentWeight: portfolioValue > 0 ? currentValue / portfolioValue : 0,
        targetWeight: input.targets[t] ?? 0,
        gapValue: (input.targets[t] ?? 0) * portfolioAfter - currentValue,
        sharesNow: now,
        sharesLimit: lim,
        limitPrice,
        costNow,
        costLimit,
        weightAfter: portfolioAfter > 0 ? (currentValue + n * (price ?? 0)) / portfolioAfter : 0,
        fromHighPct: high && price ? (price / high - 1) : null,
        note,
      };
    })
    .sort((a, b) => b.costNow + b.costLimit - (a.costNow + a.costLimit) || b.targetWeight - a.targetWeight || a.ticker.localeCompare(b.ticker));

  return { rows, portfolioValue, deposit, committed, leftover, warnings };
}

/**
 * The accepted plan: EAST/COMI/ORAS 20% each, TMGH 15%, the remaining 25%
 * spread evenly over the other holdings. A holding in liquidation (IRON) is
 * kept at zero so no new money goes into it.
 */
export function defaultTargets(universe: string[], noBuy: string[] = ["IRON"]): Record<string, number> {
  const core: Record<string, number> = { EAST: 0.2, COMI: 0.2, ORAS: 0.2, TMGH: 0.15 };
  const rest = universe.filter((t) => !(t in core) && !noBuy.includes(t));
  const out: Record<string, number> = {};
  for (const t of universe) {
    if (t in core) out[t] = core[t];
    else if (rest.includes(t)) out[t] = 0.25 / rest.length;
    else out[t] = 0;
  }
  return out;
}
