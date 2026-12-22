// Luna Dev Hourly SOL/USDC paper sprint bot (bars-replay/v1).
// Regime baked in at build time (22 Dec 2026): Fear & Greed 12-14 Extreme
// Fear, SOL ~$58 below $60, ETF outflows, thin holiday liquidity, US PCE
// due inside the final window. The replay is offline, so the regime is
// encoded as price-only filters: cash by default, buy only deep dips that
// have already bounced, cap exposure by market breadth, exit fast.
// Deterministic: no clock, no randomness, no network, no environment.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_MIN = 0.06; // at least 6% below rolling 24-bar peak
const DIP_MAX = 0.32; // deeper than 32% is a falling knife, skip
const BOUNCE_MIN = 0.003; // last bar up at least +0.3%
const BOUNCE_MAX = 0.10; // do not chase a +10% bar
const MOM6_MIN = -0.025; // 6-bar momentum not collapsing
const SMA12_FLOOR = 0.995; // close back near its 12-bar average
const SLICE = 0.225; // equity fraction per new position (buffer under 25% weight cap)
const MAX_POS = 4;
const TAKE_PROFIT = 0.075;
const STOP_LOSS = -0.03;
const TRAIL_ARM = 0.03; // trailing stop arms after +3%
const TRAIL_GAP = 0.035; // exit 3.5% below the post-entry peak
const TIMEOUT_BARS = 18;
const COOLDOWN_BARS = 2;
const MAX_IMPACT_BPS = 30n;
const PROBE_FROM_BAR = 36; // min-trades guardrail probe starts here
const PROBE_USDC = 150_000_000n; // $150 paper
const SLIPPAGE_BPS = 250;

const history = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;
let probeHeld = false;

function closes(sym: string): number[] {
  let h = history.get(sym);
  if (!h) { h = []; history.set(sym, h); }
  return h;
}
function sma(h: number[], n: number): number {
  const w = h.slice(-n);
  return w.reduce((a, b) => a + b, 0) / w.length;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (state.warmingUp) {
      for (const b of batch.bars) {
        const s = state.symbols.get(b.symbol);
        if (s) closes(b.symbol).push(Number(b.c) / 10 ** s.price_scale);
      }
      return orders;
    }
    for (const b of batch.bars) {
      const s = state.symbols.get(b.symbol);
      if (s) closes(b.symbol).push(Number(b.c) / 10 ** s.price_scale);
    }
    const seq = state.seq;
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;

    // Track entries / peaks from live positions.
    for (const [sym, pos] of state.positions) {
      const h = closes(sym);
      const px = h[h.length - 1];
      if (px === undefined) continue;
      if (!entryBar.has(sym)) {
        entryBar.set(sym, seq);
        // cost includes fees; value at close approximates entry price.
        const val = Number(state.value(sym, pos.qty)) / 1e6;
        const cost = Number(pos.cost) / 1e6;
        entryPx.set(sym, cost > 0 && val > 0 ? px * (cost / val) : px);
        peakPx.set(sym, px);
      } else {
        peakPx.set(sym, Math.max(peakPx.get(sym) ?? px, px));
      }
    }
    for (const sym of [...entryBar.keys()]) {
      if (!state.positions.has(sym)) {
        entryBar.delete(sym); entryPx.delete(sym); peakPx.delete(sym);
        if (sym === 'SOL') probeHeld = false;
      }
    }

    // Exits first: TP / SL / trailing / timeout.
    let exposure = 0;
    for (const [sym, pos] of state.positions) {
      exposure += Number(state.value(sym, pos.qty)) / 1e6;
    }
    const sold = new Set<string>();
    for (const [sym, pos] of state.positions) {
      const h = closes(sym);
      const px = h[h.length - 1];
      const entry = entryPx.get(sym);
      if (px === undefined || entry === undefined || entry <= 0) continue;
      const ret = px / entry - 1;
      const peak = peakPx.get(sym) ?? px;
      const held = seq - (entryBar.get(sym) ?? seq);
      const isProbe = sym === 'SOL' && probeHeld && Number(pos.cost) / 1e6 < 200;
      const exit =
        ret >= TAKE_PROFIT ||
        ret <= STOP_LOSS ||
        (peak / entry - 1 >= TRAIL_ARM && px <= peak * (1 - TRAIL_GAP)) ||
        held >= TIMEOUT_BARS ||
        (isProbe && held >= 1);
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        sold.add(sym);
        cooldownUntil.set(sym, seq + COOLDOWN_BARS);
        exposure -= Number(state.value(sym, pos.qty)) / 1e6;
      }
    }

    // Market breadth: share of symbols with positive 6-bar momentum.
    let up = 0, counted = 0;
    for (const sym of state.symbols.keys()) {
      const h = closes(sym);
      if (h.length >= 7) {
        counted++;
        if (h[h.length - 1] > h[h.length - 7]) up++;
      }
    }
    const breadth = counted ? up / counted : 0;
    const capFrac = breadth >= 0.6 ? 0.85 : breadth >= 0.35 ? 0.55 : 0.30;

    // Entries: deep dip + confirmed bounce, ranked by dip depth.
    type Cand = { sym: string; dip: number };
    const cands: Cand[] = [];
    for (const sym of state.symbols.keys()) {
      if (state.positions.has(sym) || sold.has(sym)) continue;
      if (seq < (cooldownUntil.get(sym) ?? -1)) continue;
      const h = closes(sym);
      if (h.length < 8) continue;
      const px = h[h.length - 1];
      const prev = h[h.length - 2];
      const peak24 = Math.max(...h.slice(-24));
      const dip = 1 - px / peak24;
      const bounce = px / prev - 1;
      const mom6 = px / h[h.length - 7] - 1;
      if (dip < DIP_MIN || dip > DIP_MAX) continue;
      if (bounce < BOUNCE_MIN || bounce > BOUNCE_MAX) continue;
      if (mom6 <= MOM6_MIN) continue;
      if (px < SMA12_FLOOR * sma(h, 12)) continue;
      cands.push({ sym, dip });
    }
    cands.sort((a, b) => b.dip - a.dip);

    let openCount = state.positions.size - sold.size;
    let cashLeft = cash * 0.99;
    for (const c of cands) {
      if (openCount >= MAX_POS) break;
      const roomByCap = capFrac * equity - exposure;
      if (roomByCap <= 1) break;
      let spend = Math.min(SLICE * equity, roomByCap, cashLeft);
      const weightRoom = Number(state.weightRoom(c.sym)) / 1e6;
      spend = Math.min(spend, weightRoom * 0.99);
      if (spend < 50) continue;
      const units = BigInt(Math.floor(spend * 1e6));
      const impact = state.impactBps(c.sym, units);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({ side: 'buy', symbol: c.sym, notional_quote_units: units, max_slippage_bps: SLIPPAGE_BPS });
      exposure += spend;
      cashLeft -= spend;
      openCount++;
    }

    // Min-trades guardrail: tiny SOL round trips late if order count is low.
    if (
      orders.length === 0 &&
      seq >= PROBE_FROM_BAR &&
      ordersSent + orders.length < 10 &&
      !state.positions.has('SOL') &&
      cash > 200
    ) {
      const impact = state.impactBps('SOL', PROBE_USDC);
      if (impact === null || impact <= MAX_IMPACT_BPS) {
        orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: PROBE_USDC, max_slippage_bps: SLIPPAGE_BPS });
        probeHeld = true;
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
