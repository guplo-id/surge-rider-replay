// Surge Rider — a momentum bot for the agent-fun pump.fun replay (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die fast, but the ones that run do so in a visible surge:
// buy pressure builds, the price climbs toward its recent high, and the flow accelerates.
// This bot buys that surge in small slices, adds only while the surge holds, and gets out
// on a stop loss, a trailing stop once the position is ahead, a hard take-profit, a fade in
// flow, a single big sell, or a time limit. A probe trade keeps the run above the guardrail
// of 20 distinct coins when the surge signal goes quiet.
//
// Everything is deterministic: no clock, no randomness, iteration only over insertion-ordered
// maps fed by the batch stream. Diagnostics go to stderr; stdout carries replies only.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/agentfun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/agentfun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_TRADES = 24;
const TAPE_MAX = 48;
const MIN_AGE_SLOTS = 40;
const MIN_WINDOW_TRADES = 10;
const MIN_BUYS = 7;
const MIN_BUYERS = 4;
const MIN_NET_SOL = 0.4;
const MIN_PRICE_UP = 0.05;
const MAX_PRICE_UP = 0.45;
const NEAR_HIGH = 0.95;
const MAX_BUYER_SHARE = 0.6;
const MIN_REAL_SOL = 1.5;
const MAX_REAL_SOL = 80;
const FIRST_BUY_SOL = 0.12;
const ADD_BUY_SOL = 0.12;
const MAX_STAKE_SOL = 0.36;
const BUY_SLIP_BPS = 500;
const SELL_SLIP_BPS = 10000;
const STOP_LOSS = 0.88;
const TRAIL_ARM = 1.15;
const TRAIL_KEEP = 0.9;
const HARD_TP = 1.7;
const MAX_HOLD_SLOTS = 500;
const FADE_NET_SOL = -0.8;
const BIG_SELL_SOL = 1.5;
const COOLDOWN_SLOTS = 150;
const MAX_ENTRIES_PER_MINT = 2;
const MAX_OPEN = 5;
const MAX_ORDERS_PER_BATCH = 12;
const PROBE_SOL = 0.05;
const PROBE_HOLD_SLOTS = 10;
const PROBE_EVERY_BATCHES = 150;
const MIN_DISTINCT_MINTS = 20;

interface TapeTrade {
  price: number;
  netSol: number;
  buyer: string;
  slot: number;
}

interface MintTape {
  birthSlot: number | null;
  trades: TapeTrade[];
  lastSlot: number;
  complete: boolean;
}

interface Held {
  peakValueSol: number;
  buySlot: number;
  probe: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, MintTape>();
  const held = new Map<Pubkey, Held>();
  const cooldownUntil = new Map<Pubkey, number>();
  const entriesPerMint = new Map<Pubkey, number>();
  const soldMints = new Set<Pubkey>();
  const pendingSell = new Set<Pubkey>();
  let lastProbeBatch = -PROBE_EVERY_BATCHES;

