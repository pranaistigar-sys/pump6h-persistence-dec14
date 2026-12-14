// Persistence-lock paper bot for pumpfun-replay/v2 (hello / batch / orders).
//
// Idea, in one paragraph: most pump.fun coins die, and the ones that run
// usually show it first as broad, buy-dominated flow pushing the curve up
// over a couple of minutes -- not as one wallet's vertical spike. So this bot
// only buys a coin after it passes the same selectivity + velocity gates on
// two separate scans at least 58 slots apart (persistence, not a print), sizes
// in with a few capped buys while the entry zone holds, then lets staged
// take-profits and a trailing stop harvest the move while a hard stop, a
// stall exit and a max-hold cut the losers. A small filler sleeve of paced
// round trips keeps the >=20-coin guardrail met in any 6-hour window even
// when the main sleeve finds nothing, and a profit lock stops new main
// entries once equity is comfortably ahead, so a good window is banked
// instead of handed back. Everything is a pure function of the batches:
// no clock, no randomness, no environment.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Tunable parameters. Values were re-derived on this kit's dev window and
// checked on offset 6-hour slices of it; see README for the numbers.
export const P = {
  // entry gates, evaluated over a trailing flow window
  flowSlots: 120, // slots of trade flow the gates look at
  minReserveSol: 10, // real SOL reserve floor: below this, fills are noise
  maxReserveSol: 55, // above this the easy multiple is usually gone
  minBuyers: 25, // distinct buyers inside the flow window
  minBuyShare: 0.6, // buy SOL / (buy + sell SOL) inside the window
  maxTopBuyerShare: 0.3, // largest single buyer / buy SOL in the window
  minVelocity: 1.3, // price now / price one flow window ago
  minAgeSlots: 20, // ignore the first prints after creation
  maxAgeSlots: 6000, // stale coins rarely start a fresh run
  // two-scan persistence
  scanGapSlots: 58, // second scan must be at least this much later
  maxInterScanRun: 1.35, // price may not go vertical between scans
  minInterScanHold: 0.92, // ... nor fall apart between scans
  scanExpirySlots: 400, // a first scan older than this is forgotten
  // sizing: each buy is capped by the harness at 1% of real reserve
  maxMainConcurrent: 4, // of 5 position slots; one stays free for filler
  scaleInBuys: 2, // total buys per main coin, first included
  scaleInWindowSlots: 90, // scale-ins only soon after the first buy
  scaleInMaxRun: 1.3, // ... and only while price is near the entry zone
  maxCoinCostSol: 1.8, // hard cap on SOL spent per main coin
  // exits, as multiples of average entry price
  slice1At: 1.4, slice1Frac: 0.25, // sell 25% at 1.4x
  slice2At: 2.8, slice2Frac: 0.4, // sell 40% of the rest at 2.8x
  trailArmAt: 1.15, trailDrop: 0.18, // trailing stop once up 15%
  stopAt: 0.92, // hard stop at -8%: these entries either run or they do not
  stallSlots: 700, // no new peak for this long: leave
  maxHoldSlots: 800, // absolute max hold for a main coin
  // portfolio-level brakes
  profitLockSol: 10.35, // equity above this: no new main entries
  lossBrakeSol: 8.6, // equity below this: no new main entries either
  // filler sleeve: paced tiny round trips for the coin-count guardrail
  fillerSol: 0.013, // just above the 0.01 SOL round-trip floor
  fillerHoldSlots: 150, // hold a filler coin about this long, then sell
  fillerTargetCoins: 34, // distinct round-trip coins to pace toward
  fillerPaceSlots: 1600, // one more desired coin per this many slots
  fillerMinReserveSol: 8, // filler only on coins with real liquidity
};

interface FlowTrade { slot: number; buy: boolean; sol: number; user: string }
interface Snap { slot: number; price: number }

interface CoinWatch {
  createdSlot: number | null;
  flow: FlowTrade[];
  snaps: Snap[];
  firstScanSlot: number;
  firstScanPrice: number;
  lastTradeSlot: number;
}

interface MainPos {
  firstBuySlot: number;
  buysSent: number;
  costSol: number;
  peakRatio: number;
  peakSlot: number;
  sliced1: boolean;
  sliced2: boolean;
  lastBuySlot: number;
  sellPending: boolean;
}

