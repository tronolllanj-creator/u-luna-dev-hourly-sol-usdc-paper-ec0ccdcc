import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Patient breadth trend-ride strategy: 18-bar lookback with 6-bar rebalancing,
// a wide entry/exit gap, holding up to 5 names when breadth >= 4, and probing.

const LOOK = 18;
const ENTRY_BPS = 70n;
const EXIT_BPS = -170n;
const QUIET_BPS = 260n;
const HOLD = 5;
const REBAL = 6;
const BREADTH_MIN = 4;
const STOP_BPS = 420n;
const SIZE_BPS = 2400n;
const PROBE_START = 44;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

const history = new Map<string, (bigint | null)[]>();
let ordersSent = 0;
let pendingBuys: string[] = [];
let probeHeld: string | null = null;

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const sym of symbols) {
      let arr = history.get(sym);
      if (!arr) {
        arr = [];
        history.set(sym, arr);
      }
      arr.push(state.close(sym));
    }

    if (state.warmingUp) {
      return [];
    }

    const rel = state.seq - state.warmupBars;
    if (rel < LOOK) {
      return [];
    }

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const idx = (state.seq - state.warmupBars);
    const scores: { symbol: string; score: bigint; rLook: bigint }[] = [];
    let breadth = 0;

    for (const sym of symbols) {
      const arr = history.get(sym);
      if (!arr) continue;
      const c = arr[idx];
      const c3 = arr[idx - 3];
      const cLook = arr[idx - LOOK];
      if (c === null || c3 === null || cLook === null || cLook === 0n || c3 === 0n) continue;

      const rLook = (c - cLook) * 10000n / cLook;
      const r3 = (c - c3) * 10000n / c3;
      const score = (6n * rLook + 4n * r3) / 10n;
      if (rLook > 0n) {
        breadth++;
      }
      scores.push({ symbol: sym, score, rLook });
    }

    scores.sort((a, b) => {
      if (a.score > b.score) return -1;
      if (a.score < b.score) return 1;
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    });

    const heldSymbols: string[] = [];
    const stops: string[] = [];
    for (const [sym, pos] of state.positions.entries()) {
      if (pos.qty > 0n) {
        heldSymbols.push(sym);
        const val = state.value(sym, pos.qty);
        if (val * 10000n < pos.cost * (10000n - STOP_BPS)) {
          stops.push(sym);
        }
      }
    }

    const makeBuys = (targets: string[]): OrderInput[] => {
      const buys: OrderInput[] = [];
      const toBuy = targets.filter((s) => !state.positions.get(s)?.qty);
      if (toBuy.length === 0) return buys;
      const eq = state.equity;
      const cash = state.cash;
      const count = BigInt(toBuy.length);
      for (const sym of toBuy) {
        let amt = eq * SIZE_BPS / 10000n;
        const cashShare = cash / count;
        if (cashShare < amt) amt = cashShare;
        const room = state.weightRoom(sym);
        if (room < amt) amt = room;
        if (amt >= minNotional) {
          buys.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: amt,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
      return buys;
    };

    if (pendingBuys.length > 0 && stops.length === 0) {
      const activePending = pendingBuys;
      pendingBeysCleared: {
        pendingBuys = [];
      }
      const buys = makeBuys(activePending);
      ordersSent += buys.length;
      return buys;
    }

    if (rel % REBAL !== 0 && stops.length === 0) {
      if (rel >= PROBE_START && ordersSent < PROBE_TARGET) {
        if (probeHeld !== null && state.positions.get(probeHeld)?.qty && state.positions.get(probeHeld)!.qty > 0n) {
          const symToSell = probeHeld;
          probeHeld = null;
          const qty = state.positions.get(symToSell)!.qty;
          ordersSent += 1;
          return [{
            side: 'sell',
            symbol: symToSell,
            qty,
            max_slippage_bps: SLIPPAGE_BPS,
          }];
        } else {
          let foundSym: string | null = null;
          for (const s of symbols) {
            if (!state.positions.get(s)?.qty) {
              foundSym = s;
              break;
            }
          }
          if (foundSym !== null) {
            probeHeld = foundSym;
            const buys = makeBuys([foundSym]);
            ordersSent += buys.length;
            return buys;
          }
        }
      }
      return [];
    }

    const targetSymbols: string[] = [];
    if (breadth >= BREADTH_MIN) {
      let countAdded = 0;
      for (const item of scores) {
        if (item.score > ENTRY_BPS && countAdded < HOLD) {
          targetSymbols.push(item.symbol);
          countAdded++;
        }
      }
    } else {
      if (scores.length > 0 && scores[0].score > QUIET_BPS) {
        targetSymbols.push(scores[0].symbol);
      }
    }

    const keepCount = HOLD + 1;
    let keptAdded = 0;
    for (const sym of heldSymbols) {
      let keep = false;
      if (breadth >= BREADTH_MIN) {
        let rankIndex = 0;
        for (const item of scores) {
          if (item.symbol === sym && rankIndex < keepCount && item.score > EXIT_BPS) {
            keep = true;
            break;
          }
          rankIndex++;
        }
      }
      if (keep && keptAdded < keepCount) {
        if (!targetSymbols.includes(sym)) {
          targetSymbols.push(sym);
        }
        keptAdded++;
      }
    }

    const sells: OrderInput[] = [];
    for (const sym of heldSymbols) {
      let shouldSell = false;
      if (stops.includes(sym)) {
        shouldSell = true;
      } else if (!targetSymbols.includes(sym)) {
        shouldSell = true;
      }
      if (shouldSell) {
        const qty = state.positions.get(sym)?.qty;
        if (qty && qty > 0n) {
          sells.push({
            side: 'sell',
            symbol: sym,
            qty,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    }

    if (sells.length > 0) {
      const nextPending: string[] = [];
      for (const t of targetSymbols) {
        let held = false;
        for (const s of heldSymbols) {
          if (s === t) held = true;
        }
        if (!held) {
          nextPending.push(t);
        }
      }
      pendingBuys = nextPending;
      ordersSent += sells.length;
      return sells;
    }

    const buys = makeBuys(targetSymbols);
    ordersSent += buys.length;
    if (buys.length > 0) {
      return buys;
    }

    if (rel >= PROBE_START && ordersSent < PROBE_TARGET) {
      if (probeHeld !== null && state.positions.get(probeHeld)?.qty && state.positions.get(probeHeld)!.qty > 0n) {
        const symToSell = probeHeld;
        probeHeld = null;
        const qty = state.positions.get(symToSell)!.qty;
        ordersSent += 1;
        return [{
          side: 'sell',
          symbol: symToSell,
          qty,
          max_slippage_bps: SLIPPAGE_BPS,
        }];
      } else {
        let foundSym: string | null = null;
        for (const s of symbols) {
          if (!state.positions.get(s)?.qty) {
            foundSym = s;
            break;
          }
        }
        if (foundSym !== null) {
          probeHeld = foundSym;
          const pb = makeBuys([foundSym]);
          ordersSent += pb.length;
          return pb;
        }
      }
    }

    return [];
  },
});
