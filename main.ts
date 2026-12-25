// Breadth crowd-dip press with a profit-lock ladder, for agent-fun/replay/v2.
//
// Att1 of this entry scalped only brand-new launches in their first slots
// and was out again within minutes: 138 fills, +0.035 SOL. The paid line
// on the practice board sits near +18 SOL with ten times the fills, so
// the gap is breadth, size and hold time, not entry precision. This
// version therefore presses established curves instead: a coin becomes
// interesting once its real reserve is inside an 8-90 SOL band, at least
// sixteen distinct buyers have shown up, and the price has dipped
// 7-38% under its peak while recent buy flow still dominates sell flow
// (a crowd dip), or it is pressing its peak on heavy recent inflow.
// A creator dump and single-buyer concentration both veto an entry.
//
// Sizing is clip based: the per-reply cap is 1% of real reserve, so a
// position is built by adding a clip every couple of slots while the
// crowd keeps buying, up to 3 SOL per coin, across as many concurrent
// coins as the position cap allows. Exits bank 45% at +70%, then let
// the rest run behind a trailing stop armed at +90% with a hard take
// profit at +350%; losers are cut at -20% and a creator dump ends the
// trade. Re-entry is allowed after a cooldown, because a curve that
// dips twice with the crowd still present is two trades, not one.
//
// Pure function of the batch stream: no clock, no randomness, no I/O, so
// the two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry gates on an established curve.
const MIN_RESERVE = 8 * SOL;
const MAX_RESERVE = 90 * SOL;
const MIN_BUYERS = 16;
const DIP_MIN = 0.07; // price at most 93% of peak
const DIP_MAX = 0.38; // and at least 62% of peak: deeper is a collapse
const PRESS_BAND = 0.97; // near-peak press entry needs price >= 97% of peak
const FLOW_WINDOW = 120; // slots of recent flow kept per coin
const MIN_RECENT_BUY = 1.2 * SOL; // recent buy volume to call it a crowd
const FLOW_RATIO = 1.15; // recent buys must beat recent sells by this
const MAX_BUYER_SHARE = 0.38; // concentration veto on lifetime buy volume
const CREATOR_SELL_VETO = 0.5 * SOL; // creator sold this much: never enter
const REENTRY_COOLDOWN = 400; // slots after an exit before re-entering

// Sizing: clips under the per-reply cap, compounding into proven crowds.
const STAKE_CAP = 3 * SOL;
const CLIP = 0.45 * SOL;
const MAX_CLIPS = 14;
const CLIP_DELAY = 2; // slots between buys on one coin
const MIN_BUY = 0.02 * SOL;

// Exits.
const STOP_LOSS = 0.2;
const BANK_GAIN = 0.7; // bank this share of tokens at +70%
const BANK_SHARE = 0.45;
const TRAIL_ARM = 0.9; // trailing stop arms at +90% peak value
const TRAIL_GIVEBACK = 0.32; // exits 32% under the peak
const HARD_TP = 3.5; // +350% over cost
const TIME_STOP = 9000; // slots (~1h) maximum hold
const STALE_SLOTS = 900; // no trades for this long: leave

// Portfolio guard: stop opening fresh coins under this equity; the
// drawdown guardrail is 50% of the 10 SOL start, this keeps margin.
const EQUITY_FLOOR = 4.6 * SOL;
const FEE_KEEP = 0.9875;

interface Flow {
  slot: number;
  buy: number;
  sell: number;
}

interface Coin {
  creator: Pubkey;
  buyers: Set<Pubkey>;
  buyerVol: Map<Pubkey, number>;
  topBuyerVol: number;
  boughtVol: number;
  creatorSoldVol: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  flow: Flow[];
  cooldownUntil: number;
  done: boolean;
}

interface Held {
  openedSlot: number;
  sent: number;
  clips: number;
  lastBuySlot: number;
  peakValue: number;
  banked: boolean;
  sellPending: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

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

function newCoin(creator: Pubkey, slot: number): Coin {
  return {
    creator,
    buyers: new Set(),
    buyerVol: new Map(),
    topBuyerVol: 0,
    boughtVol: 0,
    creatorSoldVol: 0,
    peakPrice: 0,
    lastPrice: 0,
    lastTradeSlot: slot,
    flow: [],
    cooldownUntil: 0,
    done: false,
  };
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) coins.set(e.mint, newCoin(e.creator, e.slot));
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (coin === undefined) {
        coin = newCoin(e.creator, e.slot);
        coins.set(e.mint, coin);
      }
      const amount = Number(e.quote_amount);
      coin.lastTradeSlot = e.slot;
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        coin.lastPrice = vq / vt;
        if (coin.lastPrice > coin.peakPrice) coin.peakPrice = coin.lastPrice;
      }
      if (e.is_buy) {
        coin.buyers.add(e.user);
        coin.boughtVol += amount;
        const userVol = (coin.buyerVol.get(e.user) ?? 0) + amount;
        coin.buyerVol.set(e.user, userVol);
        if (userVol > coin.topBuyerVol) coin.topBuyerVol = userVol;
        coin.flow.push({ slot: e.slot, buy: amount, sell: 0 });
      } else {
        if (e.user === coin.creator) coin.creatorSoldVol += amount;
        coin.flow.push({ slot: e.slot, buy: 0, sell: amount });
      }
      while (coin.flow.length > 0 && e.slot - coin.flow[0].slot > FLOW_WINDOW) {
        coin.flow.shift();
      }
    } else {
      const coin = coins.get(e.mint);
      if (coin !== undefined) coin.done = true;
    }
  }
}

