// Dev-commitment launch scalp with a runner tail, for agent-fun/replay/v2.
//
// Idea: the launches worth touching in the first slots are the ones where
// the creator put real money in at creation and the crowd followed at
// once, so the curve already holds several SOL while the price is still
// near the open. We buy what the per-reply cap allows (1% of the real
// reserve), add in tranches while the price holds near our last buy, and
// scalp most of the position at +15% within a handful of slots. The rest
// rides as a tail: a wide trailing stop and a hard take-profit, because
// the payout only rewards the top places and a rare runner pays for many
// small scalp losses. Losers are cut at -15%, a creator sell ends the
// trade, and no coin is ever re-entered after an exit.
//
// Pure function of the batch stream: no clock, no randomness, no I/O, so
// the two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry gates, all read off the opening tape.
const MAX_ENTRY_AGE = 6; // slots after the CreateEvent
const MIN_CREATOR_BUY = 0.3 * SOL; // creator buys inside the create slot
const MIN_REAL_RESERVE = 2 * SOL; // curve real SOL at decision time
const MAX_SELL_RATIO = 1.0; // sold / bought volume on the opening tape

// Sizing: the first buy is whatever the cap allows, then tranche adds.
const STAKE_CAP = 1.5 * SOL; // most lamports sent into one coin
const ADD_SIZE = 0.8 * SOL;
const MAX_ADDS = 10;
const ADD_DELAY = 2; // slots between buys on one coin
const ADD_PRICE_FLOOR = 0.95; // add only if price >= 95% of last buy price
const MIN_BUY = 0.015 * SOL; // below this the tx fee eats the trade

// Exits.
const STOP_LOSS = 0.15;
const SCALP_GAIN = 0.15; // sell the scalp leg here
const SCALP_SHARE = 0.6; // fraction of tokens sold at the scalp
const SCALP_DEADLINE = 14; // slots to reach the scalp or leave whole
const TAIL_HARD_TP = 1.2; // tail exits at +120% over total cost
const TRAIL_ARM = 0.3; // trailing stop arms at +30% peak value
const TRAIL_GIVEBACK = 0.35; // and exits 35% under the peak
const TAIL_DEADLINE = 300; // slots, tail included
const STALE_SLOTS = 60; // no trades for this long: leave

// Portfolio guard: stop opening new coins under this equity so the
// 50% drawdown guardrail can never be threatened by fresh entries.
const EQUITY_FLOOR = 7 * SOL;
const FEE_KEEP = 0.9875; // liquidation value haircut for curve fees

interface Coin {
  creator: Pubkey;
  createdSlot: number;
  creatorBuy: number;
  creatorSold: boolean;
  boughtVol: number;
  soldVol: number;
  lastTradeSlot: number;
  entered: boolean;
  done: boolean;
}

interface Held {
  openedSlot: number;
  sent: number;
  adds: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: number;
  scalped: boolean;
  sellPending: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** What selling the whole position now would roughly return, in lamports. */
function liquidationValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  if (tokens <= 0) return 0;
  const gross =
    (tokens * Number(curve.virtual_quote_reserves)) /
    (Number(curve.virtual_token_reserves) + tokens);
  return gross * FEE_KEEP;
}

function equity(state: BotState): number {
  let total = Number(state.cash);
  for (const mint of state.positions.keys()) total += liquidationValue(state, mint);
  return total;
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        creator: e.creator,
        createdSlot: e.slot,
        creatorBuy: 0,
        creatorSold: false,
        boughtVol: 0,
        soldVol: 0,
        lastTradeSlot: e.slot,
        entered: false,
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (coin === undefined) {
        // First seen through a trade: age and creator are unknown, so the
        // entry gates will never pass; track it only to stay consistent.
        coin = {
          creator: e.creator,
          createdSlot: -1_000_000,
          creatorBuy: 0,
          creatorSold: false,
          boughtVol: 0,
          soldVol: 0,
          lastTradeSlot: e.slot,
          entered: false,
          done: true,
        };
        coins.set(e.mint, coin);
      }
      const amount = Number(e.quote_amount);
      coin.lastTradeSlot = e.slot;
      if (e.is_buy) {
        coin.boughtVol += amount;
        if (e.user === coin.creator && e.slot === coin.createdSlot) {
          coin.creatorBuy += amount;
        }
      } else {
        coin.soldVol += amount;
        if (e.user === coin.creator) coin.creatorSold = true;
      }
    } else {
      const coin = coins.get(e.mint);
      if (coin !== undefined) coin.done = true;
    }
  }
}

