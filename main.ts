// Quiet Breakout III — selective momentum bot for pump.fun bonding curves.
//
// Idea: most new coins die quietly; a minority show a clean, buyer-led
// breakout in their first minutes. We only buy that minority, in small
// size, and we leave quickly: fixed take-profit, hard stop, a trailing
// stop once a trade has worked, and a time stop so a slot in the
// five-position book is never parked in a coin that stopped moving.
//
// Deterministic: no clock, no randomness; every decision is a pure
// function of the batches seen so far. One entry per mint, ever, so the
// round-trip guardrail is met by breadth rather than churn.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const P = {
  stakeSol: 0.06,          // target buy size (capped by the 1%-of-reserve rule)
  minStakeSol: 0.015,      // never bother below this (guardrail needs 0.01)
  minRealSol: 4,           // curve must already hold this much real SOL
  minAgeSlots: 80,         // let the first prints settle
  maxAgeSlots: 450,        // breakouts we trust happen early (~3 min)
  lookbackSlots: 320,      // momentum measured over roughly this window
  minMomentum: 0.05,       // price up at least this fraction over lookback
  maxMomentum: 2.2,        // already vertical: too late, skip
  minTrades: 14,
  minBuyers: 3,
  minBuyShare: 0.62,       // buy volume share over the lookback window
  maxPullback: 0.1,        // price may sit this far below its peak, no more
  maxFromBirth: 1.6,       // price vs first print; beyond this it is extended
  takeProfit: 0.5,
  stopLoss: -0.09,
  trailArm: 0.15,          // trailing stop arms after this gain
  trailDrop: 0.14,         // ...and exits this far below the peak price
  timeStopSlots: 250,
  maxBuys: 70,
  equityBrakeSol: 9.25,    // stop opening new trades below this equity
  buySlippageBps: 300,
  sellSlippageBps: 3500,
};

interface Print { slot: number; price: number; buySol: number; sellSol: number }
interface Coin {
  born: number;
  firstPrice: number;
  peak: number;
  prints: Print[];
  buyers: Set<string>;
  trades: number;
  entered: boolean;
  entrySlot: number;
  entryPrice: number;
  peakSinceEntry: number;
  exitSent: boolean;
}

const coins = new Map<string, Coin>();
let startSlot = -1;
let buysSent = 0;
let orderSeq = 0;
const sentOrders = new Map<string, { mint: string; side: string }>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinFor(mint: string, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      born: slot, firstPrice: price, peak: price, prints: [], buyers: new Set(),
      trades: 0, entered: false, entrySlot: -1, entryPrice: 0,
      peakSinceEntry: 0, exitSent: false,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const elapsed = batch.slot - startSlot;
    for (const f of batch.fills) {
      const sent = sentOrders.get(f.client_id);
      if (!sent) continue;
      sentOrders.delete(f.client_id);
      const c = coins.get(sent.mint);
      if (!c) continue;
      if (sent.side === 'buy') {
        if (f.status === 'filled' && BigInt(f.token_amount) > 0n) {
          c.entryPrice = Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount));
          c.peakSinceEntry = c.entryPrice;
          c.entrySlot = batch.slot;
        } else { c.entered = false; buysSent -= 1; }
      } else if (f.status !== 'filled') c.exitSent = false;
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // Fold this batch's trades into per-coin statistics.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinFor(e.mint, batch.slot, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const c = coinFor(e.mint, batch.slot, price);
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        c.trades += 1;
        if (e.is_buy) c.buyers.add(e.user);
        if (price > c.peak) c.peak = price;
        c.prints.push({ slot: batch.slot, price, buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol });
        // Keep only the window we reason about, plus one anchor print.
        while (c.prints.length > 2 && c.prints[1].slot < batch.slot - P.lookbackSlots - 60) c.prints.shift();
        touched.add(e.mint);
      }
    }

    // Equity estimate for the drawdown brake.
    let equity = Number(state.cash) / 1e9;
    for (const [mint, hold] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += Number(hold.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / 1e9;
    }
    const brakeOn = equity < P.equityBrakeSol;

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, hold] of state.positions) {
      if (orders.length >= cap) break;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.exitSent) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (c.entryPrice <= 0) { c.entryPrice = price; c.peakSinceEntry = price; c.entrySlot = batch.slot; }
      if (price > c.peakSinceEntry) c.peakSinceEntry = price;
      const gain = price / c.entryPrice - 1;
      const held = batch.slot - c.entrySlot;
      const trailHit = c.peakSinceEntry / c.entryPrice - 1 >= P.trailArm
        && price <= c.peakSinceEntry * (1 - P.trailDrop);
      if (gain >= P.takeProfit || gain <= P.stopLoss || trailHit || held >= P.timeStopSlots) {
        const sid = `s${++orderSeq}`; sentOrders.set(sid, { mint, side: 'sell' }); orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: P.sellSlippageBps, client_id: sid });
        c.exitSent = true;
      }
    }

    // ---- entries ----
    // Late in the window, if breadth is still short of the guardrail,
    // accept a weaker breakout rather than finish under 20 round trips.
    const relax = buysSent < 24 && elapsed > 26000 ? 0.55
      : buysSent < 24 && elapsed > 16000 ? 0.75 : 1;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    if (!brakeOn && buysSent < P.maxBuys) {
      // Rank this batch's candidates by momentum so the best breakout
      // wins a scarce slot, not merely the first one printed.
      const ranked: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.entered) continue;
        const age = batch.slot - c.born;
        if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
        if (Number(curve.real_quote_reserves) / 1e9 < P.minRealSol * relax) continue;
        if (c.trades < P.minTrades * relax || c.buyers.size < P.minBuyers * relax) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || c.firstPrice <= 0) continue;
        if (price / c.firstPrice > P.maxFromBirth) continue;
        if (price < c.peak * (1 - P.maxPullback)) continue;
        const anchor = c.prints.find((p) => p.slot >= batch.slot - P.lookbackSlots) ?? c.prints[0];
        if (!anchor || anchor.price <= 0) continue;
        const momentum = price / anchor.price - 1;
        if (momentum < P.minMomentum * relax || momentum > P.maxMomentum) continue;
        let buyVol = 0, sellVol = 0;
        for (const p of c.prints) if (p.slot >= batch.slot - P.lookbackSlots) { buyVol += p.buySol; sellVol += p.sellSol; }
        const share = buyVol + sellVol > 0 ? buyVol / (buyVol + sellVol) : 0;
        if (share < P.minBuyShare - (1 - relax) * 0.15) continue;
        ranked.push({ mint, score: momentum * share });
      }
      ranked.sort((a, b) => b.score - a.score);

      for (const { mint } of ranked) {
        if (orders.length >= cap || slots <= 0 || buysSent >= P.maxBuys) break;
        const capLamports = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(P.stakeSol * 1e9));
        const amount = capLamports < want ? capLamports : want;
        if (amount < BigInt(Math.round(P.minStakeSol * 1e9))) continue;
        if (free < amount + tx) continue;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint)!;
        const bid = `b${++orderSeq}`; sentOrders.set(bid, { mint, side: 'buy' }); orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps, client_id: bid });
        c.entered = true;
        c.entrySlot = batch.slot;
        c.entryPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        c.peakSinceEntry = c.entryPrice;
        free -= amount + tx;
        slots -= 1;
        buysSent += 1;
      }
    }
    return orders;
  },
});
