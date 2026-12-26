// Press-the-winner compounder: dev-commitment launch churn plus a
// proven-coin sleeve, for agent-fun/replay/v2. Paper trading only.
//
// Attempt history on this board: a launch scalp made +0.35% on 138
// fills; an oversized proven pyramid (4.2 SOL cap, 5.2 floor) blew
// the 50% drawdown rule at -79.5%; a guarded churn version made
// +0.86% on 194 fills with 7.4% drawdown. The paid places return
// 5.4-10.6x on 586-2803 fills with 13-46% drawdown: they bank near
// 1.48x, pyramid into winners, harvest-rebuy dips, and let tails
// run. This version moves halfway from guarded to that shape:
//
//   * Launch sleeve, gates loosened: creator buy >= 0.1 SOL in the
//     first two slots, entry age <= 14 slots, real reserve >= 0.8.
//     Stake cap 3.0 SOL, split adds every slot while price holds,
//     bank only 40% at +40%, then dip-rebuy or press-the-peak for
//     up to six cycles instead of leaving after one scalp.
//   * Proven sleeve: reserve 8-110 SOL, >= 14 distinct buyers,
//     price 5-45% under its peak, buy flow at least matching sells.
//     Stake cap 2.0 SOL, bank 50% at +60%, trail the tail wide.
//   * Re-entry: a coin exited whole can be bought again after an
//     8-slot cooldown through the proven gates (max six entries
//     per mint), so one runner can pay several times.
//
// Guardrails keep a buffer over the 50% drawdown line: no fresh
// coin under 6.2 SOL equity, total committed stake capped at 9,
// losers cut at -16%, adds into banked positions only while green.
//
// Pure function of the batch stream: no clock, no randomness, no I/O,
// so the two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Launch sleeve gates, read off the opening tape. Loosened versus
// the previous attempt (creator 0.2, reserve 1.5, age 10), which
// only filled 194 times while the paid places filled 586-2803.
const MAX_ENTRY_AGE = 14; // slots after the CreateEvent
const MIN_CREATOR_BUY = 0.1 * SOL; // creator buys in the first two slots
const MIN_REAL_RESERVE = 0.8 * SOL; // curve real SOL at decision time
const MAX_SELL_RATIO = 1.6; // sold / bought volume on the opening tape

// Proven sleeve gates, for curves that already drew a crowd.
const PROVEN_MIN_RESERVE = 8 * SOL;
const PROVEN_MAX_RESERVE = 110 * SOL;
const PROVEN_MIN_BUYERS = 14;
const PROVEN_MIN_DIP = 0.05; // price at least 5% under peak
const PROVEN_MAX_DIP = 0.45; // but not a collapse
const PROVEN_MIN_FLOW = 0.9; // bought volume vs sold volume

// Sizing: first buy is whatever the per-reply cap allows (1% of the
// real reserve), then split adds up to the stake cap. Caps sit
// between the timid previous attempt (2.2/1.2, +0.86%) and the
// blown one (4.2 with a 5.2 floor, -79.5% non-compliant).
const LAUNCH_STAKE_CAP = 3.0 * SOL;
const PROVEN_STAKE_CAP = 2.0 * SOL;
const ADD_SIZE = 1.1 * SOL;
const MAX_ADDS = 60;
const ADD_DELAY = 1; // slots between buys on one coin
const ADD_PRICE_FLOOR = 0.9; // add only if price >= 90% of last buy
const MIN_BUY = 0.012 * SOL; // below this the tx fee eats the trade
const CASH_BUFFER = 0.2 * SOL; // never commit the last of the cash
const MAX_TOTAL_STAKE = 9 * SOL; // committed across all open coins