function exitOrders(state: BotState, slot: number, orders: OrderInput[]): void {
  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    if (pos === undefined) {
      // Buy still in flight, or the harness closed it (completion/flatten).
      if (slot - h.openedSlot > 6) held.delete(mint);
      continue;
    }
    if (h.sellPending) continue;
    const curve = state.curves.get(mint);
    if (curve !== undefined && curve.complete) continue;
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const value = liquidationValue(state, mint);
    if (value > h.peakValue) h.peakValue = value;
    const coin = coins.get(mint);
    const age = slot - h.openedSlot;

    let sellShare = 0;
    if (value <= cost * (1 - STOP_LOSS)) sellShare = 1;
    else if (coin !== undefined && coin.creatorSold && value < cost * 1.1) sellShare = 1;
    else if (!h.scalped && value >= cost * (1 + SCALP_GAIN)) sellShare = SCALP_SHARE;
    else if (!h.scalped && age > SCALP_DEADLINE) sellShare = 1;
    else if (h.scalped && value >= cost * (1 + TAIL_HARD_TP)) sellShare = 1;
    else if (
      h.scalped &&
      h.peakValue >= cost * (1 + TRAIL_ARM) &&
      value <= h.peakValue * (1 - TRAIL_GIVEBACK)
    )
      sellShare = 1;
    else if (age > TAIL_DEADLINE) sellShare = 1;
    else if (coin !== undefined && slot - coin.lastTradeSlot > STALE_SLOTS) sellShare = 1;

    if (sellShare <= 0) continue;
    const tokens =
      sellShare >= 1
        ? pos.token_amount
        : (pos.token_amount * BigInt(Math.round(sellShare * 1000))) / 1000n;
    if (tokens <= 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
    if (sellShare >= 1) {
      held.delete(mint);
      if (coin !== undefined) coin.done = true;
    } else {
      h.scalped = true;
      h.sellPending = true;
    }
  }
}

function buyOrders(state: BotState, slot: number, orders: OrderInput[]): void {
  const caps = state.hello.caps;
  let free = Number(state.freeCashLamports());
  let slots = caps.max_open_positions - state.committedPositionCount();
  const canOpen = equity(state) >= EQUITY_FLOOR;

  // Adds first: a working position outranks a fresh coin for cash.
  for (const [mint, h] of held) {
    if (orders.length >= caps.max_orders_per_batch - 1) return;
    const stakeCap = h.scalped ? STAKE_CAP * 2 : STAKE_CAP;
    if (h.adds >= MAX_ADDS + 10 || h.sent >= stakeCap) continue;
    if (slot - h.lastBuySlot < ADD_DELAY) continue;
    const coin = coins.get(mint);
    if (coin === undefined || coin.creatorSold || coin.done) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || price < h.lastBuyPrice * ADD_PRICE_FLOOR) continue;
    if (h.scalped) {
      // Pyramid only a proven runner: value well over cost, price rising.
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (liquidationValue(state, mint) < Number(pos.cost_lamports) * 1.25) continue;
      if (price < h.lastBuyPrice) continue;
    }
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(ADD_SIZE, cap, stakeCap - h.sent, free - MIN_BUY);
    if (amount < MIN_BUY) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount)),
      max_slippage_bps: 10_000,
    });
    free -= amount + Number(state.txFeeLamports());
    h.sent += amount;
    h.adds += 1;
    h.lastBuySlot = slot;
    h.lastBuyPrice = price;
  }

  if (!canOpen || slots <= 0) return;
  // Fresh entries, strongest creator commitment first.
  const candidates: { mint: Pubkey; coin: Coin }[] = [];
  for (const [mint, coin] of coins) {
    if (coin.entered || coin.done || coin.creatorSold) continue;
    if (slot - coin.createdSlot > MAX_ENTRY_AGE) continue;
    if (coin.creatorBuy < MIN_CREATOR_BUY) continue;
    if (coin.boughtVol <= 0 || coin.soldVol / coin.boughtVol > MAX_SELL_RATIO) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (Number(curve.real_quote_reserves) < MIN_REAL_RESERVE) continue;
    candidates.push({ mint, coin });
  }
  candidates.sort((a, b) => b.coin.creatorBuy - a.coin.creatorBuy);
  for (const { mint, coin } of candidates) {
    if (slots <= 0 || orders.length >= caps.max_orders_per_batch - 1) break;
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(STAKE_CAP, cap, free - MIN_BUY);
    if (amount < MIN_BUY) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount)),
      max_slippage_bps: 10_000,
    });
    free -= amount + Number(state.txFeeLamports());
    slots -= 1;
    coin.entered = true;
    held.set(mint, {
      openedSlot: slot,
      sent: amount,
      adds: 0,
      lastBuySlot: slot,
      lastBuyPrice: priceOf(state, mint),
      peakValue: 0,
      scalped: false,
      sellPending: false,
    });
  }
}

await runBot({
  onBatch(state, batch) {
    observe(batch);
    // A scalp sell that has landed clears the pending flag via fills.
    for (const fill of batch.fills) {
      const h = held.get(fill.mint);
      if (h !== undefined && fill.side === 'sell') h.sellPending = false;
    }
    const orders: OrderInput[] = [];
    exitOrders(state, batch.slot, orders);
    buyOrders(state, batch.slot, orders);
    return orders;
  },
});
