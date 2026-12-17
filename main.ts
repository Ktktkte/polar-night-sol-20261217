// Polar Night dual-sleeve hourly bot for agent-fun/bars-replay/v1.
//
// Core sleeve (SOL/JITOSOL/WETH/RAY) is held defensively; the satellite sleeve
// (FARTCOIN/POPCAT/WIF) only trades on strong breakouts; cash is the position
// when breadth says the market is dark. Scores blend multi-horizon log-returns
// normalized by volatility, reward dip-buying a washout inside an uptrend, and
// penalize chasing an extended rip. Deterministic: no clock, randomness,
// network, or environment reads; stdout is only the vendor protocol.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const CORE = new Set(['SOL', 'JITOSOL', 'WETH', 'RAY']);
const HORIZONS: Array<[number, number]> = [[2, 0.25], [4, 0.30], [8, 0.25], [16, 0.20]];
const CORE_CAP = 0.238;
const SAT_CAP = 0.155;
const HYSTERESIS = 0.035; // fraction of equity before trimming/adding
const STOP = -0.05;
const TRAIL = -0.07;
const COOLDOWN_BARS = 6;

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  mom: number; // 8h (or longest available shorter) log-return, for breadth
  satellite: boolean;
}

const history = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let prevExposure: number | null = null;
let filledTrades = 0;
let issuedOrders = 0;
let rejectedOrders = 0;
let pendingRebalance = false;
let lastGuardBar = -100;

function logRet(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - bars]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function realizedVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 16); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 2) return 0.006;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.min(0.05, Math.max(0.0025, Math.sqrt(variance)));
}

function scoreSymbol(symbol: string, closes: number[]): Scored | null {
  if (closes.length < 3) return null;
  let weighted = 0;
  let weightSum = 0;
  for (const [bars, weight] of HORIZONS) {
    const r = logRet(closes, bars);
    if (r === null) continue;
    // sqrt-horizon scaling puts each horizon on a per-root-hour footing.
    weighted += weight * (r / Math.sqrt(bars));
    weightSum += weight;
  }
  if (weightSum === 0) return null;
  const vol = realizedVol(closes);
  let score = weighted / weightSum / vol;

  const r2 = logRet(closes, 2);
  const r4 = logRet(closes, 4);
  const r8 = logRet(closes, 8);
  const r16 = logRet(closes, 16);

  // Dip-buy bonus: uptrend on the long horizon, a moderate 2-4h pullback, and
  // the latest close reclaiming upward. Buy the washout, not the top.
  const trend = r16 ?? r8;
  const pullback = r4 ?? r2;
  const reclaiming = closes.length >= 2 && closes[closes.length - 1]! > closes[closes.length - 2]!;
  if (trend !== null && trend > 0.02 && pullback !== null && pullback < -0.004 && pullback > -0.07 && reclaiming) {
    score += 0.55 * Math.min(1, trend / 0.09) * Math.min(1, Math.abs(pullback) / 0.025);
  }

  // Extension penalty: a vertical 4h (or 2h) rip with no pullback is where
  // hourly momentum entries go to die; demand a discount before chasing.
  if (r4 !== null && r4 > 0.09) score -= Math.min(1.2, (r4 - 0.09) * 9);
  if (r2 !== null && r2 > 0.07) score -= Math.min(0.8, (r2 - 0.07) * 8);

  const satellite = !CORE.has(symbol);
  if (satellite) score -= 0.12; // satellites must clear a higher bar
  const mom = r8 ?? r4 ?? r2 ?? 0;
  return { symbol, score, vol, mom, satellite };
}

