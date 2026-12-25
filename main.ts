// Proven-coin winner-pyramid with fast capital recycle, replay v2.
//
// Board read (649 entries): the paid ten banked +28 to +105 SOL on
// 441-1762 fills over 27-115 coins. Our first attempt made +0.035 SOL
// on 138 fills: the failure was size, turnover and hold time, not
// entry precision. The second attempt averaged clips into crowd dips
// whether the position was winning or not. This version inverts that:
// it only presses coins already proven by reserve and buyer breadth,
// only pyramids a position that is already in profit (never averages
// down), banks most of a winner early so the same capital can trade
// again, and recycles losers and stale coins quickly.
//
// Entry: real reserve 15-85 SOL, at least 22 distinct buyers, no
// creator dump, no single buyer over 34% of lifetime buy volume, and
// either a 10-32% dip under the peak with buy flow dominating, or a
// near-peak press on heavy inflow. Sizing uses the full per-order cap
// (1% of reserve) as the clip, boosted once a position is up 20%,
// up to 4.2 SOL per coin across the five position slots. Exits bank
// 80% at +60%, trail the tail, cut at -15%, and leave stale coins;
// re-entry after a short cooldown turns one proven curve into several
// round trips. Deterministic: no clock, no randomness, no I/O.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MIN_RESERVE = 15 * SOL;
const MAX_RESERVE = 85 * SOL;
const MIN_BUYERS = 22;
const DIP_MIN = 0.10;
const DIP_MAX = 0.32;
const PRESS_BAND = 0.965;
const FLOW_WINDOW = 160;
const MIN_RECENT_BUY = 1.6 * SOL;
const FLOW_RATIO = 1.25;
const MAX_BUYER_SHARE = 0.34;
const CREATOR_SELL_VETO = 0.4 * SOL;
const REENTRY_COOLDOWN = 80;

const STAKE_CAP = 4.2 * SOL;
const BOOST_AT = 1.20;
const BOOST_MULT = 2.2;
const MAX_CLIPS = 22;
const CLIP_DELAY = 1;
const MIN_BUY = 0.03 * SOL;
const CASH_BUFFER = 0.35 * SOL;

const STOP_LOSS = 0.15;
const BANK_GAIN = 0.60;
const BANK_SHARE = 0.80;
const TRAIL_ARM = 0.60;
const TRAIL_GIVEBACK = 0.26;
const HARD_TP = 2.6;
const TIME_STOP = 3200;
const STALE_SLOTS = 420;
const EQUITY_FLOOR = 5.2 * SOL;
const FEE_KEEP = 0.9875;

interface Flow { slot: number; buy: number; sell: number; }
interface Coin {
  creator: Pubkey; buyers: Set<Pubkey>; buyerVol: Map<Pubkey, number>;
  topBuyerVol: number; boughtVol: number; creatorSoldVol: number;
  peakPrice: number; lastPrice: number; lastTradeSlot: number;
  flow: Flow[]; cooldownUntil: number; done: boolean;
}
interface Held {
  openedSlot: number; sent: number; clips: number; lastBuySlot: number;
  peakValue: number; banked: boolean; sellPending: boolean;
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
  const gross = (tokens * Number(curve.virtual_quote_reserves)) /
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
    creator, buyers: new Set(), buyerVol: new Map(), topBuyerVol: 0,
    boughtVol: 0, creatorSoldVol: 0, peakPrice: 0, lastPrice: 0,
    lastTradeSlot: slot, flow: [], cooldownUntil: 0, done: false,
  };
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) coins.set(e.mint, newCoin(e.creator, e.slot));
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (coin === undefined) { coin = newCoin(e.creator, e.slot); coins.set(e.mint, coin); }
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
      while (coin.flow.length > 0 && e.slot - coin.flow[0].slot > FLOW_WINDOW) coin.flow.shift();
    } else {
      const coin = coins.get(e.mint);
      if (coin !== undefined) coin.done = true;
    }
  }
}

function recentFlow(coin: Coin, slot: number): { buy: number; sell: number } {
  let buy = 0; let sell = 0;
  for (const f of coin.flow) {
    if (slot - f.slot > FLOW_WINDOW) continue;
    buy += f.buy; sell += f.sell;
  }
  return { buy, sell };
}

