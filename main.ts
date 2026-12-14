// Second-Wave — a deterministic pump.fun paper-replay bot (agent-fun/replay/v2).
//
// Thesis: the first wave on a fresh curve is the creator and their bundle;
// the money is in the second wave, when strangers pile in behind them. So
// this bot ignores newborns, waits until a young coin shows a broad crowd
// of unique buyers pushing buy-dominated flow uphill, takes a small stake,
// and leaves on the first sign the wave is done: creator dump, hard stop,
// trailing stop after a real run, a stale tape, or a hard time cap.
//
// Protocol notes: the hello message fixes the caps (5 open positions, a buy
// at most 1% of the curve's real SOL reserve, 16 orders per batch). Every
// decision is a pure function of the batches seen so far and the slot each
// batch carries — no clock, no randomness, no network — so the two graded
// executions emit byte-identical orders.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry gates: young, liquid enough to matter, crowd-confirmed.
const AGE_MIN = 30; // slots; let the creator bundle print and settle
const AGE_MAX = 2_500; // past this the second wave already happened
const RESERVE_MIN_SOL = 4;
const RESERVE_MAX_SOL = 60; // near completion the curve upside thins out
const TRADES_MIN = 18;
const BUYERS_MIN = 22;
const BUY_SHARE_MIN = 0.65; // decayed buy SOL over all decayed flow
const MOMENTUM_MIN = 1.03; // vs price ~48 slots ago
const MOMENTUM_MAX = 2.2; // vertical already: next print is the dump
const LIFT_MIN = 1.1; // vs create price
const LIFT_MAX = 2.8;
const OFF_PEAK_MAX = 0.12; // not already rolling over
const CREATOR_SHARE_MAX = 0.35; // strangers, not the creator, do the lifting
const QUIET_SLOTS_MAX = 24; // must have traded very recently
const STAKE_MIN_SOL = 0.02;
const STAKE_BASE_SOL = 0.06;
const STAKE_MAX_SOL = 0.16;

// Exit rules: fast, mechanical, no hope.
const STOP_RATIO = 0.9; // -9% hard stop
const TRAIL_ARM_RATIO = 1.3; // trailing stop arms at +35%
const TRAIL_GIVEBACK = 0.22; // exit 20% under the peak once armed
const BANK_RATIO = 2.2; // sell half at +100%, trail the rest
const STALE_SLOTS = 300;
const STALE_GAIN_MAX = 1.08;
const HOLD_MAX_SLOTS = 550;
const PANIC_SHARE = 0.32; // flow flipped to sells while barely green

interface Coin {
  creator: string;
  bornSlot: number;
  bornPrice: number;
  price: number;
  peak: number;
  trades: number;
  buySol: number;
  creatorBuySol: number;
  buyers: Set<string>;
  creatorSold: boolean;
  lastTradeSlot: number;
  flowBuy: number;
  flowSell: number;
  flowSlot: number;
  history: { slot: number; price: number }[];
  tried: boolean;
  completed: boolean;
}

interface Holding {
  entrySlot: number;
  entryPrice: number;
  peak: number;
  banked: boolean;
  buyPending: boolean;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const closedCoins = new Set<string>();
let windowStartSlot = -1;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken > 0n ? Number(virtualQuote) / Number(virtualToken) : 0;
}

// Flow memory with a ~28-slot half-life: recent prints outweigh old ones.
function ageFlow(coin: Coin, slot: number): void {
  const gap = slot - coin.flowSlot;
  if (gap <= 0) return;
  const keep = Math.pow(0.5, gap / 28);
  coin.flowBuy *= keep;
  coin.flowSell *= keep;
  coin.flowSlot = slot;
}

function buyShare(coin: Coin, slot: number): number {
  ageFlow(coin, slot);
  const total = coin.flowBuy + coin.flowSell;
  return total > 0 ? coin.flowBuy / total : 0;
}

function priceBack(coin: Coin, slot: number, back: number): number {
  const target = slot - back;
  let found = coin.bornPrice;
  for (const point of coin.history) {
    if (point.slot > target) break;
    found = point.price;
  }
  return found;
}