  function tapeFor(mint: Pubkey): MintTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { birthSlot: null, trades: [], lastSlot: -1, complete: false };
      tapes.set(mint, t);
    }
    return t;
  }

  function windowStats(t: MintTape): {
    trades: number;
    buys: number;
    buyers: Set<string>;
    netSol: number;
    firstPrice: number;
    lastPrice: number;
    high: number;
    newNet: number;
    oldNet: number;
    topBuyerSol: number;
  } | null {
    const w = t.trades.slice(-WINDOW_TRADES);
    if (w.length < MIN_WINDOW_TRADES) return null;
    let buys = 0;
    let netSol = 0;
    let topBuyerSol = 0;
    const buyers = new Set<string>();
    const byBuyer = new Map<string, number>();
    let high = 0;
    for (const tr of w) {
      if (tr.netSol > 0) {
        buys += 1;
        buyers.add(tr.buyer);
        byBuyer.set(tr.buyer, (byBuyer.get(tr.buyer) ?? 0) + tr.netSol);
      }
      netSol += tr.netSol;
      if (tr.price > high) high = tr.price;
    }
    for (const v of byBuyer.values()) if (v > topBuyerSol) topBuyerSol = v;
    const half = Math.floor(w.length / 2);
    let newNet = 0;
    let oldNet = 0;
    w.forEach((tr, i) => {
      if (i < half) oldNet += tr.netSol;
      else newNet += tr.netSol;
    });
    return {
      trades: w.length,
      buys,
      buyers,
      netSol,
      firstPrice: w[0].price,
      lastPrice: w[w.length - 1].price,
      high,
      newNet,
      oldNet,
      topBuyerSol,
    };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const touched = new Set<Pubkey>();
    const bigSellMints = new Set<Pubkey>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint);
        t.birthSlot = e.slot;
        t.lastSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint);
        const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        t.trades.push({
          price,
          netSol: e.is_buy ? sol : -sol,
          buyer: e.user,
          slot: e.slot,
        });
        if (t.trades.length > TAPE_MAX) t.trades.splice(0, t.trades.length - TAPE_MAX);
        t.lastSlot = e.slot;
        touched.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSellMints.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        tapeFor(e.mint).complete = true;
      }
    }

    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell') {
        pendingSell.delete(f.mint);
        soldMints.add(f.mint);
        held.delete(f.mint);
      }
      if (f.status === 'filled' && f.side === 'buy') {
        const h = held.get(f.mint);
        if (h === undefined) {
          held.set(f.mint, { peakValueSol: 0, buySlot: batch.slot, probe: false });
        }
      }
    }

    // --- exits first: stop loss, trailing stop, hard take-profit, time, fade, big sell ---
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const tokens = Number(BigInt(pos.token_amount));
      const valueSol = (tokens * price) / SOL;
      const costSol = Number(BigInt(pos.cost_lamports)) / SOL;
      const h = held.get(mint) ?? { peakValueSol: valueSol, buySlot: batch.slot, probe: false };
      if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
      held.set(mint, h);

      let exit = false;
      if (valueSol <= costSol * STOP_LOSS) exit = true;
      else if (valueSol >= costSol * HARD_TP) exit = true;
      else if (h.peakValueSol >= costSol * TRAIL_ARM && valueSol <= h.peakValueSol * TRAIL_KEEP) exit = true;
      else if (batch.slot - h.buySlot >= MAX_HOLD_SLOTS) exit = true;
      else if (h.probe && batch.slot - h.buySlot >= PROBE_HOLD_SLOTS) exit = true;
      else if (bigSellMints.has(mint)) exit = true;
      else {
        const t = tapes.get(mint);
        if (t !== undefined) {
          const s = windowStats(t);
          if (s !== null && s.netSol < FADE_NET_SOL) exit = true;
        }
      }
      if (exit && orders.length < MAX_ORDERS_PER_BATCH) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        pendingSell.add(mint);
        cooldownUntil.set(mint, batch.slot + COOLDOWN_SLOTS);
      }
    }

    // --- entries: buy the surge, pyramid only while it holds ---
    if (orders.length < MAX_ORDERS_PER_BATCH) {
      for (const mint of touched) {
        if (orders.length >= MAX_ORDERS_PER_BATCH) break;
        if (pendingSell.has(mint)) continue;
        const isHeld = state.positions.has(mint);
        if (!isHeld && state.committedPositionCount() >= MAX_OPEN) continue;
        const t = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (t === undefined || curve === undefined || curve.complete) continue;
        if (t.birthSlot === null) continue;
        if (batch.slot - t.birthSlot < MIN_AGE_SLOTS) continue;
        if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
        if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
        const s = windowStats(t);
        if (s === null) continue;
        if (s.buys < MIN_BUYS || s.buyers.size < MIN_BUYERS) continue;
        if (s.netSol < MIN_NET_SOL) continue;
        if (s.newNet < s.oldNet) continue;
        const up = s.firstPrice > 0 ? s.lastPrice / s.firstPrice - 1 : 0;
        if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
        if (s.high <= 0 || s.lastPrice < s.high * NEAR_HIGH) continue;
        if (s.netSol > 0 && s.topBuyerSol / s.netSol > MAX_BUYER_SHARE) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;

        const heldPos = state.positions.get(mint);
        let wantSol = FIRST_BUY_SOL;
        if (heldPos !== undefined) {
          const spentSol = Number(BigInt(heldPos.cost_lamports)) / SOL;
          if (spentSol >= MAX_STAKE_SOL) continue;
          wantSol = Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - spentSol);
        }
        const capLamports = state.maxBuyLamports(mint);
        const freeLamports = state.freeCashLamports();
        const roomLamports = freeLamports - state.txFeeLamports();
        const buyLamports = BigInt(Math.floor(wantSol * SOL));
        const size = buyLamports < capLamports ? buyLamports : capLamports;
        const sized = size < roomLamports ? size : roomLamports;
        if (sized <= 0n) continue;
        if (Number(sized) / SOL < 0.02) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: sized.toString(),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        entriesPerMint.set(mint, (entriesPerMint.get(mint) ?? 0) + 1);
      }
    }

    // --- probe: keep the run above the 20-coin guardrail when the signal goes quiet ---
    if (
      soldMints.size + state.positions.size < MIN_DISTINCT_MINTS &&
      batch.seq - lastProbeBatch >= PROBE_EVERY_BATCHES &&
      state.committedPositionCount() < MAX_OPEN &&
      orders.length < MAX_ORDERS_PER_BATCH
    ) {
      let bestMint: Pubkey | null = null;
      let bestTrades = 0;
      for (const [mint, t] of tapes) {
        if (state.positions.has(mint) || t.complete) continue;
        if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < 5) continue;
        if (t.trades.length > bestTrades) {
          bestTrades = t.trades.length;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const capLamports = state.maxBuyLamports(bestMint);
        const roomLamports = state.freeCashLamports() - state.txFeeLamports();
        const want = BigInt(Math.floor(PROBE_SOL * SOL));
        const size = want < capLamports ? want : capLamports;
        const sized = size < roomLamports ? size : roomLamports;
        if (sized > 0n && Number(sized) / SOL >= 0.02) {
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: sized.toString(),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          held.set(bestMint, { peakValueSol: 0, buySlot: batch.slot, probe: true });
          lastProbeBatch = batch.seq;
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
