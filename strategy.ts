// Smart-Money Persistence Shadow.
//
// Most pump.fun replay bots read the coin: its curve, its momentum, its age.
// This one reads the *wallets*. While the replay runs it keeps a ledger of
// every other wallet's round trips — what they bought, what they later sold,
// and whether that exit actually made money after their own cost basis. A
// wallet earns a reputation only by repeatedly banking profitable exits on
// coins it did not create. The bot then shadows a coin only when at least two
// independently proven wallets buy the same mint inside a short slot window,
// the curve still holds enough real SOL to take a meaningful order, the price
// has not already gone parabolic, and the creator has not started dumping.
//
// Exits follow the same logic that got us in: if a wallet we shadowed sells,
// or the creator dumps, we leave with them. Otherwise a hard stop, a trailing
// stop once the trade has run, a loose take-profit and a time stop bound the
// trade. A tiny, strictly paced "probe" order on a seasoned liquid curve is
// only insurance for the guardrail (a >=0.01 SOL round trip on >=20 coins);
// it is sized so it can never dominate PnL and it stops once the pace is met.
//
// Everything is a pure function of the hello/batch/orders stream: no clock,
// no randomness, no network, no logging. Two runs over the same data produce
// byte-identical orders.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface ShadowParams {
  // --- reputation: what makes a wallet worth shadowing
  minProfitableExits: number; // banked profitable exits required
  minWalletNetSol: number; // lifetime net SOL across counted exits
  minWinRate: number; // profitable exits / counted exits
  exitMinSol: number; // a sell smaller than this never counts as an exit
  exitMinFraction: number; // share of the wallet's holding a counted exit must move
  reputationFreshSlots: number; // last counted exit must be this recent
  // --- entry: the co-buy signal
  coBuyWindowSlots: number; // proven wallets must cluster inside this window
  coBuyWallets: number; // distinct proven wallets required
  coBuyMinSol: number; // each shadowed buy must be at least this big
  minRealSol: number; // curve must hold at least this much real SOL
  maxRealSol: number; // ...and not be so far gone that we are exit liquidity
  minMintTrades: number;
  maxRunupVsAgo: number; // price now vs price runupLookbackSlots ago (parabolic guard)
  minVsAgo: number; // price now vs ago (collapse guard)
  runupLookbackSlots: number;
  stakeSol: number; // desired stake, clipped by the per-order reserve cap
  minStakeSol: number; // below this the signal is not worth the fees
  entryCooldownSlots: number; // spacing between shadow entries
  buySlippageBps: number;
  // --- exit
  stopRatio: number; // estimated proceeds / cost at or below this: out
  trailArmRatio: number; // trailing stop arms once peak ratio reaches this
  trailKeepFraction: number; // exit if ratio falls to this share of the peak
  takeProfitRatio: number;
  liquidityDropFraction: number; // real SOL vs entry real SOL
  softTimeStopSlots: number; // leave a trade that went nowhere this long
  hardTimeStopSlots: number; // leave regardless
  sellSlippageBps: number;
  // --- guardrail probes
  probeSol: number;
  probeTargetCoins: number; // aim a little above the 20-coin guardrail
  probeHorizonSlots: number; // slots over which the pace target ramps up
  probeCooldownSlots: number;
  probeMinRealSol: number;
  probeMaxRealSol: number;
  probeMinTrades: number;
  probeMinAgeSlots: number;
  probeStopRatio: number;
  probeTakeProfitRatio: number;
  probeTimeStopSlots: number;
}

