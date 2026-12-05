import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { AlertTriangle } from "lucide-react";
import { repos } from "@presentation/lib/data";
import { computeCanonicalPositions } from "@application/services/canonicalHoldings";
import { defaultTargets, planDeposit, type DepositPlan } from "@application/services/depositPlanner";
import { PageHeader } from "@presentation/components/PageHeader";
import { PriceFreshness } from "@presentation/components/PriceFreshness";
import { EmptyState } from "@presentation/components/EmptyState";
import { StatTile } from "@presentation/components/StatTile";
import { formatMoney, formatPercent } from "@presentation/lib/format";
import { useT } from "@presentation/i18n/translations";

const TARGETS_KEY = "portfolio-os.deposit-planner.targets.v1";
const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;
const PLAN_SPLIT = { COMI: 0.5, ORAS: 0.5 };

function loadTargets(): Record<string, number> | null {
  try {
    const raw = localStorage.getItem(TARGETS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, number>) : null;
  } catch {
    return null;
  }
}

function Warnings({ plan }: { plan: DepositPlan }) {
  const t = useT();
  const items: string[] = [];
  for (const w of plan.warnings) {
    if (w.code === "no-price") items.push(t("planner.noPrice", { tickers: (w.tickers ?? []).join(", ") }));
    else if (w.code === "deposit-too-small") items.push(t("planner.tooSmall"));
    else if (w.code === "nothing-eligible") items.push(t("planner.nothingEligible"));
    else if (w.code === "fixed-split-empty") items.push(t("planner.splitEmpty"));
  }
  if (items.length === 0) return null;
  return (
    <div className="mb-4 space-y-2">
      {items.map((text) => (
        <p key={text} className="inline-flex items-center gap-2 rounded-lg border border-amber-400/15 bg-amber-400/[.06] px-3 py-2 text-xs text-amber-300">
          <AlertTriangle size={14} />
          {text}
        </p>
      ))}
    </div>
  );
}