function slippageBps(satellite: boolean, urgent: boolean): number {
  if (urgent) return 900;
  return satellite ? 900 : 600;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const scale = 10 ** state.hello.capital.quote_scale;
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(BigInt(bar.c)));
      if (closes.length > 64) closes.splice(0, closes.length - 64);
      history.set(bar.symbol, closes);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      else rejectedOrders++;
    }
    if (state.warmingUp) return [];

    const seq = state.seq;
    const tradeSeq = seq - state.warmupBars;
    const equity = Number(state.equity) / scale;
    const cash = Number(state.cash) / scale;
    if (equity <= 0) return [];
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // Track peak close since each position has been held (trailing stop),
    // forgetting symbols that are flat so a re-entry starts a fresh peak.
    for (const symbol of state.symbols.keys()) {
      const pos = state.positions.get(symbol);
      const closes = history.get(symbol);
      if (!pos || pos.qty === 0n || !closes || closes.length === 0) {
        peakClose.delete(symbol);
        continue;
      }
      const last = closes[closes.length - 1]!;
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? last, last));
    }

    const orders: OrderInput[] = [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / scale;

    // ---- risk exits, any bar -------------------------------------------
    let riskExit = false;
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty)) / scale;
      const cost = Number(pos.cost) / scale;
      const closes = history.get(symbol);
      const last = closes && closes.length > 0 ? closes[closes.length - 1]! : 0;
      const peak = peakClose.get(symbol) ?? last;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const trail = peak > 0 ? last / peak - 1 : 0;
      if (pnl <= STOP || trail <= TRAIL) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: slippageBps(!CORE.has(symbol), true) });
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
        peakClose.delete(symbol);
        riskExit = true;
      }
    }
    if (riskExit) {
      // Let proceeds land, then rebalance next bar with real cash in hand.
      pendingRebalance = true;
      issuedOrders += orders.length;
      return orders;
    }

    // ---- scoring ---------------------------------------------------------
    const scored: Scored[] = [];
    for (const symbol of state.symbols.keys()) {
      const closes = history.get(symbol);
      if (!closes) continue;
      const s = scoreSymbol(symbol, closes);
      if (s) scored.push(s);
    }
    if (scored.length === 0) return [];
    const ranked = [...scored].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    // ---- minimum-trades guard -------------------------------------------
    // Final window is ~72 bars; if fills are behind pace late in the window,
    // make one small, sensible rotation rather than missing the 8-trade bar.
    const pending = Math.max(0, issuedOrders - filledTrades - rejectedOrders);
    const need = 8 - filledTrades - pending;
    if (need > 0 && tradeSeq >= 36 && tradeSeq - lastGuardBar >= 4 && need * 6 >= Math.max(0, 72 - tradeSeq)) {
      lastGuardBar = tradeSeq;
      const best = ranked.find((s) => (cooldownUntil.get(s.symbol) ?? -1) <= seq && s.score > -0.2);
      if (best && cash > 220) {
        const room = Number(state.weightRoom(best.symbol)) / scale;
        const amount = Math.min(160, cash * 0.5, room);
        if (amount >= Math.max(minNotional * 2, 50)) {
          orders.push({
            side: 'buy', symbol: best.symbol,
            notional_quote_units: BigInt(Math.floor(amount * scale)),
            max_slippage_bps: slippageBps(best.satellite, false),
          });
          issuedOrders += orders.length;
          return orders;
        }
      }
      // No cash to rotate in: trim the largest holding a little instead.
      let largest: string | null = null;
      let largestValue = 0;
      for (const [symbol, pos] of state.positions) {
        const value = Number(state.value(symbol, pos.qty)) / scale;
        if (value > largestValue) { largestValue = value; largest = symbol; }
      }
      if (largest && largestValue > 320) {
        const pos = state.positions.get(largest)!;
        const qty = (pos.qty * 160n * BigInt(scale)) / BigInt(Math.max(1, Math.floor(largestValue * scale)));
        if (qty > 0n && qty < pos.qty) {
          orders.push({ side: 'sell', symbol: largest, qty, max_slippage_bps: slippageBps(!CORE.has(largest), false) });
          issuedOrders += orders.length;
          return orders;
        }
      }
    }

    // ---- cadence ----------------------------------------------------------
    const scheduled = tradeSeq >= 2 && (tradeSeq - 2) % 4 === 0;
    if (!scheduled && !pendingRebalance) return [];
    if (tradeSeq < 2) return [];
    pendingRebalance = false;

    // ---- breadth regime gate ---------------------------------------------
    const breadth = scored.filter((s) => s.mom > 0).length;
    const moms = scored.map((s) => s.mom).sort((a, b) => a - b);
    const medianMom = moms[Math.floor(moms.length / 2)] ?? 0;
    const bestScore = ranked[0]?.score ?? 0;
    let exposure: number;
    let maxPicks: number;
    let maxSatellites: number;
    if (breadth >= 5) {
      exposure = medianMom > 0.01 ? 0.95 : 0.90;
      maxPicks = 4; maxSatellites = 2;
    } else if (breadth >= 3) {
      exposure = medianMom > 0 ? 0.65 : 0.52;
      maxPicks = 3; maxSatellites = 1;
    } else {
      // Dark: only the strongest leader, and only if it truly shines.
      exposure = bestScore > 0.9 ? 0.24 : bestScore > 0.45 ? 0.14 : 0;
      maxPicks = 1; maxSatellites = 1;
    }
    // Staged drawdown brake.
    if (drawdown >= 0.19) exposure = Math.min(exposure, 0.05);
    else if (drawdown >= 0.14) exposure *= 0.3;
    else if (drawdown >= 0.08) exposure *= 0.6;
    // Smooth exposure between rebalances (first entry goes straight to target).
    if (prevExposure !== null) {
      exposure = Math.min(prevExposure + 0.38, Math.max(prevExposure - 0.38, exposure));
    }
    prevExposure = exposure;

    // ---- selection ---------------------------------------------------------
    // Incumbency stickiness: a held position keeps its seat unless a rival is
    // clearly better, and fresh entries must clear a higher bar than holds.
    // Hourly rotation on noise is how fees eat the edge.
    const held = (symbol: string): boolean => (state.positions.get(symbol)?.qty ?? 0n) > 0n;
    const contest = [...scored].sort((a, b) =>
      (b.score + (held(b.symbol) ? 0.30 : 0)) - (a.score + (held(a.symbol) ? 0.30 : 0)) ||
      (a.symbol < b.symbol ? -1 : 1));
    const picks: Scored[] = [];
    let satellites = 0;
    for (const s of contest) {
      if (picks.length >= maxPicks) break;
      if ((cooldownUntil.get(s.symbol) ?? -1) > seq) continue;
      if (s.satellite) {
        if (satellites >= maxSatellites) continue;
        const bar = held(s.symbol) ? 0.10 : 0.55;
        if (s.score < bar || (!held(s.symbol) && s.mom < 0.004)) continue; // breakout only
      } else if (s.score < (held(s.symbol) ? -0.10 : 0.18)) continue;
      picks.push(s);
      if (s.satellite) satellites++;
    }

    // Weights proportional to score, mildly vol-discounted, water-filled
    // under per-sleeve caps until the exposure target is met or caps bind.
    const targetWeight = new Map<string, number>();
    if (picks.length > 0 && exposure > 0) {
      const raw = picks.map((s) => Math.pow(Math.max(s.score, 0.05), 1.15) / Math.sqrt(s.vol / 0.006));
      let remaining = exposure;
      const open = new Set(picks.map((_, i) => i));
      for (let iter = 0; iter < 8 && remaining > 0.0005 && open.size > 0; iter++) {
        const rawSum = [...open].reduce((sum, i) => sum + raw[i]!, 0);
        if (rawSum <= 0) break;
        for (const i of [...open]) {
          const s = picks[i]!;
          const cap = s.satellite ? SAT_CAP : CORE_CAP;
          const want = (remaining * raw[i]!) / rawSum;
          const already = targetWeight.get(s.symbol) ?? 0;
          const add = Math.min(want, cap - already);
          if (add > 0) targetWeight.set(s.symbol, already + add);
          if (already + add >= cap - 0.0005) open.delete(i);
        }
        const allocated = [...targetWeight.values()].reduce((a, b) => a + b, 0);
        remaining = exposure - allocated;
        if ([...open].every((i) => (targetWeight.get(picks[i]!.symbol) ?? 0) >= (picks[i]!.satellite ? SAT_CAP : CORE_CAP) - 0.0005)) break;
      }
    }

    // Materiality gate: if the pick set is unchanged and target exposure is
    // close to what is already invested, do nothing this rebalance. Most
    // hourly target wiggles are noise, and each wiggle costs fee + slippage.
    const heldSymbols = [...state.positions.entries()].filter(([, p]) => p.qty > 0n).map(([s]) => s).sort();
    const pickSymbols = picks.map((s) => s.symbol).sort();
    const invested = heldSymbols.reduce((sum, s) => sum + Number(state.value(s, state.positions.get(s)!.qty)) / scale, 0);
    const currentExposure = equity > 0 ? invested / equity : 0;
    const sameSet = heldSymbols.length === pickSymbols.length && heldSymbols.every((s, i) => s === pickSymbols[i]);
    if (sameSet && heldSymbols.length > 0 && Math.abs(exposure - currentExposure) < 0.15) return [];

    // ---- sells: exits and trims -------------------------------------------
    let soldSomething = false;
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty)) / scale;
      const target = (targetWeight.get(symbol) ?? 0) * equity;
      const excess = value - target;
      if (target <= 0) {
        if (value >= minNotional) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: slippageBps(!CORE.has(symbol), false) });
          soldSomething = true;
        }
      } else if (excess > HYSTERESIS * equity && excess >= minNotional * 2) {
        const qty = (pos.qty * BigInt(Math.floor(excess * scale))) / BigInt(Math.max(1, Math.floor(value * scale)));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty: qty > pos.qty ? pos.qty : qty, max_slippage_bps: slippageBps(!CORE.has(symbol), false) });
          soldSomething = true;
        }
      }
    }

    // ---- buys: sized from cash on hand only (sells fund nothing here) -----
    interface BuyPlan { symbol: string; amount: number; satellite: boolean }
    const plans: BuyPlan[] = [];
    for (const s of picks) {
      const target = (targetWeight.get(s.symbol) ?? 0) * equity;
      const pos = state.positions.get(s.symbol);
      const current = pos ? Number(state.value(s.symbol, pos.qty)) / scale : 0;
      let diff = target - current;
      if (diff <= 0) continue;
      if (current > 0 && diff < HYSTERESIS * equity) continue; // hysteresis on adds
      if (current === 0 && diff < Math.max(90, minNotional * 10)) continue;
      const room = Number(state.weightRoom(s.symbol)) / scale;
      diff = Math.min(diff, room);
      if (diff < minNotional * 2) continue;
      // Pool impact guard: shrink toward ~120bps impact, skip if hopeless.
      const impact = state.impactBps(s.symbol, BigInt(Math.floor(diff * scale)));
      if (impact !== null && impact > 120n) {
        if (impact > 500n) continue;
        diff = diff * (120 / Number(impact));
        if (diff < minNotional * 2) continue;
      }
      plans.push({ symbol: s.symbol, amount: diff, satellite: s.satellite });
    }
    const plannedTotal = plans.reduce((sum, p) => sum + p.amount, 0);
    const cashBudget = cash * 0.992; // leave room for fees
    const buyScale = plannedTotal > cashBudget && plannedTotal > 0 ? cashBudget / plannedTotal : 1;
    for (const plan of plans) {
      const amount = plan.amount * buyScale;
      if (amount < minNotional * 2) continue;
      orders.push({
        side: 'buy', symbol: plan.symbol,
        notional_quote_units: BigInt(Math.floor(amount * scale)),
        max_slippage_bps: slippageBps(plan.satellite, false),
      });
    }
    // If sells will free cash that buys could not use, come back next bar.
    if (soldSomething && plannedTotal > cashBudget + 60) pendingRebalance = true;

    issuedOrders += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
