// Cash-Default Tide Rider: volatility-normalised hourly momentum, 8-hour rebalance, impact-capped sizing.
// Deterministic: no clock, no env, no Math.random. Responds to hello, batch, and bar via stdin.

import { runBars } from './vendor/makefun-bars.ts';

// ─── State ───────────────────────────────────────────────────────

interface SymState {
  closes: bigint[]; // close prices, latest at end
  ema12: number;    // real EMA12 (k=2/13, seeded with first close)
}

let symSt = new Map<string, SymState>();
let peakEq = 0n;           // peak equity for drawdown tracking
let ddFlat = false;        // drawdown-brake cash mode active
let ddBars = 0;            // bars remaining in flat countdown

let cumFills = 0;          // cumulative filled-trade counter

const lastSold = new Map<string, number>(); // fix #7: cooldown — last seq a symbol was sold

const MICRO = 1_000_000n;  // 1 USDC in quote units (fix #5)
const MIN_BUY = 25n * MICRO; // 25 USDC in quote units (fix #5)

// ─── Helpers ─────────────────────────────────────────────────────

/** Log-return of bar (current - bars back). NaN if not enough data. */
function mRet(st: SymState, bars: number): number {
  const n = st.closes.length;
  if (n < bars + 1) return NaN;
  const prev = Number(st.closes[n - 1 - bars]), cur = Number(st.closes[n - 1]);
  return (prev > 0 && cur > 0) ? Math.log(cur / prev) : NaN;
}

/** Volatility = stddev of last up-to-24 hourly log-returns, floored at 0.002. */
function symVol(st: SymState): number | null {
  const cl = st.closes, n = Math.min(cl.length - 1, 24);
  if (n < 1) return null;
  const r: number[] = [];
  for (let i = cl.length - n; i < cl.length; i++) {
    const a = Number(cl[i - 1]), b = Number(cl[i]);
    if (a > 0 && b > 0) r.push(Math.log(b / a));
  }
  if (!r.length) return null;
  const mu = r.reduce((s, x) => s + x, 0) / r.length;
  const sd = Math.sqrt(r.reduce((s, x) => s + (x - mu) ** 2, 0) / r.length);
  return sd > 0.002 ? sd : 0.002;
}

/** Weighted momentum = weighted sum of log-returns over available horizons.
 *  Fix #2: no price-level division — raw weighted momentum only.
 *  If m24 unavailable, renormalise weights over available horizons. */
function weightedMomentum(st: SymState): number | null {
  const cl = st.closes;
  if (cl.length < 3) return null;
  const m6 = mRet(st, 6), m12 = mRet(st, 12), m24 = mRet(st, 24);
  const has6 = !Number.isNaN(m6), has12 = !Number.isNaN(m12), has24 = !Number.isNaN(m24);
  if (!has6 && !has12) return null;
  let raw: number;
  if (has24) {
    raw = 0.5 * (has6 ? m6 : 0) + 0.3 * (has12 ? m12 : 0) + 0.2 * m24;
  } else if (has12) {
    // renormalise: 0.5+0.3 = 0.8
    raw = (0.5 * (has6 ? m6 : 0) + 0.3 * m12) / 0.8;
  } else {
    // only m6
    raw = m6;
  }
  return raw;
}

/** Volatility-normalised score = weightedMomentum / (vol * 3). Fix #2. */
function symScore(st: SymState): number {
  const wm = weightedMomentum(st);
  if (wm === null) return NaN;
  const v = symVol(st);
  if (!v) return NaN;
  return wm / (v * 3);
}

// FIX #9: Real EMA12 over closes
function updateEMA12(st: SymState, close: bigint) {
  const c = Number(close);
  if (!st.closes.length) { st.ema12 = c; return; }
  const k = 2 / 13;
  st.ema12 = st.ema12 * (1 - k) + c * k;
}

// ─── Impact helper (fix #5: loop halving) ────────────────────────

function applyImpactCap(state: any, sym: string, amount: number): number {
  let amt = amount;
  let attempts = 0;
  while (amt > Number(MIN_BUY) && state.impactBps(sym, BigInt(Math.round(amt))) !== null
         && Number(state.impactBps(sym, BigInt(Math.round(amt)))) > 40 && attempts < 10) {
    amt /= 2;
    attempts++;
  }
  return amt;
}

// ─── Buy helper (fix #5, #6: cashLeft, shortfall, 25 USDC floor, impact loop) ──