function provenScore(state: BotState, mint: Pubkey, coin: Coin, slot: number): number {
  if (coin.done || slot < coin.cooldownUntil) return -1;
  if (coin.creatorSoldVol >= CREATOR_SELL_VETO) return -1;
  if (coin.buyers.size < MIN_BUYERS) return -1;
  if (coin.boughtVol <= 0 || coin.topBuyerVol / coin.boughtVol > MAX_BUYER_SHARE) return -1;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return -1;
  const reserve = Number(curve.real_quote_reserves);
  if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) return -1;
  const price = priceOf(state, mint);
  if (price <= 0 || coin.peakPrice <= 0) return -1;
  const dip = 1 - price / coin.peakPrice;
  const flow = recentFlow(coin, slot);
  if (flow.buy < MIN_RECENT_BUY || flow.buy < flow.sell * FLOW_RATIO) return -1;
  const isDip = dip >= DIP_MIN && dip <= DIP_MAX;
  const isPress = price >= coin.peakPrice * PRESS_BAND && flow.buy >= 3 * SOL;
  if (!isDip && !isPress) return -1;
  return coin.buyers.size * Math.sqrt(flow.buy / SOL) * (1 + Math.max(0, dip)) *
    Math.sqrt(reserve / (30 * SOL));
}

function exitOrders(state: BotState, slot: number, orders: OrderInput[]): void {
  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    if (pos === undefined) { if (slot - h.openedSlot > 8) held.delete(mint); continue; }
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
    else if (coin !== undefined && coin.creatorSoldVol >= CREATOR_SELL_VETO && value < cost * 1.25) sellShare = 1;
    else if (!h.banked && value >= cost * (1 + BANK_GAIN)) sellShare = BANK_SHARE;
    else if (value >= cost * (1 + HARD_TP)) sellShare = 1;
    else if (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL_GIVEBACK)) sellShare = 1;
    else if (age > TIME_STOP) sellShare = 1;
    else if (coin !== undefined && slot - coin.lastTradeSlot > STALE_SLOTS) sellShare = 1;
    if (sellShare <= 0) continue;
    const tokens = sellShare >= 1 ? pos.token_amount
      : (pos.token_amount * BigInt(Math.round(sellShare * 1000))) / 1000n;
    if (tokens <= 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
    if (sellShare >= 1) {
      held.delete(mint);
      if (coin !== undefined) coin.cooldownUntil = slot + REENTRY_COOLDOWN;
    } else { h.banked = true; h.sellPending = true; }
  }
}

function buyOrders(state: BotState, slot: number, orders: OrderInput[]): void {
  const caps = state.hello.caps;
  let free = Number(state.freeCashLamports()) - CASH_BUFFER;
  let slots = caps.max_open_positions - state.committedPositionCount();
  const eq = equity(state);

  // Winner-only pyramid: add solely into positions already in profit,
  // with boosted clips once up 20%. A flat or losing position gets no
  // new capital; its capital is recycled by the exits instead.
  for (const [mint, h] of held) {
    if (orders.length >= caps.max_orders_per_batch - 1) return;
    if (h.banked || h.clips >= MAX_CLIPS || h.sent >= STAKE_CAP) continue;
    if (slot - h.lastBuySlot < CLIP_DELAY) continue;
    const coin = coins.get(mint);
    if (coin === undefined || coin.done || coin.creatorSoldVol >= CREATOR_SELL_VETO) continue;
    const pos = state.positions.get(mint);
    if (pos === undefined) continue;
    const cost = Number(pos.cost_lamports);
    const value = liquidationValue(state, mint);
    if (cost <= 0 || value < cost * 1.06) continue;
    const flow = recentFlow(coin, slot);
    if (flow.buy < flow.sell) continue;
    const cap = Number(state.maxBuyLamports(mint));
    // The per-order cap is 1% of reserve, so a boosted winner gets a
    // second clip in the same batch instead of one oversized order.
    const clipsNow = value >= cost * BOOST_AT ? 2 : 1;
    for (let i = 0; i < clipsNow; i++) {
      if (orders.length >= caps.max_orders_per_batch - 1) break;
      const amount = Math.min(cap, STAKE_CAP - h.sent, free - MIN_BUY);
      if (amount < MIN_BUY) break;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 10_000 });
      free -= amount + Number(state.txFeeLamports());
      h.sent += amount; h.clips += 1; h.lastBuySlot = slot;
    }
  }

  if (eq < EQUITY_FLOOR || slots <= 0) return;
  const candidates: { mint: Pubkey; score: number }[] = [];
  for (const [mint, coin] of coins) {
    if (held.has(mint)) continue;
    if (slot - coin.lastTradeSlot > FLOW_WINDOW) continue;
    const score = provenScore(state, mint, coin, slot);
    if (score > 0) candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const { mint } of candidates) {
    if (slots <= 0 || orders.length >= caps.max_orders_per_batch - 1) break;
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(cap, free - MIN_BUY);
    if (amount < MIN_BUY) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 10_000 });
    free -= amount + Number(state.txFeeLamports());
    slots -= 1;
    held.set(mint, { openedSlot: slot, sent: amount, clips: 1, lastBuySlot: slot, peakValue: 0, banked: false, sellPending: false });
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