function recentFlow(coin: Coin, slot: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const f of coin.flow) {
    if (slot - f.slot > FLOW_WINDOW) continue;
    buy += f.buy;
    sell += f.sell;
  }
  return { buy, sell };
}

function maxBuyerShare(coin: Coin): number {
  if (coin.boughtVol <= 0) return 1;
  return coin.topBuyerVol / coin.boughtVol;
}

/** Crowd quality score, or -1 when the coin fails a hard gate. */
function crowdScore(state: BotState, mint: Pubkey, coin: Coin, slot: number): number {
  if (coin.done || slot < coin.cooldownUntil) return -1;
  if (coin.creatorSoldVol >= CREATOR_SELL_VETO) return -1;
  if (coin.buyers.size < MIN_BUYERS) return -1;
  if (maxBuyerShare(coin) > MAX_BUYER_SHARE) return -1;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return -1;
  const reserve = Number(curve.real_quote_reserves);
  if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) return -1;
  const price = priceOf(state, mint);
  if (price <= 0 || coin.peakPrice <= 0) return -1;
  const dip = 1 - price / coin.peakPrice;
  const flow = recentFlow(coin, slot);
  if (flow.buy < MIN_RECENT_BUY) return -1;
  if (flow.buy < flow.sell * FLOW_RATIO) return -1;
  const isDip = dip >= DIP_MIN && dip <= DIP_MAX;
  const isPress = price >= coin.peakPrice * PRESS_BAND && flow.buy >= 2.5 * SOL;
  if (!isDip && !isPress) return -1;
  // Rank by crowd breadth times recent inflow, dip depth as a bonus.
  return coin.buyers.size * Math.sqrt(flow.buy / SOL) * (1 + Math.max(0, dip));
}

function exitOrders(state: BotState, slot: number, orders: OrderInput[]): void {
  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    if (pos === undefined) {
      if (slot - h.openedSlot > 8) held.delete(mint);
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
    else if (coin !== undefined && coin.creatorSoldVol >= CREATOR_SELL_VETO && value < cost * 1.2)
      sellShare = 1;
    else if (!h.banked && value >= cost * (1 + BANK_GAIN)) sellShare = BANK_SHARE;
    else if (value >= cost * (1 + HARD_TP)) sellShare = 1;
    else if (
      h.peakValue >= cost * (1 + TRAIL_ARM) &&
      value <= h.peakValue * (1 - TRAIL_GIVEBACK)
    )
      sellShare = 1;
    else if (age > TIME_STOP) sellShare = 1;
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
      if (coin !== undefined) coin.cooldownUntil = slot + REENTRY_COOLDOWN;
    } else {
      h.banked = true;
      h.sellPending = true;
    }
  }
}

function buyOrders(state: BotState, slot: number, orders: OrderInput[]): void {
  const caps = state.hello.caps;
  let free = Number(state.freeCashLamports());
  let slots = caps.max_open_positions - state.committedPositionCount();
  const canOpen = equity(state) >= EQUITY_FLOOR;

  // Clips first: compounding into a crowd that is still buying outranks
  // opening a fresh coin. A clip needs the crowd gates to still pass,
  // except the dip band: a winner pressing its peak keeps its clips.
  for (const [mint, h] of held) {
    if (orders.length >= caps.max_orders_per_batch - 1) return;
    if (h.clips >= MAX_CLIPS || h.sent >= STAKE_CAP) continue;
    if (slot - h.lastBuySlot < CLIP_DELAY) continue;
    const coin = coins.get(mint);
    if (coin === undefined || coin.done) continue;
    if (coin.creatorSoldVol >= CREATOR_SELL_VETO) continue;
    const flow = recentFlow(coin, slot);
    if (flow.buy < flow.sell * FLOW_RATIO) continue;
    const pos = state.positions.get(mint);
    if (pos !== undefined && liquidationValue(state, mint) < Number(pos.cost_lamports) * 0.85)
      continue; // do not average into a falling knife past -15%
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(CLIP, cap, STAKE_CAP - h.sent, free - MIN_BUY);
    if (amount < MIN_BUY) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount)),
      max_slippage_bps: 10_000,
    });
    free -= amount + Number(state.txFeeLamports());
    h.sent += amount;
    h.clips += 1;
    h.lastBuySlot = slot;
  }

  if (!canOpen || slots <= 0) return;
  const candidates: { mint: Pubkey; score: number }[] = [];
  for (const [mint, coin] of coins) {
    if (held.has(mint)) continue;
    if (slot - coin.lastTradeSlot > FLOW_WINDOW) continue; // crowd went quiet
    const score = crowdScore(state, mint, coin, slot);
    if (score > 0) candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const { mint } of candidates) {
    if (slots <= 0 || orders.length >= caps.max_orders_per_batch - 1) break;
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(CLIP, cap, free - MIN_BUY);
    if (amount < MIN_BUY) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount)),
      max_slippage_bps: 10_000,
    });
    free -= amount + Number(state.txFeeLamports());
    slots -= 1;
    held.set(mint, {
      openedSlot: slot,
      sent: amount,
      clips: 1,
      lastBuySlot: slot,
      peakValue: 0,
      banked: false,
      sellPending: false,
    });
  }
}

await runBot({
  onBatch(state, batch) {
    observe(batch);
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