function tryBuy(state: any, sym: string, target: number, curQty: bigint, cashLeft: { v: number }, soldSet: Set<string>) {
  if (soldSet.has(sym)) return cashLeft;
  const curVal = state.value(sym, curQty);
  const shortfall = target - Number(curVal);
  if (shortfall <= 0) return cashLeft;

  const cashAmt = cashLeft.v;
  try {
    const room = Number(state.weightRoom(sym));
    let buyAmt = Math.min(shortfall, cashAmt, room) * 0.98; // 2% cash buffer

    buyAmt = applyImpactCap(state, sym, buyAmt);

    if (buyAmt < MIN_BUY) return cashLeft;

    const amt = BigInt(Math.round(buyAmt));
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: 120 });
    cashLeft.v -= Number(amt);
  } catch (e) {
    // Swallow — buy failure is recoverable
  }
  return cashLeft;
}

// ─── onBatch handler ────────────────────────────────────────────

let orders: any[] = [];

function onBatch(state: any, batch: any) {
  orders = []; // reset for this bar

  // 1. Update close history per symbol + EMA12 (fix #1, #9)
  for (const bar of batch.bars) {
    let ss = symSt.get(bar.symbol);
    if (!ss) { ss = { closes: [], ema12: 0 }; symSt.set(bar.symbol, ss); }
    const c = BigInt(bar.c);
    updateEMA12(ss, c); // seed ema12 with first close BEFORE pushing (so closes.length === 0 on first call)
    ss.closes.push(c);
  }

  // FIX #3: count all filled fills once per batch (not per bar, so fills with no bar are not missed)
  for (const f of batch.fills) {
    if (f.status === 'filled') cumFills++;
  }

  const eq = BigInt(batch.account.equity_quote_units);
  const seqN = Math.max(state.seq, 0);

  // FIX #8: Drawdown brake state machine
  if (eq > peakEq) peakEq = eq;
  const dd = peakEq > 0n ? Number(peakEq - eq) / Number(peakEq) : 0;
  if (dd > 0.18 && !ddFlat) {
    ddFlat = true;
    ddBars = 12;
  }
  // FIX #8: Only clear when countdown actually ends
  if (ddFlat && ddBars > 0) ddBars--;
  if (ddFlat && ddBars <= 0) ddFlat = false;

  // No orders during warm-up
  if (state.warmingUp) return orders;

  // FIX #4: Removed seq >= 71 flatten — harness handles flatten, we don't know total bars

  // FIX #1: state.positions is a Map — use .get(), .keys(), .qty, .cost
  const held: string[] = [...state.positions.keys()];
  const soldSet = new Set<string>();

  // 2. Exit checks every bar (fix #1, #7)
  for (const sym of held.sort()) {
    const st = symSt.get(sym);
    if (!st) continue;

    // m12 < -0.025 → sell (was -0.015, loosen to reduce whipsaw)
    const m12 = mRet(st, 12);
    if (!Number.isNaN(m12) && m12 < -0.025) {
      const pos = state.positions.get(sym)!;
      orders.push({ side: 'sell', symbol: sym, qty: pos.qty.toString(), max_slippage_bps: 150 });
      soldSet.add(sym);
      lastSold.set(sym, seqN); // fix #7: track cooldown
      continue;
    }

    // FIX #7: 8% cost stop-loss (was 6%)
    const pos = state.positions.get(sym);
    if (pos && pos.qty > 0n) {
      const val = state.value(sym, pos.qty);
      const cost = pos.cost;
      if (cost > 0n && val < BigInt(Math.floor(Number(cost) * 0.92))) { // more than 8% below cost
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty.toString(), max_slippage_bps: 150 });
        soldSet.add(sym);
        lastSold.set(sym, seqN); // fix #7: track cooldown
      }
    }
  }

  // FIX #8: Drawdown brake — sell everything, no buys during countdown
  if (ddFlat && ddBars > 0) {
    for (const sym of held.sort()) {
      if (!soldSet.has(sym)) {
        const pos = state.positions.get(sym)!;
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty.toString(), max_slippage_bps: 150 });
        soldSet.add(sym);
        lastSold.set(sym, seqN); // fix #7: track cooldown
      }
    }
    return orders;
  }

  // FIX #8: dd > 0.12 halves weights (for later use in sizing)
  const ddWeightFactor = dd > 0.12 ? 0.5 : 1;

  // FIX #1: Rebalance every 8 bars after seq >= 16 (was 4-bar, was seq >= 12)
  const isRebalance = seqN >= 16 && seqN % 8 === 0;

  if (isRebalance) {
    let picks: string[] = [];

    // FIX #6: guardrail buys respect soldSet, shortfall, weightRoom, cashLeft, 25 USDC
    if (cumFills < 8 && seqN >= 60) {
      // best m6 (even slightly negative)
      let best = '', bestM = -Infinity;
      for (const [sym, st] of symSt) {
        const m6 = mRet(st, 6);
        if (!Number.isNaN(m6) && m6 > bestM) { bestM = m6; best = sym; }
      }
      if (best) {
        picks = [best];
        // sell non-picks
        for (const sym of held.sort()) {
          if (!soldSet.has(sym) && sym !== best) {
            const pos = state.positions.get(sym)!;
            orders.push({ side: 'sell', symbol: sym, qty: pos.qty.toString(), max_slippage_bps: 150 });
            soldSet.add(sym);
            lastSold.set(sym, seqN); // fix #7: track cooldown
          }
        }
        // guardrail buy (respect cooldown)
        const lastSoldSeq = lastSold.get(best);
        if (lastSoldSeq === undefined || seqN - lastSoldSeq >= 8) {
          const cashLeft = { v: Number(state.cash) };
          const curQty = state.positions.get(best)?.qty ?? 0n;
          tryBuy(state, best, 0.10 * Number(eq), curQty, cashLeft, soldSet);
        }
      }
    } else if (cumFills < 8 && seqN >= 36) {
      // top 2 symbols with m6 > 0.002
      const cands: { sym: string; m6: number }[] = [];
      for (const [sym, st] of symSt) {
        const m6 = mRet(st, 6);
        if (!Number.isNaN(m6) && m6 > 0.002) cands.push({ sym, m6 });
      }
      cands.sort((a, b) => b.m6 - a.m6);
      picks = cands.slice(0, 2).map(c => c.sym);
      // sell non-picks (respect 8-bar min hold)
      for (const sym of held.sort()) {
        if (!soldSet.has(sym) && !picks.includes(sym)) {
          const lastSoldSeq = lastSold.get(sym) ?? 0;
          const barsHeld = seqN - lastSoldSeq;
          if (barsHeld >= 8) {
            const pos = state.positions.get(sym)!;
            orders.push({ side: 'sell', symbol: sym, qty: pos.qty.toString(), max_slippage_bps: 150 });
            soldSet.add(sym);
            lastSold.set(sym, seqN); // fix #7: track cooldown
          }
        }
      }
      // guardrail buys (respect cooldown)
      const cashLeft = { v: Number(state.cash) };
      for (const pSym of picks) {
        const lastSoldSeq = lastSold.get(pSym);
        if (lastSoldSeq !== undefined && seqN - lastSoldSeq < 8) continue;
        const curQty = state.positions.get(pSym)?.qty ?? 0n;
        tryBuy(state, pSym, 0.12 * Number(eq), curQty, cashLeft, soldSet);
      }
    } else {
      // ── Normal path: rank and pick (tightened) ──
      // FIX #3: compute breadth before picking
      let breadthCount = 0;
      for (const [, st] of symSt) {
        const m12 = mRet(st, 12);
        if (!Number.isNaN(m12) && m12 > 0) breadthCount++;
      }
      const breadth = symSt.size > 0 ? breadthCount / symSt.size : 0;
      const breadthGate = breadth < 0.43; // block new buys if < 3 of 7 have m12 > 0

      const scored: { sym: string; score: number; wm: number; m6: number; m12: number; rank: number; vol: number }[] = [];
      for (const [sym, st] of symSt) {
        const sc = symScore(st);
        const wm = weightedMomentum(st);
        const m6 = mRet(st, 6), m12 = mRet(st, 12);
        if (wm === null && Number.isNaN(sc)) continue;
        scored.push({ sym, score: Number.isNaN(sc) ? -Infinity : sc, wm: wm ?? 0, m6, m12, rank: 0, vol: symVol(st) ?? 0.01 });
      }
      scored.sort((a, b) => b.score - a.score || a.sym.localeCompare(b.sym));
      for (let i = 0; i < scored.length; i++) scored[i].rank = i + 1;

      // Entry stricter: score > 0.75 AND wm > 0.020 AND m6 > 0 AND m12 > 0 AND close > EMA12
      // FIX #4: stronger hysteresis — held + top 5 + wm > -0.005
      // FIX #8: vol skip — no NEW position if hourly vol > 0.035
      const picksNormal: string[] = [];
      for (const s of scored) {
        if (picksNormal.length >= 2) break;
        if (picksNormal.includes(s.sym)) continue;
        const st = symSt.get(s.sym)!;
        const curClose = Number(st.closes[st.closes.length - 1]);
        // Entry gate — only for NEW symbols; breadth gate applies
        const entryOK = !breadthGate && s.score > 0.75 && s.wm > 0.020 && s.m6 > 0 && s.m12 > 0 && curClose > st.ema12;
        // Hysteresis — for HELD symbols: rank <= 5 and weighted momentum > -0.005
        const hysteresis = held.includes(s.sym) && s.rank <= 5 && s.wm > -0.005;
        if (entryOK || hysteresis) picksNormal.push(s.sym);
      }

      // FIX #4: 8-bar minimum hold — do NOT sell a non-pick held symbol if held < 8 bars
      // Track min-hold: we approximate by checking lastSold cooldown
      const picksSet = new Set(picksNormal);
      for (const sym of held.sort()) {
        if (soldSet.has(sym)) continue;
        if (picksSet.has(sym)) continue; // already a pick, keep
        // Check minimum hold via cooldown
        const lastSoldSeq = lastSold.get(sym) ?? 0;
        const barsHeld = seqN - lastSoldSeq;
        if (barsHeld >= 8) {
          // Safe to sell as non-pick
          const pos = state.positions.get(sym)!;
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty.toString(), max_slippage_bps: 150 });
          soldSet.add(sym);
        }
        // else: still held, skip sell for now (will sell on next rebalance or if every-bar exit fires)
      }

      picks = picksNormal;

      // FIX #6: Smaller sizing — base 0.15, clamp 0.08..0.18, total max 0.50
      const equity = Number(eq);
      const rawWeights: { sym: string; w: number; isNew: boolean }[] = [];
      for (const sym of picks) {
        const st = symSt.get(sym)!;
        const v = symVol(st) || 0.01;
        // FIX #8: vol skip — no NEW position if vol > 0.035
        const volSkip = !held.includes(sym) && v > 0.035;
        const isNew = !held.includes(sym);
        if (volSkip) continue; // skip new position in high-vol symbol
        let w = 0.12 * (0.5 + 0.5 * breadth) * Math.pow(0.01 / Math.max(v, 0.01), 0.5);
        w = Math.max(0.06, Math.min(0.15, w));
        w *= ddWeightFactor;
        rawWeights.push({ sym, w, isNew });
      }

      // Scale to max 0.40 total (was 0.50)
      const effTotal = rawWeights.reduce((s, rw) => s + rw.w, 0);
      const scale = effTotal > 0.40 ? 0.40 / effTotal : 1;
      for (const rw of rawWeights) rw.w *= scale;

      // Churn threshold — tighten
      const churnThresh = 0.03 * equity;

      // Track cashLeft across buys, keep 2% of equity as buffer
      const cashLeft = { v: Number(state.cash) };
      for (const rw of rawWeights) {
        const sym = rw.sym;
        if (soldSet.has(sym)) continue;
        // FIX #7: cooldown — do not buy symbol sold in last 8 bars
        const lastSoldSeq = lastSold.get(sym);
        if (lastSoldSeq !== undefined && seqN - lastSoldSeq < 8) continue;
        const curQty = state.positions.get(sym)?.qty ?? 0n;
        const target = rw.w * equity;
        const curVal = state.value(sym, curQty);
        const shortfall = target - Number(curVal);

        if (shortfall <= churnThresh) {
          // Already near target or fresh pick: buy full target
          if (curVal < 1n) {
            tryBuy(state, sym, target, curQty, cashLeft, soldSet);
          }
        } else {
          tryBuy(state, sym, target, curQty, cashLeft, soldSet);
        }
      }
    }
  }

  // Sells first, then buys (fix #12)
  orders.sort((a: any, b: any) => {
    if (a.side === 'sell' && b.side === 'buy') return -1;
    if (a.side === 'buy' && b.side === 'sell') return 1;
    return a.symbol.localeCompare(b.symbol);
  });

  return orders;
}

runBars({
  onBatch(st: any, batch: any) { return onBatch(st, batch); },
}).catch(() => { process.exitCode = 1; });