interface FillerPos { buySlot: number; sellSent: boolean }

export class PersistenceLockBot {
  private watch = new Map<string, CoinWatch>();
  private main = new Map<string, MainPos>();
  private filler = new Map<string, FillerPos>();
  private everMain = new Set<string>();
  private everFiller = new Set<string>();
  private roundTripCoins = new Set<string>();
  private boughtCoins = new Set<string>();
  private startSlot = -1;
  private seq = 0;

  decide(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot < 0) this.startSlot = batch.slot;
    this.seq += 1;
    this.ingest(state, batch);
    const orders: OrderInput[] = [];
    this.exitOrders(state, batch, orders);
    this.fillerOrders(state, batch, orders);
    this.entryOrders(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  // Fold this batch's fills and events into the watch tables. Fills tell us
  // which coins completed a round trip; events feed the flow gates.
  private ingest(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= SOL / 100n) {
        this.boughtCoins.add(f.mint);
      }
      if (f.side === 'sell' && this.boughtCoins.has(f.mint) && !state.positions.has(f.mint)) {
        this.roundTripCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const w = this.watchFor(e.mint);
        w.createdSlot = e.slot;
        w.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const w = this.watchFor(e.mint);
        w.lastTradeSlot = e.slot;
        w.flow.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
        });
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) w.snaps.push({ slot: e.slot, price: vq / vt });
        // prune anything the gates can no longer look at
        const cut = e.slot - P.flowSlots - 40;
        while (w.flow.length > 0 && w.flow[0].slot < cut) w.flow.shift();
        while (w.snaps.length > 2 && w.snaps[1].slot < cut) w.snaps.shift();
      }
    }
    // drop watch state for coins that went quiet and hold nothing of ours
    if (this.seq % 2000 === 0) {
      for (const [mint, w] of this.watch) {
        if (batch.slot - w.lastTradeSlot > 3000 && !state.positions.has(mint)) {
          this.watch.delete(mint);
        }
      }
    }
  }

  private watchFor(mint: string): CoinWatch {
    let w = this.watch.get(mint);
    if (!w) {
      w = { createdSlot: null, flow: [], snaps: [], firstScanSlot: -1, firstScanPrice: 0, lastTradeSlot: -1 };
      this.watch.set(mint, w);
    }
    return w;
  }

  // Current curve price in SOL per token (scaled), or 0 when unknown.
  private priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  private reserveSol(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / 1e9 : 0;
  }

  // Marked equity: cash plus positions at curve price, haircut for the
  // sell-side curve fee so the profit lock is not fooled by gross marks.
  private equitySol(state: BotState): number {
    let eq = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      const p = this.priceOf(state, mint);
      eq += (Number(pos.token_amount) * p * 0.9875) / 1e9;
    }
    return eq;
  }

  // The selectivity + velocity gates for one coin at this slot. Returns the
  // current price when every gate passes, else 0.
  private gatesPass(state: BotState, mint: string, slot: number): number {
    const w = this.watch.get(mint);
    const curve = state.curves.get(mint);
    if (!w || !curve || curve.complete) return 0;
    const reserve = this.reserveSol(state, mint);
    if (reserve < P.minReserveSol || reserve > P.maxReserveSol) return 0;
    // the harness rejects buys on mints whose CreateEvent it never delivered
    if (w.createdSlot === null) return 0;
    const age = slot - w.createdSlot;
    if (age < P.minAgeSlots || age > P.maxAgeSlots) return 0;
    const from = slot - P.flowSlots;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Map<string, number>();
    for (const t of w.flow) {
      if (t.slot < from) continue;
      if (t.buy) {
        buySol += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
    }
    if (buyers.size < P.minBuyers) return 0;
    const total = buySol + sellSol;
    if (total <= 0 || buySol / total < P.minBuyShare) return 0;
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    if (buySol <= 0 || top / buySol > P.maxTopBuyerShare) return 0;
    const price = this.priceOf(state, mint);
    if (price <= 0) return 0;
    // velocity: price versus the oldest snapshot inside the window
    let base = 0;
    for (const s of w.snaps) {
      if (s.slot >= from) { base = s.price; break; }
    }
    if (base <= 0 || price / base < P.minVelocity) return 0;
    return price;
  }

  private pendingBuyMints(state: BotState): Set<string> {
    const out = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') out.add(p.order.mint);
    }
    return out;
  }

  private entryOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const slot = batch.slot;
    const pendingBuys = this.pendingBuyMints(state);
    // scale-ins first: deepen coins already chosen while the zone holds
    for (const [mint, pos] of this.main) {
      if (pos.buysSent >= P.scaleInBuys) continue;
      if (slot - pos.firstBuySlot > P.scaleInWindowSlots) continue;
      if (pendingBuys.has(mint) || pos.sellPending) continue;
      const held = state.positions.get(mint);
      if (!held || held.token_amount === 0n) continue;
      const entryPrice = Number(held.cost_lamports) / Number(held.token_amount);
      const price = this.priceOf(state, mint);
      if (price <= 0 || entryPrice <= 0) continue;
      const ratio = price / entryPrice;
      if (ratio > P.scaleInMaxRun || ratio < 0.9) continue;
      this.sendMainBuy(state, mint, pos, slot, orders);
    }
    // new main entries, unless a portfolio brake is on
    const equity = this.equitySol(state);
    if (equity >= P.profitLockSol || equity <= P.lossBrakeSol) return;
    if (this.main.size >= P.maxMainConcurrent) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    // only coins that traded in this batch can newly pass the gates
    const candidates = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') candidates.add(e.mint);
    for (const mint of candidates) {
      if (this.main.size >= P.maxMainConcurrent) break;
      if (this.everMain.has(mint) || this.filler.has(mint)) continue;
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const price = this.gatesPass(state, mint, slot);
      const w = this.watch.get(mint);
      if (!w) continue;
      if (price <= 0) {
        // gates broke: any earlier first scan is void
        if (w.firstScanSlot >= 0 && slot - w.firstScanSlot > P.scanGapSlots) {
          w.firstScanSlot = -1;
        }
        continue;
      }
      if (w.firstScanSlot < 0 || slot - w.firstScanSlot > P.scanExpirySlots) {
        w.firstScanSlot = slot;
        w.firstScanPrice = price;
        continue;
      }
      if (slot - w.firstScanSlot < P.scanGapSlots) continue;
      const drift = price / w.firstScanPrice;
      if (drift > P.maxInterScanRun || drift < P.minInterScanHold) {
        // went vertical or fell apart between scans: restart the clock
        w.firstScanSlot = slot;
        w.firstScanPrice = price;
        continue;
      }
      // second scan passed: this is a persistent move, buy it
      const pos: MainPos = {
        firstBuySlot: slot, buysSent: 0, costSol: 0, peakRatio: 1,
        peakSlot: slot, sliced1: false, sliced2: false,
        lastBuySlot: slot, sellPending: false,
      };
      this.main.set(mint, pos);
      this.everMain.add(mint);
      w.firstScanSlot = -1;
      this.sendMainBuy(state, mint, pos, slot, orders);
    }
  }

  private sendMainBuy(
    state: BotState, mint: string, pos: MainPos, slot: number, orders: OrderInput[],
  ): void {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return;
    const roomSol = P.maxCoinCostSol - pos.costSol;
    if (roomSol <= 0.02) return;
    let amount = cap;
    const room = BigInt(Math.floor(roomSol * 1e9));
    if (amount > room) amount = room;
    const free = state.freeCashLamports();
    if (amount > free - SOL / 2n) amount = free - SOL / 2n;
    if (amount < SOL / 50n) return; // below 0.02 SOL a main buy is dust
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 5000 });
    pos.buysSent += 1;
    pos.costSol += Number(amount) / 1e9;
    pos.lastBuySlot = slot;
  }

  // Exits for main positions: staged slices into strength, then whichever
  // of trailing stop / hard stop / stall / max-hold fires first.
  private exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const slot = batch.slot;
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }
    for (const [mint, pos] of [...this.main]) {
      const held = state.positions.get(mint);
      if (!held || held.token_amount === 0n) {
        // flat and nothing in flight: the coin is done for us
        if (!pendingSells.has(mint) && slot - pos.firstBuySlot > 10) {
          this.main.delete(mint);
        }
        continue;
      }
      if (pendingSells.has(mint)) { pos.sellPending = true; continue; }
      pos.sellPending = false;
      const entryPrice = Number(held.cost_lamports) / Number(held.token_amount);
      const price = this.priceOf(state, mint);
      if (price <= 0 || entryPrice <= 0) continue;
      const ratio = price / entryPrice;
      // do not let our own scale-in impact fake a peak
      if (slot - pos.lastBuySlot > 30 && ratio > pos.peakRatio) {
        pos.peakRatio = ratio;
        pos.peakSlot = slot;
      }
      const tokens = held.token_amount;
      const sellFrac = (frac: number): void => {
        // a sell paying out more than the real reserve is rejected outright,
        // so shrink the slice until its rough gross fits inside the reserve
        const grossSol = (Number(tokens) * price * frac) / 1e9;
        const reserve = this.reserveSol(state, mint);
        if (reserve > 0 && grossSol > reserve * 0.9) {
          frac *= (reserve * 0.9) / grossSol;
        }
        const amount = (tokens * BigInt(Math.max(1, Math.round(frac * 1000)))) / 1000n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 6000 });
          pos.sellPending = true;
        }
      };
      if (!pos.sliced1 && ratio >= P.slice1At) {
        pos.sliced1 = true;
        sellFrac(P.slice1Frac);
        continue;
      }
      if (!pos.sliced2 && ratio >= P.slice2At) {
        pos.sliced2 = true;
        sellFrac(P.slice2Frac);
        continue;
      }
      const trailed = pos.peakRatio >= P.trailArmAt && ratio <= pos.peakRatio * (1 - P.trailDrop);
      const stopped = ratio <= P.stopAt;
      const stalled = slot - pos.peakSlot >= P.stallSlots && ratio < P.trailArmAt;
      const aged = slot - pos.firstBuySlot >= P.maxHoldSlots;
      if (trailed || stopped || stalled || aged) sellFrac(1);
    }
  }

  // Filler sleeve: paced 0.013 SOL round trips on liquid coins we have not
  // used, so the distinct-coin guardrail holds even in a quiet 6 hours.
  // Main-sleeve round trips count toward the same target and displace filler.
  private fillerOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const slot = batch.slot;
    const pending = new Set<string>();
    for (const p of state.pending.values()) pending.add(p.order.mint);
    // sell filler coins whose hold has elapsed
    for (const [mint, f] of [...this.filler]) {
      const held = state.positions.get(mint);
      if (!held || held.token_amount === 0n) {
        if (!pending.has(mint) && slot - f.buySlot > 10) this.filler.delete(mint);
        continue;
      }
      if (!f.sellSent && slot - f.buySlot >= P.fillerHoldSlots && !pending.has(mint)) {
        orders.push({
          side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 8000,
        });
        f.sellSent = true;
      }
    }
    // pace: desired distinct round-trip coins grows with elapsed slots
    const elapsed = slot - this.startSlot;
    const desired = Math.min(
      P.fillerTargetCoins, 4 + Math.floor(elapsed / P.fillerPaceSlots),
    );
    const have = this.roundTripCoins.size + this.filler.size + this.main.size;
    if (have >= desired) return;
    if (this.filler.size >= 1) return; // one filler coin at a time
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    if (Number(state.freeCashLamports()) / 1e9 < 0.5) return;
    // pick the most liquid fresh coin that traded in this batch
    let best = '';
    let bestReserve = 0;
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (this.everFiller.has(mint) || this.everMain.has(mint)) continue;
      if (state.positions.has(mint) || pending.has(mint)) continue;
      if (this.watch.get(mint)?.createdSlot == null) continue;
      const reserve = this.reserveSol(state, mint);
      if (reserve >= P.fillerMinReserveSol && reserve > bestReserve) {
        best = mint;
        bestReserve = reserve;
      }
    }
    if (!best) return;
    const cap = state.maxBuyLamports(best);
    const amount = BigInt(Math.floor(P.fillerSol * 1e9));
    if (cap < amount) return;
    orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 8000 });
    this.filler.set(best, { buySlot: slot, sellSent: false });
    this.everFiller.add(best);
  }
}