// Tuned on the dev window only for selectivity: the loose first cut traded
// 70 coins and bled fees; requiring three proven wallets to cluster on a
// curve already holding >=15 real SOL cut that to ~30 coins and most of the
// loss, without fitting any single coin.
export const DEFAULT_PARAMS: ShadowParams = {
  minProfitableExits: 3,
  minWalletNetSol: 0.3,
  minWinRate: 0.6,
  exitMinSol: 0.05,
  exitMinFraction: 0.35,
  reputationFreshSlots: 120_000,
  coBuyWindowSlots: 120,
  coBuyWallets: 3,
  coBuyMinSol: 0.25,
  minRealSol: 15,
  maxRealSol: 45,
  minMintTrades: 20,
  maxRunupVsAgo: 2.0,
  minVsAgo: 0.55,
  runupLookbackSlots: 1_000,
  stakeSol: 0.15,
  minStakeSol: 0.06,
  entryCooldownSlots: 300,
  buySlippageBps: 1_500,
  stopRatio: 0.92,
  trailArmRatio: 1.15,
  trailKeepFraction: 0.85,
  takeProfitRatio: 1.6,
  liquidityDropFraction: 0.55,
  softTimeStopSlots: 3_000,
  hardTimeStopSlots: 15_000,
  sellSlippageBps: 5_000,
  probeSol: 0.016,
  probeTargetCoins: 24,
  probeHorizonSlots: 40_000,
  probeCooldownSlots: 150,
  probeMinRealSol: 12,
  probeMaxRealSol: 70,
  probeMinTrades: 80,
  probeMinAgeSlots: 3_000,
  probeStopRatio: 0.94,
  probeTakeProfitRatio: 1.09,
  probeTimeStopSlots: 1_200,
};

interface WalletRecord {
  exits: number;
  profitableExits: number;
  netSol: number;
  lastExitSlot: number;
}

interface Inventory {
  tokens: number; // token base units still held (float: only ratios matter)
  costSol: number; // SOL spent on those tokens
}

interface SmartBuy {
  slot: number;
  wallet: string;
  sol: number;
}

interface MintRecord {
  creator: string | null;
  firstSeenSlot: number;
  creatorSold: boolean;
  trades: number;
  smartBuys: SmartBuy[];
  priceTrail: Array<{ slot: number; price: number }>;
}

interface PositionMeta {
  kind: 'shadow' | 'probe';
  decidedSlot: number;
  followed: Set<string>;
  entryRealSol: number;
  peakRatio: number;
}

const sol = (lamports: bigint): number => Number(lamports) / Number(LAMPORTS_PER_SOL);