export function DepositPlannerPage() {
  const t = useT();
  const data = useLiveQuery(async () => {
    const [portfolios, priceMap] = await Promise.all([repos.portfolios.getAll(), repos.prices.getAllPrices()]);
    const active = portfolios.filter((p) => !p.archivedAt);
    const perPortfolio = await Promise.all(active.map((p) => computeCanonicalPositions(repos, p.id, priceMap)));
    const holdings = new Map<string, { shares: number; value: number }>();
    for (const positions of perPortfolio) {
      for (const p of positions) {
        if (p.totalShares <= 0) continue;
        const prev = holdings.get(p.ticker) ?? { shares: 0, value: 0 };
        holdings.set(p.ticker, { shares: prev.shares + p.totalShares, value: prev.value + (p.marketValue ?? p.costBasis) });
      }
    }
    const tickers = Array.from(holdings.keys());
    const history: Record<string, number[]> = {};
    await Promise.all(
      tickers.map(async (ticker) => {
        const byDate = await repos.prices.getPriceHistory(ticker);
        history[ticker] = Object.keys(byDate).sort().map((d) => byDate[d]);
      }),
    );
    return {
      holdings: tickers.map((ticker) => ({ ticker, ...holdings.get(ticker)! })),
      priceMap,
      history,
    };
  }, []);

  const [deposit, setDeposit] = useState("10000");
  const [feePct, setFeePct] = useState("0.25");
  const [firstPct, setFirstPct] = useState("50");
  const [dipPct, setDipPct] = useState("5");
  const [mode, setMode] = useState<"fill-gaps" | "plan-split">("fill-gaps");
  const [held, setHeld] = useState<Record<string, boolean>>({});
  const [savedTargets, setSavedTargets] = useState<Record<string, number> | null>(() => loadTargets());

  const tickers = useMemo(() => (data ? data.holdings.map((h) => h.ticker).sort() : []), [data]);
  const targets = useMemo(() => {
    const base = defaultTargets(tickers);
    if (!savedTargets) return base;
    return Object.fromEntries(tickers.map((tk) => [tk, savedTargets[tk] ?? base[tk] ?? 0]));
  }, [tickers, savedTargets]);

  useEffect(() => {
    if (savedTargets) localStorage.setItem(TARGETS_KEY, JSON.stringify(savedTargets));
  }, [savedTargets]);

  const plan = useMemo(() => {
    if (!data) return null;
    const eligible = tickers.filter((tk) => !held[tk] && (targets[tk] ?? 0) > 0);
    return planDeposit({
      deposit: Number.parseFloat(deposit) || 0,
      holdings: data.holdings.map((h) => ({ ticker: h.ticker, shares: h.shares, value: h.value })),
      prices: data.priceMap,
      targets,
      eligible,
      strategy: mode === "plan-split" ? { kind: "fixed-split", split: PLAN_SPLIT } : { kind: "fill-gaps" },
      feeRate: (Number.parseFloat(feePct) || 0) / 100,
      firstTranche: (Number.parseFloat(firstPct) || 0) / 100,
      dipPct: (Number.parseFloat(dipPct) || 0) / 100,
      history: data.history,
    });
  }, [data, tickers, targets, held, deposit, feePct, firstPct, dipPct, mode]);

  const sumPct = Object.values(targets).reduce((s, w) => s + w, 0) * 100;
  const input = "w-28 rounded-lg border border-white/10 bg-white/[.04] px-3 py-2 text-sm text-slate-100";

  return (
    <div>
      <PageHeader title={t("planner.title")} description={t("planner.description")} />
      <PriceFreshness />
      {data && data.holdings.length === 0 ? (
        <EmptyState title={t("planner.empty")} />
      ) : (
        <>
          <div className="mb-5 flex flex-wrap items-end gap-4">
            <label className="text-xs text-slate-400">
              {t("planner.deposit")}
              <input aria-label={t("planner.deposit")} className={`${input} mt-1 block`} inputMode="decimal" value={deposit} onChange={(e) => setDeposit(e.target.value)} />
            </label>
            <label className="text-xs text-slate-400">
              {t("planner.fee")}
              <input aria-label={t("planner.fee")} className={`${input} mt-1 block`} inputMode="decimal" value={feePct} onChange={(e) => setFeePct(e.target.value)} />
            </label>
            <label className="text-xs text-slate-400">
              {t("planner.firstTranche")}
              <input aria-label={t("planner.firstTranche")} className={`${input} mt-1 block`} inputMode="decimal" value={firstPct} onChange={(e) => setFirstPct(e.target.value)} />
            </label>
            <label className="text-xs text-slate-400">
              {t("planner.dip")}
              <input aria-label={t("planner.dip")} className={`${input} mt-1 block`} inputMode="decimal" value={dipPct} onChange={(e) => setDipPct(e.target.value)} />
            </label>
            <label className="text-xs text-slate-400">
              {t("planner.strategy")}
              <select aria-label={t("planner.strategy")} className={`${input} mt-1 block w-64`} value={mode} onChange={(e) => setMode(e.target.value as "fill-gaps" | "plan-split")}>
                <option value="fill-gaps">{t("planner.fillGaps")}</option>
                <option value="plan-split">{t("planner.fixedSplit", { split: "COMI 50% / ORAS 50%" })}</option>
              </select>
            </label>
          </div>
          <p className="mb-5 text-xs text-slate-500">{t("planner.feeHint")}</p>

          {plan ? (
            <>
              <Warnings plan={plan} />
              {Math.abs(sumPct - 100) > 0.5 ? (
                <p className="mb-4 text-xs text-amber-300">{t("planner.targetsSum", { sum: sumPct.toFixed(1) })}</p>
              ) : null}
              <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <StatTile label={t("planner.summaryValue")} value={formatMoney(plan.portfolioValue)} />
                <StatTile label={t("planner.summaryCommitted")} value={formatMoney(plan.committed)} />
                <StatTile label={t("planner.summaryLeftover")} value={formatMoney(plan.leftover)} />
              </div>
              <div className="overflow-x-auto rounded-xl border border-white/[.065]">
                <table className="w-full min-w-[56rem] text-sm">
                  <thead>
                    <tr className="border-b border-white/[.065] text-xs text-slate-400">
                      <th className="px-3 py-2 text-start">{t("planner.ticker")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.price")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.current")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.target")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.after")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.fromHigh")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.buyNow")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.limitBuy")}</th>
                      <th className="px-3 py-2 text-end">{t("planner.cost")}</th>
                      <th className="px-3 py-2 text-center">{t("planner.hold")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.rows.map((r) => (
                      <tr key={r.ticker} className="border-b border-white/[.04] text-slate-200">
                        <td className="px-3 py-2 font-medium">
                          {r.ticker}
                          {r.note === "on-hold" ? <span className="ms-2 text-xs text-slate-500">{t("planner.onHold")}</span> : null}
                          {r.note === "no-target" ? <span className="ms-2 text-xs text-slate-500">{t("planner.noTarget")}</span> : null}
                        </td>
                        <td className="px-3 py-2 text-end tabular-nums">{r.price === null ? "-" : formatMoney(r.price)}</td>
                        <td className="px-3 py-2 text-end tabular-nums">{pct(r.currentWeight)}</td>
                        <td className="px-3 py-2 text-end">
                          <input
                            aria-label={`${t("planner.target")} ${r.ticker}`}
                            className="w-16 rounded border border-white/10 bg-white/[.04] px-2 py-1 text-end text-sm tabular-nums"
                            inputMode="decimal"
                            value={Number((r.targetWeight * 100).toFixed(2))}
                            onChange={(e) => {
                              const n = Number.parseFloat(e.target.value);
                              setSavedTargets({ ...targets, [r.ticker]: Number.isFinite(n) ? Math.max(0, n) / 100 : 0 });
                            }}
                          />
                        </td>
                        <td className="px-3 py-2 text-end tabular-nums">{pct(r.weightAfter)}</td>
                        <td className="px-3 py-2 text-end tabular-nums">{r.fromHighPct === null ? "-" : formatPercent(r.fromHighPct * 100, 1)}</td>
                        <td className="px-3 py-2 text-end tabular-nums">{r.sharesNow > 0 ? t("planner.shares", { n: r.sharesNow }) : "-"}</td>
                        <td className="px-3 py-2 text-end tabular-nums">
                          {r.sharesLimit > 0 && r.limitPrice !== null ? t("planner.limitAt", { n: r.sharesLimit, price: r.limitPrice.toFixed(2) }) : "-"}
                        </td>
                        <td className="px-3 py-2 text-end tabular-nums">{r.costNow + r.costLimit > 0 ? formatMoney(r.costNow + r.costLimit) : "-"}</td>
                        <td className="px-3 py-2 text-center">
                          <input type="checkbox" aria-label={`${t("planner.hold")} ${r.ticker}`} checked={!!held[r.ticker]} onChange={(e) => setHeld({ ...held, [r.ticker]: e.target.checked })} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-3 text-xs text-slate-500">{t("planner.cashNote")}</p>
              <div className="mt-4 flex items-center gap-4 text-xs text-slate-500">
                <span>{t("planner.targetsHint")}</span>
                <button
                  className="rounded-lg border border-white/10 px-3 py-1.5 text-slate-300 hover:bg-white/[.05]"
                  onClick={() => {
                    localStorage.removeItem(TARGETS_KEY);
                    setSavedTargets(null);
                  }}
                >
                  {t("planner.resetTargets")}
                </button>
              </div>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