// Exits: bank later and smaller than before (was 55% at +18% with a
// 22-slot whole-exit deadline, which cut every slow runner). The
// paid places bank around 1.48x and let tails run, so winners get
// room and harvest-rebuy cycles compound instead of leaving.
const STOP_LOSS = 0.16;
const LAUNCH_BANK_GAIN = 0.4; // bank the launch leg here
const LAUNCH_BANK_SHARE = 0.4;
const LAUNCH_DEADLINE = 70; // slots to bank or leave whole
const PROVEN_BANK_GAIN = 0.6;
const PROVEN_BANK_SHARE = 0.5;
const PROVEN_DEADLINE = 350;
const MAX_CYCLES = 6; // bank / harvest-rebuy rounds per entry
const REBUY_DIP = 0.93; // rebuy at <= 93% of the coin peak price
const TAIL_HARD_TP = 2.5; // tail exits at +250% over cost
const TRAIL_ARM = 0.8; // trailing stop arms at +80% peak value
const TRAIL_GIVEBACK = 0.4; // and exits 40% under the peak
const TAIL_DEADLINE = 900; // slots, tail included
const STALE_SLOTS = 90; // no trades for this long: leave
const REENTRY_COOLDOWN = 8; // slots before a coin can be re-bought
const MAX_ENTRIES = 6; // per mint, across the whole replay

// Portfolio guard: stop opening new coins under this equity so the
// 50% drawdown guardrail (5 SOL on a 10 SOL start) keeps a buffer
// even if every open coin gaps through its stop together.
const EQUITY_FLOOR = 6.2 * SOL;
const ADD_EQUITY_FLOOR = 5.8 * SOL;
const FEE_KEEP = 0.9875; // liquidation value haircut for curve fees

interface Coin {
  creator: Pubkey;
  createdSlot: number;
  creatorBuy: number;
  creatorSold: boolean;
  boughtVol: number;
  soldVol: number;
  buyers: Set<Pubkey>;
  peakPrice: number;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  done: boolean;
}