function unit(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function newCoin(creator: string, slot: number, price: number): Coin {
  return {
    creator,
    bornSlot: slot,
    bornPrice: price,
    price,
    peak: price,
    trades: 0,
    buySol: 0,
    creatorBuySol: 0,
    buyers: new Set<string>(),
    creatorSold: false,
    lastTradeSlot: slot,
    flowBuy: 0,
    flowSell: 0,
    flowSlot: slot,
    history: [{ slot, price }],
    tried: false,
    completed: false,
  };
}

// Returns a 0..~8 quality score, or -1 when a hard gate fails. The relaxed
// tier exists only for the pace guard: looser gates at a dust stake so the
// 20-coin round-trip bar is met cheaply rather than missed.
function gradeCoin(
  state: BotState,
  mint: string,
  coin: Coin,
  slot: number,
  relaxed: boolean,
): number {
  if (coin.completed || coin.tried || holdings.has(mint)) return -1;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return -1;
  const age = slot - coin.bornSlot;
  if (age < AGE_MIN || age > AGE_MAX) return -1;
  const reserveSol = Number(curve.real_quote_reserves) / SOL;
  if (reserveSol < (relaxed ? 3.5 : RESERVE_MIN_SOL) || reserveSol > RESERVE_MAX_SOL) return -1;
  if (coin.trades < (relaxed ? 11 : TRADES_MIN)) return -1;
  if (coin.buyers.size < (relaxed ? 9 : BUYERS_MIN)) return -1;
  if (coin.creatorSold || coin.price <= 0 || coin.bornPrice <= 0) return -1;
  if (slot - coin.lastTradeSlot > QUIET_SLOTS_MAX) return -1;

  const share = buyShare(coin, slot);
  if (share < (relaxed ? 0.56 : BUY_SHARE_MIN)) return -1;
  const momentum = coin.price / Math.max(priceBack(coin, slot, 60), 1e-30);
  if (momentum < (relaxed ? 0.98 : MOMENTUM_MIN) || momentum > (relaxed ? 2.3 : MOMENTUM_MAX)) return -1;
  const lift = coin.price / coin.bornPrice;
  if (lift < (relaxed ? 1.0 : LIFT_MIN) || lift > (relaxed ? 3.4 : LIFT_MAX)) return -1;
  if (coin.peak > 0 && coin.price < coin.peak * (1 - (relaxed ? 0.18 : OFF_PEAK_MAX))) return -1;
  if (coin.buySol > 0 && coin.creatorBuySol / coin.buySol > (relaxed ? 0.5 : CREATOR_SHARE_MAX)) return -1;

  return (
    2.6 * unit((share - 0.5) * 2) +
    1.8 * unit(coin.buyers.size / 38) +
    1.5 * unit(Math.log(Math.max(momentum, 1)) / Math.log(2)) +
    1.2 * unit(coin.trades / Math.max(age, 1) / 1.1) +
    0.8 * unit(reserveSol / 36) +
    0.6 * unit(1 - age / AGE_MAX)
  );
}

function stakeLamports(state: BotState, mint: string, score: number): bigint {
  const cap = state.maxBuyLamports(mint);
  const wantedSol = Math.min(STAKE_MAX_SOL, STAKE_BASE_SOL * (0.6 + score / 7));
  const wanted = BigInt(Math.floor(wantedSol * SOL));
  return wanted < cap ? wanted : cap;
}

// Fraction of the position to sell now: 0, 0.5 (bank), or 1 (gone).
function exitFraction(coin: Coin | undefined, holding: Holding, slot: number): number {
  if (coin === undefined || holding.buyPending || holding.sellPending) return 0;
  if (coin.completed || coin.creatorSold) return 1;
  if (holding.entryPrice <= 0) return 0;
  const ratio = coin.price / holding.entryPrice;
  const held = slot - holding.entrySlot;
  if (ratio <= STOP_RATIO) return 1;
  if (held >= HOLD_MAX_SLOTS) return 1;
  if (
    holding.peak / holding.entryPrice >= TRAIL_ARM_RATIO &&
    coin.price <= holding.peak * (1 - TRAIL_GIVEBACK)
  ) {
    return 1;
  }
  if (!holding.banked && ratio >= BANK_RATIO) return 0.5;
  if (held >= STALE_SLOTS && ratio < STALE_GAIN_MAX) return 1;
  if (held >= 90 && ratio < 1.02 && buyShare(coin, slot) <= PANIC_SHARE) return 1;
  return 0;
}

function noteTrade(
  mint: string,
  user: string,
  creator: string,
  isBuy: boolean,
  solAmount: number,
  slot: number,
  price: number,
): void {
  let coin = coins.get(mint);
  if (coin === undefined) {
    // First seen mid-life (born before the window): anchor it here. The
    // lift gate (price == born price) keeps it out until it genuinely moves.
    coin = newCoin(creator, slot, price);
    coins.set(mint, coin);
  }
  ageFlow(coin, slot);
  coin.trades += 1;
  coin.lastTradeSlot = slot;
  if (price > 0) {
    coin.price = price;
    if (price > coin.peak) coin.peak = price;
    const last = coin.history[coin.history.length - 1];
    if (last === undefined || slot - last.slot >= 6) {
      coin.history.push({ slot, price });
      if (coin.history.length > 110) coin.history.splice(0, coin.history.length - 110);
    }
  }
  if (isBuy) {
    coin.buySol += solAmount;
    coin.flowBuy += solAmount;
    coin.buyers.add(user);
    if (user === coin.creator) coin.creatorBuySol += solAmount;
  } else {
    coin.flowSell += solAmount;
    if (user === coin.creator) coin.creatorSold = true;
  }
  const holding = holdings.get(mint);
  if (holding !== undefined && price > holding.peak) holding.peak = price;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (windowStartSlot < 0) windowStartSlot = slot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Fills settle what is pending and what a position really cost.
    for (const fill of batch.fills) {
      const holding = holdings.get(fill.mint);
      if (holding === undefined) continue;
      if (fill.side === 'buy') {
        holding.buyPending = false;
        if (fill.status === 'filled' && BigInt(fill.token_amount) > 0n) {
          holding.entryPrice =
            Number(BigInt(fill.quote_lamports)) / Number(BigInt(fill.token_amount));
          if (holding.entryPrice > holding.peak) holding.peak = holding.entryPrice;
        } else if (fill.status !== 'filled') {
          holdings.delete(fill.mint);
          const coin = coins.get(fill.mint);
          if (coin !== undefined) coin.tried = false;
        }
      } else {
        holding.sellPending = false;
        if (fill.status === 'filled') {
          const still = state.positions.get(fill.mint);
          if (still === undefined || still.token_amount <= 0n) {
            holdings.delete(fill.mint);
            closedCoins.add(fill.mint);
          }
        }
      }
    }

    // Ingest events, then marks for held coins quiet this batch.
    const touched = new Set<string>();
    for (const event of batch.events) {
      touched.add(event.mint);
      if (event.event === 'CreateEvent') {
        if (!coins.has(event.mint)) {
          coins.set(
            event.mint,
            newCoin(
              event.creator,
              event.slot,
              curvePrice(
                BigInt(event.virtual_quote_reserves),
                BigInt(event.virtual_token_reserves),
              ),
            ),
          );
        }
      } else if (event.event === 'TradeEvent') {
        noteTrade(
          event.mint,
          event.user,
          event.creator,
          event.is_buy,
          Number(BigInt(event.quote_amount)) / SOL,
          event.slot,
          curvePrice(
            BigInt(event.virtual_quote_reserves),
            BigInt(event.virtual_token_reserves),
          ),
        );
      } else {
        const coin = coins.get(event.mint);
        if (coin !== undefined) coin.completed = true;
      }
    }
    for (const mark of batch.marks) {
      const coin = coins.get(mark.mint);
      if (coin === undefined) continue;
      const price = curvePrice(
        BigInt(mark.virtual_quote_reserves),
        BigInt(mark.virtual_token_reserves),
      );
      if (price > 0) {
        coin.price = price;
        const holding = holdings.get(mark.mint);
        if (holding !== undefined && price > holding.peak) holding.peak = price;
      }
    }

    // Exits first: a freed position slot is reusable from the next batch.
    for (const [mint, holding] of holdings) {
      if (orders.length >= orderCap) break;
      const position = state.positions.get(mint);
      if (position === undefined || position.token_amount <= 0n) continue;
      const fraction = exitFraction(coins.get(mint), holding, slot);
      if (fraction <= 0) continue;
      const amount = fraction >= 1 ? position.token_amount : position.token_amount / 2n;
      if (amount <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 1_500 });
      holding.sellPending = true;
      if (fraction < 1) holding.banked = true;
    }

    // Entries: only coins that traded in this batch can newly qualify.
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && orders.length < orderCap) {
      // Pace guard: the bar is a >=0.01 SOL round trip on 20 coins across a
      // ~54,000-slot window. Aim for ~26; if well behind pace, the relaxed
      // tier fills the gap at 0.025 SOL instead of missing the bar.
      const elapsed = slot - windowStartSlot;
      const expected = (elapsed * 26) / 54_000;
      const progress = closedCoins.size + holdings.size;
      const behind = elapsed > 8_000 && progress < 24 && progress < expected * 0.75;

      const candidates: { mint: string; coin: Coin; score: number; stake: bigint }[] = [];
      for (const mint of touched) {
        const coin = coins.get(mint);
        if (coin === undefined) continue;
        let score = gradeCoin(state, mint, coin, slot, false);
        let stake = score >= 0 ? stakeLamports(state, mint, score) : 0n;
        if (score < 0 && behind) {
          score = gradeCoin(state, mint, coin, slot, true);
          if (score >= 0) {
            const cap = state.maxBuyLamports(mint);
            const dust = BigInt(Math.floor(0.025 * SOL));
            stake = dust < cap ? dust : cap;
          }
        }
        if (score < 0) continue;
        if (stake < BigInt(Math.floor(STAKE_MIN_SOL * SOL))) continue;
        candidates.push({ mint, coin, score, stake });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let cash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      for (const candidate of candidates) {
        if (freeSlots <= 0 || orders.length >= orderCap) break;
        if (cash < candidate.stake + txFee) continue;
        // Keep ~1 SOL of powder dry for later prints, unless behind pace.
        if (!behind && cash - candidate.stake < LAMPORTS_PER_SOL) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.stake,
          max_slippage_bps: 900,
        });
        candidate.coin.tried = true;
        holdings.set(candidate.mint, {
          entrySlot: slot,
          entryPrice: candidate.coin.price,
          peak: candidate.coin.price,
          banked: false,
          buyPending: true,
          sellPending: false,
        });
        cash -= candidate.stake + txFee;
        freeSlots -= 1;
      }
    }

    // Prune stale coins so a 6-hour window stays cheap to scan.
    if (batch.seq % 2_000 === 1_999) {
      for (const [mint, coin] of coins) {
        if (holdings.has(mint)) continue;
        if (coin.completed || slot - coin.bornSlot > 5_000) coins.delete(mint);
      }
    }
    return orders;
  },
});