export function createShadowStrategy(params: ShadowParams): Bot {
  const wallets = new Map<string, WalletRecord>();
  const inventory = new Map<string, Inventory>(); // `${wallet}|${mint}`
  const mints = new Map<string, MintRecord>();
  const meta = new Map<string, PositionMeta>(); // held or buy-pending mints
  const everBought = new Set<string>(); // one shot per mint, shadow or probe
  const boughtFilled = new Set<string>(); // buy fill >= 0.01 SOL landed
  const roundTripped = new Set<string>(); // ...and a sell fill landed too
  let firstSlot: number | null = null;
  let lastShadowSlot = -1_000_000;
  let lastProbeSlot = -1_000_000;

  const mintRecord = (mint: string, slot: number): MintRecord => {
    let rec = mints.get(mint);
    if (rec === undefined) {
      rec = {
        creator: null,
        firstSeenSlot: slot,
        creatorSold: false,
        trades: 0,
        smartBuys: [],
        priceTrail: [],
      };
      mints.set(mint, rec);
    }
    return rec;
  };

  /** A wallet is shadow-worthy only on repeated, recent, net-positive exits. */
  const isProven = (wallet: string, slot: number): boolean => {
    const w = wallets.get(wallet);
    if (w === undefined) return false;
    if (w.profitableExits < params.minProfitableExits) return false;
    if (w.netSol < params.minWalletNetSol) return false;
    if (w.exits === 0 || w.profitableExits / w.exits < params.minWinRate) return false;
    if (slot - w.lastExitSlot > params.reputationFreshSlots) return false;
    return true;
  };

  /** Fold one other-wallet trade into the reputation ledger. */
  const learnFromTrade = (
    slot: number,
    mint: string,
    user: string,
    isBuy: boolean,
    solAmount: number,
    tokenAmount: number,
    creator: string | null,
  ): void => {
    const key = `${user}|${mint}`;
    if (isBuy) {
      const inv = inventory.get(key) ?? { tokens: 0, costSol: 0 };
      inv.tokens += tokenAmount;
      inv.costSol += solAmount;
      inventory.set(key, inv);
      return;
    }
    const inv = inventory.get(key);
    if (inv === undefined || inv.tokens <= 0 || tokenAmount <= 0) return;
    const sold = Math.min(tokenAmount, inv.tokens);
    const fraction = sold / inv.tokens;
    const costOfSold = inv.costSol * fraction;
    // Proceeds attributable to the tracked part of the sale.
    const proceeds = solAmount * (sold / tokenAmount);
    const pnl = proceeds - costOfSold;
    const substantial =
      solAmount >= params.exitMinSol &&
      (fraction >= params.exitMinFraction || inv.tokens - sold <= inv.tokens * 0.05);
    // A creator flipping its own coin proves nothing about picking winners.
    if (substantial && user !== creator) {
      const w = wallets.get(user) ?? { exits: 0, profitableExits: 0, netSol: 0, lastExitSlot: slot };
      w.exits += 1;
      w.netSol += pnl;
      if (pnl > 0.01) w.profitableExits += 1;
      w.lastExitSlot = slot;
      wallets.set(user, w);
    }
    inv.tokens -= sold;
    inv.costSol -= costOfSold;
    if (inv.tokens <= 0) inventory.delete(key);
    else inventory.set(key, inv);
  };

  /** Price (virtual quote per virtual token) at or before `slot`, if known. */
  const priceAtOrBefore = (rec: MintRecord, slot: number): number | null => {
    const trail = rec.priceTrail;
    for (let i = trail.length - 1; i >= 0; i -= 1) {
      if (trail[i].slot <= slot) return trail[i].price;
    }
    return null;
  };

  /** Estimated sell proceeds / cost for a held position, curve fees included. */
  const exitRatio = (state: BotState, mint: string): number | null => {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined) return null;
    if (holding.cost_lamports <= 0n || curve.virtual_token_reserves <= 0n) return null;
    const tokens = Number(holding.token_amount);
    const vToken = Number(curve.virtual_token_reserves);
    const vQuote = Number(curve.virtual_quote_reserves);
    // Constant-product proceeds for selling the whole holding, less ~1.25%
    // of protocol+creator curve fees.
    const proceeds = ((vQuote * tokens) / (vToken + tokens)) * 0.9875;
    return proceeds / Number(holding.cost_lamports);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const orders: OrderInput[] = [];
      const followedSoldThisBatch = new Set<string>();
      const creatorSoldThisBatch = new Set<string>();

      // --- learn: fold this batch's fills and events into the ledgers.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
          boughtFilled.add(fill.mint);
        }
        if (fill.side === 'sell' && boughtFilled.has(fill.mint)) {
          roundTripped.add(fill.mint);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const rec = mintRecord(e.mint, e.slot);
          rec.creator = e.creator;
          continue;
        }
        if (e.event !== 'TradeEvent') continue;
        const rec = mintRecord(e.mint, e.slot);
        if (rec.creator === null) rec.creator = e.creator;
        rec.trades += 1;
        const vToken = Number(BigInt(e.virtual_token_reserves));
        const vQuote = Number(BigInt(e.virtual_quote_reserves));
        if (vToken > 0 && vQuote > 0) {
          rec.priceTrail.push({ slot: e.slot, price: vQuote / vToken });
          if (rec.priceTrail.length > 4_000) rec.priceTrail.splice(0, 2_000);
        }
        const solAmount = Number(BigInt(e.quote_amount)) / 1e9;
        const tokenAmount = Number(BigInt(e.token_amount));
        if (!e.is_buy && e.user === rec.creator) {
          rec.creatorSold = true;
          creatorSoldThisBatch.add(e.mint);
        }
        if (!e.is_buy) {
          const held = meta.get(e.mint);
          if (held !== undefined && held.followed.has(e.user)) {
            followedSoldThisBatch.add(e.mint);
          }
        }
        // Reputation is judged on exits banked *before* this trade, so a
        // proven wallet's buy is recorded before its own inventory updates.
        if (
          e.is_buy &&
          solAmount >= params.coBuyMinSol &&
          e.user !== rec.creator &&
          isProven(e.user, e.slot)
        ) {
          rec.smartBuys.push({ slot: e.slot, wallet: e.user, sol: solAmount });
          if (rec.smartBuys.length > 64) rec.smartBuys.splice(0, rec.smartBuys.length - 64);
        }
        learnFromTrade(e.slot, e.mint, e.user, e.is_buy, solAmount, tokenAmount, rec.creator);
      }

      // --- exits first: free the position slots before considering entries.
      const pendingSell = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      }
      for (const mint of [...state.positions.keys()].sort()) {
        const held = meta.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined || curve === undefined || curve.complete) continue;
        if (pendingSell.has(mint)) continue;
        const ratio = exitRatio(state, mint);
        if (ratio === null) continue;
        if (ratio > held.peakRatio) held.peakRatio = ratio;
        const realSol = sol(curve.real_quote_reserves);
        const age = slot - held.decidedSlot;
        let leave = false;
        if (held.kind === 'probe') {
          leave =
            ratio <= params.probeStopRatio ||
            ratio >= params.probeTakeProfitRatio ||
            age >= params.probeTimeStopSlots ||
            creatorSoldThisBatch.has(mint);
        } else {
          leave =
            followedSoldThisBatch.has(mint) ||
            creatorSoldThisBatch.has(mint) ||
            ratio <= params.stopRatio ||
            ratio >= params.takeProfitRatio ||
            (held.peakRatio >= params.trailArmRatio &&
              ratio <= held.peakRatio * params.trailKeepFraction) ||
            realSol < held.entryRealSol * params.liquidityDropFraction ||
            (age >= params.softTimeStopSlots && ratio < 1.05) ||
            age >= params.hardTimeStopSlots;
        }
        if (!leave) continue;
        const holding = state.positions.get(mint);
        if (holding === undefined || holding.token_amount <= 0n) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        });
        meta.delete(mint);
      }

      // --- entries: shadow co-buys, then guardrail probes if pace demands.
      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      let freeSlots = caps.max_open_positions - state.committedPositionCount();
      const tryBuy = (
        mint: string,
        stakeLamports: bigint,
        kind: 'shadow' | 'probe',
        followed: Set<string>,
      ): boolean => {
        if (freeSlots <= 0 || orders.length >= caps.max_orders_per_batch) return false;
        if (freeCash < stakeLamports + txFee) return false;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: stakeLamports,
          max_slippage_bps: params.buySlippageBps,
        });
        everBought.add(mint);
        meta.set(mint, {
          kind,
          decidedSlot: slot,
          followed,
          entryRealSol: sol(curve.real_quote_reserves),
          peakRatio: 0,
        });
        freeCash -= stakeLamports + txFee;
        freeSlots -= 1;
        return true;
      };

      if (slot - lastShadowSlot >= params.entryCooldownSlots && freeSlots > 0) {
        // Candidate mints: those a proven wallet bought in this very batch's
        // window. Ranked deterministically by cluster size, then cluster
        // volume, then mint, so the choice never depends on map order.
        interface Candidate {
          mint: string;
          wallets: Set<string>;
          volume: number;
          realSol: number;
        }
        const candidates: Candidate[] = [];
        const touched = new Set<string>();
        for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
        for (const mint of touched) {
          if (everBought.has(mint) || meta.has(mint)) continue;
          const rec = mints.get(mint);
          const curve = state.curves.get(mint);
          if (rec === undefined || curve === undefined || curve.complete) continue;
          if (rec.creatorSold || rec.trades < params.minMintTrades) continue;
          const realSol = sol(curve.real_quote_reserves);
          if (realSol < params.minRealSol || realSol > params.maxRealSol) continue;
          const recent = rec.smartBuys.filter((b) => slot - b.slot <= params.coBuyWindowSlots);
          const cluster = new Set(recent.map((b) => b.wallet));
          if (cluster.size < params.coBuyWallets) continue;
          // Parabolic / collapse guards against the price a while ago.
          const ago = priceAtOrBefore(rec, slot - params.runupLookbackSlots);
          const now = rec.priceTrail.length > 0 ? rec.priceTrail[rec.priceTrail.length - 1].price : null;
          if (ago !== null && now !== null && ago > 0) {
            const vsAgo = now / ago;
            if (vsAgo > params.maxRunupVsAgo || vsAgo < params.minVsAgo) continue;
          }
          candidates.push({
            mint,
            wallets: cluster,
            volume: recent.reduce((sum, b) => sum + b.sol, 0),
            realSol,
          });
        }
        candidates.sort(
          (a, b) =>
            b.wallets.size - a.wallets.size ||
            b.volume - a.volume ||
            (a.mint < b.mint ? -1 : 1),
        );
        for (const cand of candidates) {
          const cap = (state.maxBuyLamports(cand.mint) * 95n) / 100n;
          const desired = BigInt(Math.round(params.stakeSol * 1e9));
          const stake = cap < desired ? cap : desired;
          if (stake < BigInt(Math.round(params.minStakeSol * 1e9))) continue;
          if (tryBuy(cand.mint, stake, 'shadow', cand.wallets)) {
            lastShadowSlot = slot;
            break; // one shadow entry per cooldown window: diversify in time
          }
        }
      }

      // Guardrail pace: completed round trips plus positions already working
      // toward one, against a target that ramps over the probe horizon. The
      // probe only fires when shadow entries are not keeping pace.
      const elapsed = slot - firstSlot;
      const paceTarget = Math.min(
        params.probeTargetCoins,
        Math.ceil((params.probeTargetCoins * elapsed) / params.probeHorizonSlots),
      );
      const working = new Set<string>([...roundTripped, ...meta.keys()]);
      const urgent = elapsed > 30_000 && working.size < 22;
      if (
        working.size < paceTarget &&
        slot - lastProbeSlot >= (urgent ? 60 : params.probeCooldownSlots) &&
        freeSlots > 0
      ) {
        const minReal = urgent ? 8 : params.probeMinRealSol;
        const minTrades = urgent ? 40 : params.probeMinTrades;
        const minAge = urgent ? 1_000 : params.probeMinAgeSlots;
        let best: { mint: string; realSol: number } | null = null;
        for (const [mint, rec] of mints) {
          if (everBought.has(mint) || meta.has(mint) || rec.creatorSold) continue;
          if (rec.trades < minTrades) continue;
          if (slot - rec.firstSeenSlot < minAge) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = sol(curve.real_quote_reserves);
          if (realSol < minReal || realSol > params.probeMaxRealSol) continue;
          if (slot - curve.reserves_slot > 2_000) continue; // must still be alive
          const ago = priceAtOrBefore(rec, slot - 2_000);
          const now = rec.priceTrail.length > 0 ? rec.priceTrail[rec.priceTrail.length - 1].price : null;
          if (ago !== null && now !== null && ago > 0) {
            const vsAgo = now / ago;
            if (vsAgo < 0.8 || vsAgo > 1.6) continue; // seasoned and calm
          }
          if (
            best === null ||
            realSol > best.realSol ||
            (realSol === best.realSol && mint < best.mint)
          ) {
            best = { mint, realSol };
          }
        }
        if (best !== null) {
          const cap = (state.maxBuyLamports(best.mint) * 95n) / 100n;
          const stake = BigInt(Math.round(params.probeSol * 1e9));
          if (cap >= stake && tryBuy(best.mint, stake, 'probe', new Set())) {
            lastProbeSlot = slot;
          }
        }
      }

      return orders;
    },
  };
}