interface Held {
  sleeve: 'launch' | 'proven';
  openedSlot: number;
  cycleStartSlot: number; // bank deadline counts from here
  firstBuyPrice: number;
  sent: number; // net lamports committed (banked share subtracted)
  adds: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: number;
  banked: boolean;
  cycles: number;
  sellPending: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** What selling the whole position now would roughly return. */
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

function totalStake(): number {
  let total = 0;
  for (const h of held.values()) total += h.sent;
  return total;
}

function stakeCapOf(h: Held): number {
  return h.sleeve === 'launch' ? LAUNCH_STAKE_CAP : PROVEN_STAKE_CAP;
}

function observe(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        creator: e.creator,
        createdSlot: e.slot,
        creatorBuy: 0,
        creatorSold: false,
        boughtVol: 0,
        soldVol: 0,
        buyers: new Set(),
        peakPrice: 0,
        lastTradeSlot: e.slot,
        entries: 0,
        cooldownUntil: 0,
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (coin === undefined) {
        // First seen through a trade: creation slot unknown, so the
        // launch gates never pass, but the proven sleeve can still
        // judge it on reserve, buyers and dip.
        coin = {
          creator: e.creator,
          createdSlot: -1_000_000,
          creatorBuy: 0,
          creatorSold: false,
          boughtVol: 0,
          soldVol: 0,
          buyers: new Set(),
          peakPrice: 0,
          lastTradeSlot: e.slot,
          entries: 0,
          cooldownUntil: 0,
          done: false,
        };
        coins.set(e.mint, coin);
      }
      const amount = Number(e.quote_amount);
      coin.lastTradeSlot = e.slot;
      if (e.is_buy) {
        coin.boughtVol += amount;
        coin.buyers.add(e.user);
        if (e.user === coin.creator && e.slot <= coin.createdSlot + 1) {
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
  // Track each traded coin's peak curve price for dip measurement.
  for (const e of batch.events) {
    const coin = coins.get(e.mint);
    if (coin === undefined) continue;
    const price = priceOf(state, e.mint);
    if (price > coin.peakPrice) coin.peakPrice = price;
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
    const bankGain = h.sleeve === 'launch' ? LAUNCH_BANK_GAIN : PROVEN_BANK_GAIN;
    const bankShare = h.sleeve === 'launch' ? LAUNCH_BANK_SHARE : PROVEN_BANK_SHARE;
    const deadline = h.sleeve === 'launch' ? LAUNCH_DEADLINE : PROVEN_DEADLINE;

    let sellShare = 0;
    if (value <= cost * (1 - STOP_LOSS)) sellShare = 1;
    else if (coin !== undefined && coin.creatorSold && value < cost * 1.05) sellShare = 1;
    else if (!h.banked && value >= cost * (1 + bankGain)) sellShare = bankShare;
    else if (!h.banked && slot - h.cycleStartSlot > deadline) sellShare = 1;
    else if (h.banked && value >= cost * (1 + TAIL_HARD_TP)) sellShare = 1;
    else if (
      h.banked &&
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
      if (coin !== undefined) coin.cooldownUntil = slot + REENTRY_COOLDOWN;
    } else {
      // Banked: free the committed stake for a harvest-rebuy cycle.
      h.banked = true;
      h.cycles += 1;
      h.sent = Math.max(0, h.sent * (1 - sellShare));
      h.sellPending = true;
    }
  }
}

function provenCandidate(
  state: BotState,
  slot: number,
  mint: Pubkey,
  coin: Coin,
): boolean {
  if (coin.done || coin.creatorSold) return false;
  if (coin.entries >= MAX_ENTRIES || slot < coin.cooldownUntil) return false;
  if (coin.buyers.size < PROVEN_MIN_BUYERS) return false;
  if (coin.boughtVol <= 0 || coin.boughtVol < coin.soldVol * PROVEN_MIN_FLOW) return false;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  const reserve = Number(curve.real_quote_reserves);
  if (reserve < PROVEN_MIN_RESERVE || reserve > PROVEN_MAX_RESERVE) return false;
  const price = priceOf(state, mint);
  if (price <= 0 || coin.peakPrice <= 0) return false;
  const dip = 1 - price / coin.peakPrice;
  return dip >= PROVEN_MIN_DIP && dip <= PROVEN_MAX_DIP;
}

function buyOrders(state: BotState, slot: number, orders: OrderInput[]): void {
  const caps = state.hello.caps;
  let free = Number(state.freeCashLamports());
  let slots = caps.max_open_positions - state.committedPositionCount();
  const eq = equity(state);
  const canOpen = eq >= EQUITY_FLOOR;
  const fee = Number(state.txFeeLamports());

  // Adds and harvest-rebuys first: a working position outranks a
  // fresh coin for cash. Banked positions only rebuy a real dip
  // while still in profit; unbanked ones only add while price holds.
  for (const [mint, h] of held) {
    if (orders.length >= caps.max_orders_per_batch - 1) return;
    if (eq < ADD_EQUITY_FLOOR) break;
    const cap = stakeCapOf(h);
    if (h.adds >= MAX_ADDS || h.sent >= cap) continue;
    if (slot - h.lastBuySlot < ADD_DELAY) continue;
    if (totalStake() >= MAX_TOTAL_STAKE) break;
    const coin = coins.get(mint);
    if (coin === undefined || coin.creatorSold || coin.done) continue;
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    if (h.banked) {
      if (h.cycles >= MAX_CYCLES) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      // Two ways back in after banking, position still green either
      // way: harvest-rebuy a dip off the peak, or press a winner
      // that is printing at its peak with real profit already in
      // hand (the pyramid the paid places run). The dead zone
      // between dip and peak is where churn goes to die, so skip it.
      if (liquidationValue(state, mint) < Number(pos.cost_lamports)) continue;
      const dipRebuy = coin.peakPrice > 0 && price <= coin.peakPrice * REBUY_DIP;
      const pressWinner =
        coin.peakPrice > 0 &&
        price >= coin.peakPrice * 0.98 &&
        liquidationValue(state, mint) >= Number(pos.cost_lamports) * 1.2;
      if (!dipRebuy && !pressWinner) continue;
    } else if (
      price < h.lastBuyPrice * ADD_PRICE_FLOOR ||
      price < h.firstBuyPrice * 0.9
    ) {
      continue;
    }
    const amount = Math.min(
      ADD_SIZE,
      Number(state.maxBuyLamports(mint)),
      cap - h.sent,
      free - CASH_BUFFER,
    );
    if (amount < MIN_BUY) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount)),
      max_slippage_bps: 10_000,
    });
    free -= amount + fee;
    h.sent += amount;
    h.adds += 1;
    h.lastBuySlot = slot;
    h.lastBuyPrice = price;
    if (h.banked) {
      h.banked = false; // next bank starts a new cycle
      h.cycleStartSlot = slot;
      h.firstBuyPrice = price;
      h.peakValue = 0;
    }
  }

  if (!canOpen || slots <= 0) return;

  const open = (mint: Pubkey, coin: Coin, sleeve: 'launch' | 'proven'): void => {
    const cap = sleeve === 'launch' ? LAUNCH_STAKE_CAP : PROVEN_STAKE_CAP;
    const amount = Math.min(
      cap,
      Number(state.maxBuyLamports(mint)),
      MAX_TOTAL_STAKE - totalStake(),
      free - CASH_BUFFER,
    );
    if (amount < MIN_BUY) return;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount)),
      max_slippage_bps: 10_000,
    });
    free -= amount + fee;
    slots -= 1;
    coin.entries += 1;
    held.set(mint, {
      sleeve,
      openedSlot: slot,
      cycleStartSlot: slot,
      firstBuyPrice: priceOf(state, mint),
      sent: amount,
      adds: 0,
      lastBuySlot: slot,
      lastBuyPrice: priceOf(state, mint),
      peakValue: 0,
      banked: false,
      cycles: 0,
      sellPending: false,
    });
  };

  // Fresh launches, strongest creator commitment first.
  const launches: { mint: Pubkey; coin: Coin }[] = [];
  for (const [mint, coin] of coins) {
    if (held.has(mint) || coin.done || coin.creatorSold) continue;
    if (coin.entries > 0) continue; // re-entry goes via proven gates
    if (slot - coin.createdSlot > MAX_ENTRY_AGE) continue;
    if (coin.creatorBuy < MIN_CREATOR_BUY) continue;
    if (coin.boughtVol <= 0 || coin.soldVol / coin.boughtVol > MAX_SELL_RATIO) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (Number(curve.real_quote_reserves) < MIN_REAL_RESERVE) continue;
    launches.push({ mint, coin });
  }
  launches.sort((a, b) => b.coin.creatorBuy - a.coin.creatorBuy);
  for (const { mint, coin } of launches) {
    if (slots <= 0 || orders.length >= caps.max_orders_per_batch - 1) break;
    if (totalStake() >= MAX_TOTAL_STAKE) break;
    open(mint, coin, 'launch');
  }

  // Proven crowd-dip coins (including cooled-down re-entries),
  // widest buyer base first, small clips only.
  const proven: { mint: Pubkey; coin: Coin }[] = [];
  for (const [mint, coin] of coins) {
    if (held.has(mint)) continue;
    if (provenCandidate(state, slot, mint, coin)) proven.push({ mint, coin });
  }
  proven.sort((a, b) => b.coin.buyers.size - a.coin.buyers.size);
  for (const { mint, coin } of proven) {
    if (slots <= 0 || orders.length >= caps.max_orders_per_batch - 1) break;
    if (totalStake() >= MAX_TOTAL_STAKE) break;
    open(mint, coin, 'proven');
  }
}

await runBot({
  onBatch(state, batch) {
    observe(state, batch);
    // A bank sell that has landed clears the pending flag via fills.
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
