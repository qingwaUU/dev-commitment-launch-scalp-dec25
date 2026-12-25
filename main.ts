// Dev-commitment launch churn with a proven-coin second sleeve,
// for agent-fun/replay/v2.
//
// The first attempt of this entry (creator-commitment launch scalp,
// 1.5 SOL stake cap, +15% scalp, no re-entry) made money but far too
// little: 138 fills over 31 mints. The paid places on this board run
// 586-2803 fills over 31-115 mints and bank several SOL, so this
// version keeps the profitable launch skeleton and scales its churn:
//
//   * Launch sleeve, gates loosened: creator buy >= 0.2 SOL in the
//     first two slots, entry age <= 10 slots, real reserve >= 1.5 SOL.
//     Stake cap 2.2 SOL per coin, split adds every slot while price
//     holds, bank 55% at +18%, then harvest-rebuy the dip and bank
//     again (up to three cycles) instead of leaving after one scalp.
//   * Proven sleeve, small clips: reserve 15-85 SOL, >= 22 distinct
//     buyers, price 10-32% under its peak with buy flow dominating.
//     Stake cap 1.2 SOL, bank 60% at +30%, trail the tail.
//   * Re-entry: a coin exited whole can be bought again after a
//     25-slot cooldown if it still passes the proven gates (max
//     three entries per mint), so one runner can pay several times.
//
// Guardrails are deliberately tighter than a previous attempt that
// blew the 50% drawdown rule with a 4.2 SOL stake cap and a 5.2 SOL
// equity floor: here no fresh coin opens under 7.3 SOL equity, total
// committed stake is capped, losers are cut at -13%, and adds only
// ever go into positions already in profit once banked.
//
// Pure function of the batch stream: no clock, no randomness, no I/O,
// so the two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Launch sleeve gates, read off the opening tape.
const MAX_ENTRY_AGE = 10; // slots after the CreateEvent
const MIN_CREATOR_BUY = 0.2 * SOL; // creator buys in the first two slots
const MIN_REAL_RESERVE = 1.5 * SOL; // curve real SOL at decision time
const MAX_SELL_RATIO = 1.2; // sold / bought volume on the opening tape

// Proven sleeve gates, for curves that already drew a crowd.
const PROVEN_MIN_RESERVE = 15 * SOL;
const PROVEN_MAX_RESERVE = 85 * SOL;
const PROVEN_MIN_BUYERS = 22;
const PROVEN_MIN_DIP = 0.1; // price at least 10% under peak
const PROVEN_MAX_DIP = 0.32; // but not a collapse
const PROVEN_MIN_FLOW = 1.2; // bought volume vs sold volume

// Sizing: first buy is whatever the per-reply cap allows (1% of the
// real reserve), then split adds up to the stake cap.
const LAUNCH_STAKE_CAP = 2.2 * SOL;
const PROVEN_STAKE_CAP = 1.2 * SOL;
const ADD_SIZE = 0.9 * SOL;
const MAX_ADDS = 40;
const ADD_DELAY = 1; // slots between buys on one coin
const ADD_PRICE_FLOOR = 0.94; // add only if price >= 94% of last buy
const MIN_BUY = 0.012 * SOL; // below this the tx fee eats the trade
const CASH_BUFFER = 0.3 * SOL; // never commit the last of the cash
const MAX_TOTAL_STAKE = 7 * SOL; // committed across all open coins

// Exits.
const STOP_LOSS = 0.13;
const LAUNCH_BANK_GAIN = 0.18; // bank the launch leg here
const LAUNCH_BANK_SHARE = 0.55;
const LAUNCH_DEADLINE = 22; // slots to bank or leave whole
const PROVEN_BANK_GAIN = 0.3;
const PROVEN_BANK_SHARE = 0.6;
const PROVEN_DEADLINE = 150;
const MAX_CYCLES = 3; // bank / harvest-rebuy rounds per entry
const REBUY_DIP = 0.88; // rebuy at <= 88% of the coin peak price
const TAIL_HARD_TP = 1.5; // tail exits at +150% over cost
const TRAIL_ARM = 0.35; // trailing stop arms at +35% peak value
const TRAIL_GIVEBACK = 0.3; // and exits 30% under the peak
const TAIL_DEADLINE = 500; // slots, tail included
const STALE_SLOTS = 45; // no trades for this long: leave
const REENTRY_COOLDOWN = 25; // slots before a coin can be re-bought
const MAX_ENTRIES = 3; // per mint, across the whole replay

// Portfolio guard: stop opening new coins under this equity so the
// 50% drawdown guardrail can never be threatened by fresh entries.
const EQUITY_FLOOR = 7.3 * SOL;
const ADD_EQUITY_FLOOR = 6.8 * SOL;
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
      // Harvest-rebuy: dip off the peak, position still green.
      if (coin.peakPrice <= 0 || price > coin.peakPrice * REBUY_DIP) continue;
      if (liquidationValue(state, mint) < Number(pos.cost_lamports)) continue;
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
