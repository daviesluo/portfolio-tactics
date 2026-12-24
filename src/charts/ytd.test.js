// Unit tests for the YTD chart math. Pinning the formula's output for a
// handful of hand-crafted scenarios so refactors can't accidentally
// reintroduce the +80% / +21% / +9% misreports we hit during the original
// implementation.
import { describe, it, expect } from 'vitest';
import {
  buildTickerSeries, closeOn, ledgerFor, computeAt, ytdPct, bookScope,
  fetchParamsFor, maFetchParamsFor, RANGES, RANGE_KEYS, MODAL_RANGE_KEYS, modalRangeKey,
  applyVariantFilter, windowSinceLastUsClose, windowBetweenLastTwoUsCloses,
  filterToLastHours, filterToLast24h, fillVenueSessionGrid, resampleToSlots, ledgerMoment, bookAsOf, anchorDateFor, ytdWindow,
} from './ytd.js';
import { netPosition } from '../portfolio/transactions.js';
import { isUsTradingDateStr, usMarketHoursUtc } from '../prices/market_hours.js';

const yearStart      = '2026-01-01';
const yearStartDate  = '2026-01-02';
const liveAnchorDate = '2026-04-27';
const todayMs        = new Date(liveAnchorDate).getTime();

const baseOpts = {
  yearStart,
  yearStartDate,
  todayMs,
  liveAnchorDate,
  useExt: false,
  fxToUSD: () => 1,
};

describe('buildTickerSeries', () => {
  it('uses prior-year-end close as the Jan-1 baseline (Yahoo convention)', () => {
    const ts = buildTickerSeries({
      KO: [
        { date: '2025-12-30', close: 250 },
        { date: '2025-12-31', close: 245 }, // ← this should be janPrice
        { date: '2026-01-02', close: 260 },
        { date: '2026-04-27', close: 270 },
      ],
    }, yearStart, "YTD");
    expect(ts.KO.janPrice).toBe(245);
  });

  it('falls back to the first YTD close when there is no prior-year data', () => {
    const ts = buildTickerSeries({
      NEW: [
        { date: '2026-01-15', close: 100 }, // ticker started trading mid-year
        { date: '2026-04-27', close: 120 },
      ],
    }, yearStart, "YTD");
    expect(ts.NEW.janPrice).toBe(100);
  });

  it('1D regular mode: anchors at marketData.prevClose (yesterday close)', () => {
    const ts = buildTickerSeries({
      KO: [{ date: '2026-04-28T13:30', close: 200 }],
    }, '2026-04-28', '1D', { KO: { prevClose: 195, lastPrice: 198 } }, false);
    expect(ts.KO.janPrice).toBe(195);
  });

  it('1D ext mode: anchors at marketData.lastPrice (today regular close) so chart % matches scoreboard DAY CHANGE', () => {
    // In ext-on AH/PM the perf chart, MC futures cards, and ticker-drill
    // modal all anchor at "the most recent 16:00 ET close that has
    // occurred" = today's 16:00 ET close. Yahoo pins lastPrice to that
    // 16:00 ET print once the market closes, so using md.lastPrice
    // matches the perf chart's close-bar lookup and the card's
    // todayRegularClose lookup.
    const ts = buildTickerSeries({
      KO: [{ date: '2026-04-28T20:00', close: 198 }],
    }, '2026-04-28', '1D', { KO: { prevClose: 195, lastPrice: 198 } }, true);
    expect(ts.KO.janPrice).toBe(198);
  });

  it('1D ext mode falls back to prevClose when lastPrice is missing', () => {
    const ts = buildTickerSeries({
      KO: [{ date: '2026-04-28T13:30', close: 200 }],
    }, '2026-04-28', '1D', { KO: { prevClose: 195 } }, true);
    expect(ts.KO.janPrice).toBe(195);
  });

  it('1D regression: marketData missing the ticker entirely → janPrice null', () => {
    // Reproduces the bug where PerfChart passed marketData (indices/forex
    // only) into buildTickerSeries, so per-stock entries were undefined
    // and the chart silently flat-lined at 0%. With the holdings-merge
    // fix in PerfChart this should no longer happen — but the pin keeps
    // the function honest if a future caller forgets.
    const ts = buildTickerSeries({
      KO: [{ date: '2026-04-28T13:30', close: 200 }],
    }, '2026-04-28', '1D', /* marketData = */ { '^GSPC': { prevClose: 5000 } }, false);
    expect(ts.KO.janPrice).toBeNull();
  });
});

describe('closeOn', () => {
  const ts = buildTickerSeries({
    KO: [
      { date: '2026-01-02', close: 260 },
      { date: '2026-01-05', close: 263 },
      { date: '2026-01-09', close: 268 },
    ],
  }, yearStart, "YTD");

  it('returns the exact close on a known date', () => {
    expect(closeOn(ts, 'KO', '2026-01-05')).toBe(263);
  });

  it('returns the most recent close ≤ date for non-trading days', () => {
    // 2026-01-07 isn't in the series; should pick 2026-01-05's 263.
    expect(closeOn(ts, 'KO', '2026-01-07')).toBe(263);
  });

  it('returns null for unknown tickers or dates before the series', () => {
    expect(closeOn(ts, 'WAT', '2026-01-05')).toBeNull();
    expect(closeOn(ts, 'KO', '2025-12-31')).toBeNull();
  });
});

describe('ledgerFor', () => {
  it('returns h.lots verbatim when the net position matches', () => {
    const lots = [
      { date: '2025-04-01', shares: 10, cost: 100 },
      { date: '2026-01-15', shares: 5,  cost: 110 },
    ];
    expect(ledgerFor({ shares: 15, lots, lastPrice: 200 }, yearStart).lots).toBe(lots);
  });

  it('keeps a ledger that only reconciles once its SALES are counted', () => {
    // The old check summed the BUYS alone, so every holding that had
    // ever been trimmed fell back to one undated block — throwing away
    // the real purchase dates the fills were fetched for. SYK is [•]
    // fills netted to [•] shares.
    const lots = [{ date: '2025-09-26', shares: 100, cost: 150 }];
    const sells = [{ date: '2026-01-05', shares: 30, price: 160 }];
    const out = ledgerFor({ shares: 70, lots, sells, lastPrice: 141.75 }, yearStart);
    expect(out.lots).toBe(lots);
    expect(out.sells).toBe(sells);
  });

  it('falls back to a single yearStart lot when h.lots is missing or stale', () => {
    const out = ledgerFor({ shares: 8, lastPrice: 50 }, yearStart);
    expect(out).toEqual({ lots: [{ date: yearStart, shares: 8, cost: 50 }], sells: [] });
  });

  it('falls back when the net position drifted from h.shares', () => {
    const out = ledgerFor({
      shares: 10,
      lastPrice: 50,
      lots: [{ date: '2025-01-01', shares: 8, cost: 100 }], // mismatched
    }, yearStart);
    expect(out).toEqual({ lots: [{ date: yearStart, shares: 10, cost: 50 }], sells: [] });
  });

  it('drops a stale ledger\'s sales too — the fallback is one clean lot', () => {
    const out = ledgerFor({
      shares: 10, lastPrice: 50,
      lots: [{ date: '2025-01-01', shares: 20, cost: 100 }],
      sells: [{ date: '2025-06-01', shares: 5, price: 120 }],   // nets to 15, not 10
    }, yearStart);
    expect(out.sells).toEqual([]);
  });
});

describe('computeAt — single pre-year lot', () => {
  it('attributes the move from Jan-1 close → today close to YTD', () => {
    // [•] shares of KO bought in [•]. Jan [•] close [•]. Today's close [•].
    // YTD gain = [•] × ([•] - [•]) = $[•] on a basis of $[•] → +[•]%.
    const tickerSeries = buildTickerSeries({
      KO: [
        { date: '2025-12-31', close: 245 },
        { date: '2026-04-27', close: 270 },
      ],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        KO: {
          shares: 10, cost: 100, lastPrice: 270, currency: 'USD',
          lots: [{ date: '2025-04-01', shares: 10, cost: 100 }],
        },
      },
    };
    const result = computeAt({
      ...baseOpts, date: liveAnchorDate, portfolio, tickerSeries,
      marketData: { KO: { lastPrice: 270 } },
    });
    expect(result.basis).toBeCloseTo(2450, 4);
    expect(result.value).toBeCloseTo(2700, 4);
    expect(ytdPct(result)).toBeCloseTo(10.2041, 3);
  });
});

describe('computeAt — cash dilutes the return (matches header DAY CHANGE)', () => {
  it('adds cash to BOTH value and basis so % reflects the whole account', () => {
    // [•] KO @ basis [•] (Jan-[•]) → today [•]: invested gain $[•] on
    // invested basis $[•] = +[•]% ex-cash. With $[•] of cash held,
    // the account basis is $[•] and the same $[•] gain is only +[•]%
    // — the cash-in-denominator metric the scoreboard DAY CHANGE uses.
    const tickerSeries = buildTickerSeries({
      KO: [
        { date: '2025-12-31', close: 245 },
        { date: '2026-04-27', close: 270 },
      ],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        KO: {
          shares: 10, cost: 100, lastPrice: 270, currency: 'USD',
          lots: [{ date: '2025-04-01', shares: 10, cost: 100 }],
        },
        CASH: { shares: 1, cost: 0, lastPrice: 2450, isCash: true, currency: 'USD' },
      },
    };
    const result = computeAt({
      ...baseOpts, date: liveAnchorDate, portfolio, tickerSeries,
      marketData: { KO: { lastPrice: 270 } },
    });
    expect(result.basis).toBeCloseTo(4900, 4);  // 2450 invested + 2450 cash
    expect(result.value).toBeCloseTo(5150, 4);  // 2700 invested + 2450 cash
    expect(ytdPct(result)).toBeCloseTo(5.1020, 3);
  });

  it('no cash holding → unchanged (additive, back-compat)', () => {
    const tickerSeries = buildTickerSeries({
      KO: [{ date: '2025-12-31', close: 245 }, { date: '2026-04-27', close: 270 }],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        KO: { shares: 10, cost: 100, lastPrice: 270, currency: 'USD',
                lots: [{ date: '2025-04-01', shares: 10, cost: 100 }] },
      },
    };
    const result = computeAt({
      ...baseOpts, date: liveAnchorDate, portfolio, tickerSeries,
      marketData: { KO: { lastPrice: 270 } },
    });
    expect(result.basis).toBeCloseTo(2450, 4);
    expect(ytdPct(result)).toBeCloseTo(10.2041, 3);
  });
});

describe('computeAt — prevCloseBasis (1D day-change uses prevClose, not lot.cost)', () => {
  it('a today-dated lot (e.g. T212 sync) uses prevClose as basis, not avgCost', () => {
    // IWDA.L-style: long-held but T212 re-stamps the synthetic lot to
    // `today` at the average cost (50). prevClose 100, now 102. The day
    // change must be +2% (vs prevClose), NOT +104% (vs the 50 cost) —
    // that leak is exactly the chart-vs-scoreboard bug.
    const ts = buildTickerSeries(
      { X: [{ date: '2026-04-27T15:55', close: 102 }] },
      '2026-04-27', '1D', { X: { prevClose: 100, lastPrice: 102 } }, false,
    );
    const portfolio = {
      holdings: {
        X: {
          shares: 10, cost: 50, lastPrice: 102, currency: 'USD', prevClose: 100,
          lots: [{ date: '2026-04-27', shares: 10, cost: 50 }], // dated "today"
        },
      },
    };
    const opts = {
      portfolio, tickerSeries: ts,
      marketData: { X: { prevClose: 100, lastPrice: 102 } },
      yearStart: '2026-04-27', yearStartDate: '2026-04-26', // anchorDay = yesterday
      todayMs: new Date('2026-04-27').getTime(),
      liveAnchorDate: '2026-04-27T15:55', useExt: false, fxToUSD: () => 1,
      date: '2026-04-27T15:55',
    };
    // Default (no flag): today-lot ≥ anchorDay → basis = cost (the bug).
    expect(computeAt(opts).basis).toBeCloseTo(500, 4);   // 10 × 50
    // prevCloseBasis: basis = prevClose for every held lot.
    const fixed = computeAt({ ...opts, prevCloseBasis: true });
    expect(fixed.basis).toBeCloseTo(1000, 4);            // 10 × 100
    expect(fixed.value).toBeCloseTo(1020, 4);            // 10 × 102
    expect(ytdPct(fixed)).toBeCloseTo(2, 6);             // +2% day change, matches scoreboard
  });

  it('prevCloseBasis includes a no-prevClose holding FLAT (in denominator, 0 day change)', () => {
    // SPAX.PVT-style: no prevClose → janPrice null. Must NOT be dropped;
    // instead counted flat (basis = current price) so it sits in the
    // denominator like the scoreboard does, rather than inflating the %.
    const ts = buildTickerSeries(
      { PVT: [] }, '2026-04-27', '1D', { PVT: {} }, false,
    );
    const portfolio = {
      holdings: {
        PVT: {
          shares: 4, cost: 0, lastPrice: 250, currency: 'USD',
          lots: [{ date: '2026-04-27', shares: 4, cost: 250 }],
        },
      },
    };
    const opts = {
      portfolio, tickerSeries: ts, marketData: { PVT: {} },
      yearStart: '2026-04-27', yearStartDate: '2026-04-26',
      todayMs: new Date('2026-04-27').getTime(),
      liveAnchorDate: '2026-04-27T15:55', useExt: false, fxToUSD: () => 1,
      date: '2026-04-27T15:55', prevCloseBasis: true,
    };
    const r = computeAt(opts);
    expect(r.value).toBeCloseTo(1000, 4);  // 4 × 250 (in denominator)
    expect(r.basis).toBeCloseTo(1000, 4);  // flat: basis = current price
    expect(ytdPct(r)).toBeCloseTo(0, 6);   // 0 day change, but counted
  });
});

describe('computeAt — board scope (only positioned holdings count, like the scoreboard)', () => {
  it('skips a holding that is in holdings but not referenced by any position', () => {
    const ts = buildTickerSeries(
      {
        A: [{ date: '2026-04-27T15:55', close: 110 }],
        ORPH: [{ date: '2026-04-27T15:55', close: 300 }],
      },
      '2026-04-27', '1D',
      { A: { prevClose: 100, lastPrice: 110 }, ORPH: { prevClose: 100, lastPrice: 300 } },
      false,
    );
    const portfolio = {
      positions: { ST: { tickers: ['A'] } },              // ORPH not on the board
      holdings: {
        A:    { shares: 10, cost: 50, lastPrice: 110, prevClose: 100, currency: 'USD', lots: [{ date: '2026-01-01', shares: 10, cost: 50 }] },
        ORPH: { shares: 10, cost: 50, lastPrice: 300, prevClose: 100, currency: 'USD', lots: [{ date: '2026-01-01', shares: 10, cost: 50 }] },
      },
    };
    const opts = {
      portfolio, tickerSeries: ts,
      marketData: { A: { prevClose: 100, lastPrice: 110 }, ORPH: { prevClose: 100, lastPrice: 300 } },
      yearStart: '2026-04-27', yearStartDate: '2026-04-26',
      todayMs: new Date('2026-04-27').getTime(),
      liveAnchorDate: '2026-04-27T15:55', useExt: false, fxToUSD: () => 1,
      date: '2026-04-27T15:55', prevCloseBasis: true,
    };
    const r = computeAt(opts);
    // Only A counts: basis [•]×[•] = [•] value [•]×[•] = [•] → +[•]%.
    // ORPH (the huge +[•]% mover) is excluded because it's not on the board.
    expect(r.basis).toBeCloseTo(1000, 4);
    expect(r.value).toBeCloseTo(1100, 4);
    expect(ytdPct(r)).toBeCloseTo(10, 6);
  });
});

describe('bookScope — the board, plus what was sold out of it with its ledger', () => {
  const lot = (shares) => [{ date: '2026-01-05', shares, cost: 10 }];
  const sale = (shares) => [{ date: '2026-03-10', shares, price: 12 }];
  const book = {
    positions: { P: { tickers: ['ON', 'CASH'] } },
    holdings: {
      ON: { shares: 5, lots: lot(5) },
      CASH: { isCash: true, lastPrice: 100 },
      SOLD: { shares: 0, closed: true, lots: lot(5), sells: sale(5) },          // in
      ORPHAN: { shares: 5, lots: lot(5) },                                     // an edit's orphan: out
      HALF: { shares: 0, closed: true, lots: lot(5), sells: sale(3) },         // nets to 2, not 0: out
      BARE: { shares: 0, closed: true },                                       // no ledger: out
    },
  };

  it('counts a closed holding whose ledger nets to zero, and nothing else off the board', () => {
    expect([...(bookScope(book) || [])].sort()).toEqual(['CASH', 'ON', 'SOLD']);
  });

  it('is exactly the board when nothing was sold out', () => {
    const { SOLD, HALF, BARE, ...rest } = book.holdings;
    expect([...(bookScope({ ...book, holdings: rest }) || [])].sort()).toEqual(['CASH', 'ON']);
  });

  it('is null (every holding) when there are no positions, as the unit fixtures need', () => {
    expect(bookScope({ holdings: book.holdings })).toBeNull();
  });

  it('the line carries a sold holding\'s move up to its sale, and nothing after it', () => {
    // KEEP [•] flat at [•]; OLD [•] enter the window at [•] and are sold at
    // [•] inside it. The book made [•] × [•] = [•] and the line counts it:
    // the sale takes its [•] out of the basis as any sale inside a
    // window does (`computeAt — sales`), leaving [•] of value on [•].
    // Before [•]-[•]-[•] OLD was left out: [•] on [•] [•] %.
    const ts = buildTickerSeries({
      KEEP: [{ date: '2026-03-02', close: 50 }, { date: '2026-04-01', close: 50 }],
      OLD: [{ date: '2026-03-02', close: 100 }, { date: '2026-03-10', close: 120 }],
    }, '2026-03-02', '1M');
    const portfolio = {
      positions: { P: { tickers: ['KEEP'] } },
      holdings: {
        KEEP: { shares: 10, lastPrice: 50, lots: [{ date: '2026-01-05', shares: 10, cost: 40 }] },
        OLD: { shares: 0, closed: true, lastPrice: 120, lots: [{ date: '2026-01-05', shares: 10, cost: 90 }],
          sells: [{ date: '2026-03-10', shares: 10, price: 120 }] },
      },
    };
    const at = (date, tickerSeries = ts) => computeAt({ ...baseOpts, date, portfolio, tickerSeries, yearStart: '2026-03-02',
      yearStartDate: '2026-03-02', todayMs: Date.parse('2026-04-01'), liveAnchorDate: '' });
    expect(at('2026-03-02')).toEqual({ value: 1500, basis: 1500, later: 0 });
    expect(at('2026-03-09')).toEqual({ value: 1500, basis: 1500, later: 0 });  // OLD's 100 carried to the 9th
    expect(at('2026-04-01')).toEqual({ value: 500, basis: 300, later: 0 });   // 1,500 − the 1,200 it was sold for
    expect(ytdPct(at('2026-04-01'))).toBeCloseTo(66.6667, 3);      // (500 − 300) / 300
    // With no price history for OLD at all it is left out, not priced from its rows: 500 on 500.
    const { OLD, ...noOld } = ts;
    expect(at('2026-04-01', noOld)).toEqual({ value: 500, basis: 500, later: 0 });
  });
});

describe('computeAt — single year lot', () => {
  it('uses lot.cost (not Jan-1 price) as the basis for in-year purchases', () => {
    // A made-up MCD lot: 4 bought at [•] on Feb [•], [•]. Today [•]. YTD gain on
    // this lot = 4 × (213.74 - 160) = 214.96 on basis 640 → +33.59%.
    // A naive implementation that used Jan-1 price as basis would mis-
    // attribute Net's Jan→Feb price drop as a YTD gain (the +21% bug).
    const tickerSeries = buildTickerSeries({
      MCD: [
        { date: '2025-12-31', close: 130 },     // Jan-1 baseline (NOT used)
        { date: '2026-02-23', close: 160 },     // purchase day
        { date: '2026-04-27', close: 213.74 },
      ],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        MCD: {
          shares: 4, cost: 160, lastPrice: 213.74, currency: 'USD',
          lots: [{ date: '2026-02-23', shares: 4, cost: 160 }],
        },
      },
    };
    const result = computeAt({
      ...baseOpts, date: liveAnchorDate, portfolio, tickerSeries,
      marketData: { MCD: { lastPrice: 213.74 } },
    });
    expect(result.basis).toBeCloseTo(640, 4);
    expect(result.value).toBeCloseTo(854.96, 2);
    expect(ytdPct(result)).toBeCloseTo(33.5875, 2);
  });

  it('contributes 0 on the lot.date itself (basis = value at cost)', () => {
    const tickerSeries = buildTickerSeries({
      MCD: [{ date: '2026-02-23', close: 160 }],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        MCD: {
          shares: 4, cost: 160, lastPrice: 160, currency: 'USD',
          lots: [{ date: '2026-02-23', shares: 4, cost: 160 }],
        },
      },
    };
    const r = computeAt({
      ...baseOpts, date: '2026-02-23', portfolio, tickerSeries,
    });
    expect(r.value).toBeCloseTo(r.basis, 4);
  });
});

describe('computeAt — mixed pre-year + year lots in one ticker', () => {
  it('combines both bases correctly (the Yahoo +16.78% scenario in miniature)', () => {
    // KO: [•] shares pre-year (basis at Jan-[•] = [•]), [•] shares in-year
    // (basis at cost = [•]). Today's close = [•].
    //   Pre-year contribution = [•] × ([•] - [•]) = $[•] on basis $[•]
    //   Year     contribution = [•]  × ([•] - [•]) = $[•] on basis $[•]
    //   Total: $[•] / $[•] = [•]%
    const tickerSeries = buildTickerSeries({
      KO: [
        { date: '2025-12-31', close: 245 },
        { date: '2026-03-15', close: 250 },
        { date: '2026-04-27', close: 270 },
      ],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        KO: {
          shares: 15, cost: 246.67, lastPrice: 270, currency: 'USD',
          lots: [
            { date: '2025-04-01', shares: 10, cost: 100 },
            { date: '2026-03-15', shares: 5,  cost: 250 },
          ],
        },
      },
    };
    const r = computeAt({
      ...baseOpts, date: liveAnchorDate, portfolio, tickerSeries,
      marketData: { KO: { lastPrice: 270 } },
    });
    expect(r.basis).toBeCloseTo(3700, 4);
    expect(r.value).toBeCloseTo(4050, 4);
    expect(ytdPct(r)).toBeCloseTo(9.4595, 3);
  });
});

describe('computeAt — a holding with no baseline counts FLAT, not absent', () => {
  it('lands in BOTH numerator and denominator at its own price', () => {
    // Closed form. KO: [•] sh, Jan-[•] baseline [•] now [•].
    //   basis [•] value [•] → +[•] % on its own.
    // [•]: a CN fund with no fetchable history at all. It did not
    // move as far as this chart can tell, so it is worth [•] x [•] =
    // [•] in BOTH numerator and denominator.
    //   true combined return = [•] / [•] = +[•] %
    // The old code hit `continue` and dropped the fund from both sums,
    // reporting +[•] % — the whole holding missing from the value line
    // and from the denominator of the percentage.
    const tickerSeries = buildTickerSeries({
      KO: [
        { date: '2025-12-31', close: 245 },
        { date: '2026-04-27', close: 270 },
      ],
      // 005827: no entry — no Yahoo history for a CN fund
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        KO: {
          shares: 10, cost: 100, lastPrice: 270, currency: 'USD',
          lots: [{ date: '2025-04-01', shares: 10, cost: 100 }],
        },
        '005827': {
          shares: 1000, cost: 1.5, lastPrice: 1.6, currency: 'CNY',
          lots: [{ date: '2024-06-01', shares: 1000, cost: 1.5 }],
        },
      },
    };
    const r = computeAt({
      ...baseOpts, date: liveAnchorDate, portfolio, tickerSeries,
      marketData: { KO: { lastPrice: 270 } },
    });
    expect(r.basis).toBeCloseTo(4050, 4);
    expect(r.value).toBeCloseTo(4300, 4);
    expect(ytdPct(r)).toBeCloseTo(6.1728, 3);
  });
});

describe('computeAt — a series that starts inside the window carries its first close backwards', () => {
  it('does not invent a move from lot cost before the first bar', () => {
    // Closed form. One holding, [•] shares bought at [•] in [•]. Its
    // fetchable history only starts on [•]-[•]-[•] at [•] and ends at [•].
    // On [•]-[•]-[•] the honest answer is "flat at the first close we
    // have" = [•]/share, so value = [•].
    //
    // The old code had no bar at or before that date, so it interpolated
    // between lot cost ([•]) and today's price ([•]) on the calendar —
    // manufacturing a price the stock never printed and a move it never
    // made.
    const tickerSeries = buildTickerSeries({
      NEWCO: [
        { date: '2026-04-20', close: 100 },
        { date: '2026-04-27', close: 110 },
      ],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        NEWCO: {
          shares: 10, cost: 50, lastPrice: 110, currency: 'USD',
          lots: [{ date: '2025-06-01', shares: 10, cost: 50 }],
        },
      },
    };
    const early = computeAt({
      ...baseOpts, date: '2026-04-01', portfolio, tickerSeries, marketData: {},
    });
    expect(early.value).toBeCloseTo(1000, 4);
    // Counterfactual: the interpolation the old code used would have put
    // this point at 50 + (110-50) * (Apr 1 - Jun 1 2025)/(Apr 27 - Jun 1
    // 2025) per share — well above 100 — so a carried-back 1000 is only
    // reachable with the fix in place.
    const known = computeAt({
      ...baseOpts, date: '2026-04-20', portfolio, tickerSeries, marketData: {},
    });
    expect(known.value).toBeCloseTo(1000, 4);
  });
});

describe('computeAt — live endpoint uses marketData lastPrice', () => {
  it('overrides historical close with live marketData on the anchor date', () => {
    // Same setup as the basic case, but live price diverges from yesterday's
    // historical close. The chart's last point should track the live price.
    const tickerSeries = buildTickerSeries({
      KO: [
        { date: '2025-12-31', close: 245 },
        { date: '2026-04-27', close: 270 },     // historical
      ],
    }, yearStart, "YTD");
    const portfolio = {
      holdings: {
        KO: {
          shares: 10, cost: 100, lastPrice: 280, currency: 'USD',  // live ↑
          lots: [{ date: '2025-04-01', shares: 10, cost: 100 }],
        },
      },
    };
    const r = computeAt({
      ...baseOpts, date: liveAnchorDate, portfolio, tickerSeries,
      marketData: { KO: { lastPrice: 280 } },
    });
    // Should use 280 (live), not 270 (historical).
    expect(r.value).toBeCloseTo(2800, 4);
    expect(ytdPct(r)).toBeCloseTo(14.286, 2);
  });
});

describe('computeAt — shutAfter: past the close with extended hours off, only what moves then moves', () => {
  // Davies (2026-12-21): 1W with extended hours off at a weekend put a board strategy's weekend NAV into its last step. The
  // panel now goes on past the cash index's last print on the strategies' bars (perf_chart.jsx `bookTailDates`); at those
  // points a stock is at its close, as at the live point, though a recorded after-hours print sits in its bars.
  const tickerSeries = buildTickerSeries({
    ACME: [{ date: '2026-09-18T19:55', close: 224 }, { date: '2026-09-18T23:55', close: 232 }],
    'a private slot': [{ date: '2026-09-18T16:00', close: 1 }, { date: '2026-09-19T08:00', close: 1.1 }],
  }, '2026-09-18T13:30', '1W', {}, false, true);
  const portfolio = {
    holdings: {
      ACME: { shares: 10, cost: 150, lastPrice: 224, currency: 'USD', lots: [{ date: '2026-01-02', shares: 10, cost: 150 }] },
      'a private slot': { shares: 300, cost: 1, lastPrice: 1.2, currency: 'USD', lots: [{ date: '2026-09-01', shares: 300, cost: 1 }] },
    },
  };
  const opts = {
    ...baseOpts, yearStart: '2026-09-18T13:30', yearStartDate: '2026-09-18T13:30', liveAnchorDate: '2026-09-19T16:30',
    todayMs: Date.parse('2026-09-19T16:30:00Z'), portfolio, tickerSeries,
    marketData: { ACME: { lastPrice: 224 }, 'a private slot': { lastPrice: 1.2 } },
  };
  const movesWhenShut = (/** @type {string} */ t) => t === 'a private slot';
  it('values the stock at its close and the strategy at its bar', () => {
    const r = computeAt({ ...opts, date: '2026-09-19T08:00', shutAfter: '2026-09-18T19:55', movesWhenShut });
    expect(r.value).toBeCloseTo(2240 + 330, 6);
  });
  it('the bars alone without it (the after-hours print 232), and at or before the print', () => {
    expect(computeAt({ ...opts, date: '2026-09-19T08:00' }).value).toBeCloseTo(2320 + 330, 6);
    expect(computeAt({ ...opts, date: '2026-09-18T19:55', shutAfter: '2026-09-18T19:55', movesWhenShut }).value)
      .toBeCloseTo(2240 + 300, 6);
  });
});

describe('computeAt — 1D intraday date comparison (Codex #43 regression)', () => {
  it("treats a lot bought today as in-anchor (basis = cost) even when the chart's date is a YYYY-MM-DDTHH:MM intraday string", () => {
    // Ticker series uses intraday timestamps. anchorDate / yearStartDate
    // are intraday strings too. A lot dated "2026-04-28" must NOT be
    // classified as pre-anchor (which would use prevClose as basis); it
    // should use lot.cost.
    const tickerSeries = buildTickerSeries({
      KO: [
        { date: '2026-04-28T13:30', close: 200 },
        { date: '2026-04-28T15:00', close: 210 },
        { date: '2026-04-28T19:55', close: 215 },
      ],
    }, '2026-04-28', '1D', { KO: { prevClose: 195 } });

    const portfolio = {
      holdings: {
        KO: {
          shares: 10, cost: 200, lastPrice: 215, currency: 'USD',
          // Lot bought TODAY at $200/share.
          lots: [{ date: '2026-04-28', shares: 10, cost: 200 }],
        },
      },
    };
    const r = computeAt({
      ...baseOpts,
      yearStart: '2026-04-28',
      yearStartDate: '2026-04-28T13:30',          // ← intraday format
      liveAnchorDate: '2026-04-28T19:55',
      date: '2026-04-28T19:55',
      portfolio, tickerSeries,
      marketData: { KO: { lastPrice: 215, prevClose: 195 } },
    });
    // Basis must be [•] × [•] = $[•] (lot.cost), NOT [•] × [•] = $[•]
    // (prevClose). The bug Codex flagged would compute the latter.
    expect(r.basis).toBeCloseTo(2000, 4);
    expect(r.value).toBeCloseTo(2150, 4);
    expect(ytdPct(r)).toBeCloseTo(7.5, 3);
  });
});

describe('1Y range (ticker-modal-only)', () => {
  it('RANGES carries a 1Y entry: 1y daily bars', () => {
    expect(RANGES['1Y']).toEqual({ yahooRange: '1y', interval: '1d', label: '1Y' });
  });
  it('RANGE_KEYS stays the 5 PerfChart ranges — 1Y is NOT one of them', () => {
    // The PerfChart maps RANGE_KEYS for its buttons + its Jan-1-basis
    // math has no trailing-12-month model, so 1Y must stay out of it.
    expect(RANGE_KEYS).toEqual(['1D', '1W', '1M', '3M', 'YTD']);
    expect(RANGE_KEYS).not.toContain('1Y');
  });
  it('fetchParamsFor("1Y") → 1y / 1d / no pre-post, std variant', () => {
    expect(fetchParamsFor('1Y', false, 'regular')).toEqual({
      yahooRange: '1y', interval: '1d', includePrePost: false, variant: 'std',
    });
    // Toggle/phase don't change a non-1D daily range.
    expect(fetchParamsFor('1Y', true, 'overnight')).toEqual({
      yahooRange: '1y', interval: '1d', includePrePost: false, variant: 'std',
    });
  });
  it('RANGES carries a 6M entry: 6mo daily bars, modal-only like 1Y', () => {
    expect(RANGES['6M']).toEqual({ yahooRange: '6mo', interval: '1d', label: '6M' });
    expect(RANGE_KEYS).not.toContain('6M');
    expect(fetchParamsFor('6M', true, 'overnight')).toEqual({
      yahooRange: '6mo', interval: '1d', includePrePost: false, variant: 'std',
    });
  });
  it('the modal\'s ranges put 6M where YTD was; the portfolio panel keeps YTD', () => {
    expect(MODAL_RANGE_KEYS).toEqual(['1D', '1W', '1M', '3M', '6M', '1Y']);
    expect(RANGE_KEYS).toContain('YTD');
  });
  it('an old YTD key maps to 6M, every other key is left alone', () => {
    expect(modalRangeKey('YTD')).toBe('6M');
    for (const k of ['1D', '1W', '1M', '3M', '6M', '1Y', 'PE', 'PS']) expect(modalRangeKey(k)).toBe(k);
  });
  it('maFetchParamsFor("6M") pulls 1y of daily bars: ~126 bars ahead of the window, past the 50-day MA', () => {
    expect(maFetchParamsFor('6M')).toEqual({ range: '1y', interval: '1d' });
  });
  it('maFetchParamsFor("1Y") pulls 2y of daily bars so the 50-day MA is seeded at the left edge', () => {
    expect(maFetchParamsFor('1Y')).toEqual({ range: '2y', interval: '1d' });
  });
});

describe('applyVariantFilter', () => {
  // Two days of intraday bars; the trailing one is "now-ish" so the
  // 24h / latest-day windows have something to keep.
  const today = new Date().toISOString().slice(0, 10);
  const yest = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const series = [
    { date: `${yest}T14:00`, close: 1 },
    { date: `${yest}T15:00`, close: 2 },
    { date: `${today}T14:00`, close: 3 },
    { date: `${today}T15:00`, close: 4 },
  ];

  it("'closed' is the same trailing 24h as reg/ext, not the latest calendar day", () => {
    // It used to take the latest CALENDAR day. The two agree for most of
    // the day and disagree right after UTC midnight — which is exactly
    // when this assertion started failing, on a bar from "yesterday"
    // that is still inside the trailing 24 h. The sibling test below
    // already learned this lesson; asserting against `reg` plus a FIXED
    // far-past bar makes it independent of the clock.
    const withStale = [{ date: '2020-01-01T01:00', close: 0 }, ...series];
    const out = applyVariantFilter(withStale, 'closed');
    expect(out).toEqual(applyVariantFilter(withStale, 'reg'));
    expect(out.some(p => p.date.startsWith('2020'))).toBe(false);
  });

  it("'reg' and 'ext' trim to the trailing 24h", () => {
    // Both route through filterToLast24h, so a bar > 24h old is dropped.
    // The stale bar uses a FIXED far-past date (not `yest`): `${yest}T01:00`
    // is only ~23h old when the suite happens to run in the 00:00-01:00 UTC
    // window, so it slips inside the 24h cutoff and the bar isn't trimmed —
    // a time-of-day flake. A fixed old date is unambiguously >24h old always.
    const old = [{ date: '2020-01-01T01:00', close: 0 }, ...series];
    expect(applyVariantFilter(old, 'reg').length).toBeLessThan(old.length);
    expect(applyVariantFilter(old, 'ext')).toEqual(applyVariantFilter(old, 'reg'));
  });

  it('an unrecognised variant (daily range) returns the series unchanged', () => {
    expect(applyVariantFilter(series, 'std')).toBe(series);
    expect(applyVariantFilter(series, undefined)).toBe(series);
  });

  it('falsy data passes straight through (no per-caller guard needed)', () => {
    expect(applyVariantFilter(null, 'closed')).toBeNull();
    expect(applyVariantFilter(undefined, 'reg')).toBeUndefined();
  });
});

describe('windowSinceLastUsClose (crypto 1D ext-off, market-OPEN window)', () => {
  const mh = { closeHh: 20, closeMm: 0 }; // 16:00 EDT = 20:00 UTC

  it('slices from the most recent 16:00-ET (20:00 UTC) close bar to the end', () => {
    const pts = [
      { date: '2026-06-15T18:00', close: 1 },   // before the close (dropped)
      { date: '2026-06-15T20:00', close: 2 },   // ← the close bar
      { date: '2026-06-15T22:00', close: 3 },   // after-hours
      { date: '2026-06-16T01:00', close: 4 },   // overnight
    ];
    expect(windowSinceLastUsClose(pts, mh)).toEqual([
      { date: '2026-06-15T20:00', close: 2 },
      { date: '2026-06-15T22:00', close: 3 },
      { date: '2026-06-16T01:00', close: 4 },
    ]);
  });

  it('picks the LATEST close bar when two sessions are present', () => {
    const pts = [
      { date: '2026-06-15T20:00', close: 1 },   // prev close
      { date: '2026-06-16T14:00', close: 2 },
      { date: '2026-06-16T20:00', close: 3 },   // ← latest close bar
      { date: '2026-06-16T22:00', close: 4 },
    ];
    expect((windowSinceLastUsClose(pts, mh) || []).map((p) => p.date))
      .toEqual(['2026-06-16T20:00', '2026-06-16T22:00']);
  });

  it('returns the input unchanged when there is no exact-close bar / no mh / empty', () => {
    const pts = [{ date: '2026-06-15T19:55', close: 1 }, { date: '2026-06-15T20:05', close: 2 }];
    expect(windowSinceLastUsClose(pts, mh)).toBe(pts);   // no 20:00 bar
    expect(windowSinceLastUsClose(pts, null)).toBe(pts);
    expect(windowSinceLastUsClose([], mh)).toEqual([]);
  });
});

describe('windowBetweenLastTwoUsCloses (crypto 1D ext-off, market-CLOSED window)', () => {
  const mh = { closeHh: 20, closeMm: 0 }; // 16:00 EDT = 20:00 UTC

  it('slices the last COMPLETE close-to-close day (prev close → last close, inclusive)', () => {
    const pts = [
      { date: '2026-06-14T20:00', close: 1 },   // older close (ignored)
      { date: '2026-06-15T14:00', close: 2 },
      { date: '2026-06-15T20:00', close: 3 },   // ← prev close (window start)
      { date: '2026-06-15T22:00', close: 4 },   // overnight inside the day
      { date: '2026-06-16T14:00', close: 5 },
      { date: '2026-06-16T20:00', close: 6 },   // ← last close (window end)
      { date: '2026-06-16T22:00', close: 7 },   // after the last close (dropped)
    ];
    expect((windowBetweenLastTwoUsCloses(pts, mh) || []).map((p) => p.date))
      .toEqual([
        '2026-06-15T20:00',
        '2026-06-15T22:00',
        '2026-06-16T14:00',
        '2026-06-16T20:00',
      ]);
  });

  it('ends AT the last close — bars after it are dropped (ext-off hides the overnight move)', () => {
    const pts = [
      { date: '2026-06-15T20:00', close: 1 },   // prev close
      { date: '2026-06-16T20:00', close: 2 },   // last close
      { date: '2026-06-16T23:00', close: 3 },   // overnight after the last close
    ];
    expect((windowBetweenLastTwoUsCloses(pts, mh) || []).map((p) => p.date))
      .toEqual(['2026-06-15T20:00', '2026-06-16T20:00']);
  });

  it('falls back to start→close when only one close bar is present', () => {
    const pts = [
      { date: '2026-06-16T14:00', close: 1 },
      { date: '2026-06-16T20:00', close: 2 },   // the only close
      { date: '2026-06-16T22:00', close: 3 },   // dropped (after the close)
    ];
    expect((windowBetweenLastTwoUsCloses(pts, mh) || []).map((p) => p.date))
      .toEqual(['2026-06-16T14:00', '2026-06-16T20:00']);
  });

  it('returns the input unchanged with no close bar / no mh / empty', () => {
    const pts = [{ date: '2026-06-15T19:55', close: 1 }, { date: '2026-06-15T21:05', close: 2 }];
    expect(windowBetweenLastTwoUsCloses(pts, mh)).toBe(pts);
    expect(windowBetweenLastTwoUsCloses(pts, null)).toBe(pts);
    expect(windowBetweenLastTwoUsCloses([], mh)).toEqual([]);
  });

  it('with isTradingDay: skips weekend / holiday 16:00 bars, keys off real US closes (long Jul-4 weekend)', () => {
    // A 24/7 crypto has a 16:00-ET bar every day. Over the Jul-3-2026
    // Independence-Day weekend (Fri holiday + Sat + Sun) the last two "closes"
    // would be Sat/Sun bars without the filter; with the real calendar the
    // window is the Wed→Thu (Jul 1→2) close-to-close trading day.
    const pts = [
      { date: '2026-07-01T20:00', close: 100 },  // Wed close (trading) ← prev
      { date: '2026-07-02T14:00', close: 105 },
      { date: '2026-07-02T20:00', close: 110 },  // Thu close (trading) ← last
      { date: '2026-07-03T20:00', close: 120 },  // Fri 16:00 — Independence Day, skip
      { date: '2026-07-04T20:00', close: 130 },  // Sat 16:00 — weekend, skip
      { date: '2026-07-05T20:00', close: 125 },  // Sun 16:00 — weekend, skip
      { date: '2026-07-05T22:00', close: 128 },  // after
    ];
    expect((windowBetweenLastTwoUsCloses(pts, mh, isUsTradingDateStr) || []).map((p) => p.date))
      .toEqual(['2026-07-01T20:00', '2026-07-02T14:00', '2026-07-02T20:00']);
  });
});

describe('windowSinceLastUsClose with isTradingDay', () => {
  const mh = { closeHh: 20, closeMm: 0 };
  it('slices from the most recent TRADING-day close, skipping weekend/holiday bars', () => {
    const pts = [
      { date: '2026-07-02T20:00', close: 110 },  // Thu close (trading) ← real close
      { date: '2026-07-03T20:00', close: 120 },  // Fri 16:00 — holiday, skip
      { date: '2026-07-04T20:00', close: 130 },  // Sat 16:00 — weekend, skip
      { date: '2026-07-05T12:00', close: 125 },  // Sun midday
    ];
    expect((windowSinceLastUsClose(pts, mh, isUsTradingDateStr) || []).map((p) => p.date))
      .toEqual(['2026-07-02T20:00', '2026-07-03T20:00', '2026-07-04T20:00', '2026-07-05T12:00']);
  });
});

describe('filterToLastHours', () => {
  it('keeps only bars inside the trailing window; filterToLast24h is the 24 h case', () => {
    const now = Date.now();
    const iso = (hAgo) => new Date(now - hAgo * 3600 * 1000).toISOString().slice(0, 16);
    const pts = [
      { date: iso(50), close: 1 },  // 50 h old
      { date: iso(40), close: 2 },  // 40 h old
      { date: iso(2),  close: 3 },  // 2 h old
      { date: iso(1),  close: 4 },  // 1 h old
    ];
    // 48 h window keeps 40/2/1 h, drops the 50 h bar.
    expect(filterToLastHours(pts, 48).map((p) => p.close)).toEqual([2, 3, 4]);
    // 24 h delegates identically to filterToLast24h (keeps only 2/1 h).
    expect(filterToLast24h(pts)).toEqual(filterToLastHours(pts, 24));
    expect(filterToLast24h(pts).map((p) => p.close)).toEqual([3, 4]);
  });
});

describe('fillVenueSessionGrid (sparse-tape venue listing → fixed 07:00–21:00 frame)', () => {
  const SESSION = { tz: 'Europe/London', startMin: 7 * 60, endMin: 21 * 60 };
  const P = (date, close, volume = 100) => ({ date, close, volume });

  it('BST day: grid spans 06:00Z–20:00Z (07:00–21:00 UK), gaps carry the last close flat', () => {
    // Sparse tape: prints at 07:00, 07:20 and 17:30 UK only.
    const pts = [
      P('2026-07-15T06:00', 3.9),
      P('2026-07-15T06:20', 4.0),
      P('2026-07-15T16:30', 3.8),
    ];
    const now = new Date('2026-07-15T22:00:00Z').getTime();   // after the close
    const out = fillVenueSessionGrid(pts, SESSION, now) || [];
    // 06:00Z → 20:00Z inclusive at 5-min steps = 169 slots.
    expect(out.length).toBe(169);
    expect(out[0]).toEqual(P('2026-07-15T06:00', 3.9));          // real bar passes through
    expect(out[1]).toEqual({ date: '2026-07-15T06:05', close: 3.9, volume: 0 });  // flat gap
    expect(out[4]).toEqual(P('2026-07-15T06:20', 4.0));          // next real bar
    // The tail runs flat at the 17:30-UK print all the way to 21:00 UK.
    expect(out[out.length - 1]).toEqual({ date: '2026-07-15T20:00', close: 3.8, volume: 0 });
    expect(out.every((p) => p.date <= '2026-07-15T20:00' && p.date >= '2026-07-15T06:00')).toBe(true);
  });

  it('LIVE day: the grid is capped at the last completed 5-min slot, not future-flat to 21:00', () => {
    const pts = [P('2026-07-15T06:00', 3.9)];
    const now = new Date('2026-07-15T10:03:00Z').getTime();
    const out = fillVenueSessionGrid(pts, SESSION, now) || [];
    expect(out[out.length - 1].date).toBe('2026-07-15T10:00');
    expect(out.length).toBe(49);   // 06:00 → 10:00 inclusive
  });

  it('leading slots before the first print backfill flat at the first close', () => {
    const pts = [P('2026-07-15T06:20', 4.0)];
    const now = new Date('2026-07-15T07:00:00Z').getTime();
    const out = fillVenueSessionGrid(pts, SESSION, now) || [];
    expect(out[0]).toEqual({ date: '2026-07-15T06:00', close: 4.0, volume: 0 });
    expect(out[4]).toEqual(P('2026-07-15T06:20', 4.0));
  });

  it('GMT (winter) day: 07:00–21:00 UK = 07:00Z–21:00Z', () => {
    const pts = [P('2026-01-14T07:00', 3.5), P('2026-01-14T12:00', 3.6)];
    const now = new Date('2026-01-14T22:00:00Z').getTime();
    const out = fillVenueSessionGrid(pts, SESSION, now) || [];
    expect(out[0].date).toBe('2026-01-14T07:00');
    expect(out[out.length - 1]).toEqual({ date: '2026-01-14T21:00', close: 3.6, volume: 0 });
  });

  it('out-of-frame prints are dropped; empty/malformed input passes through', () => {
    const pts = [P('2026-07-15T05:00', 9.9), P('2026-07-15T06:00', 3.9), P('2026-07-15T06:05', 3.95)];
    const now = new Date('2026-07-15T06:10:00Z').getTime();
    const out = fillVenueSessionGrid(pts, SESSION, now) || [];
    // 05:00Z (06:00 UK — pre-frame) never appears; frame starts 06:00Z.
    expect(out.every((p) => p.date >= '2026-07-15T06:00')).toBe(true);
    expect(fillVenueSessionGrid([], SESSION)).toEqual([]);
    expect(fillVenueSessionGrid(null, SESSION)).toBeNull();
    const noSession = [P('2026-07-15T06:00', 1)];
    expect(fillVenueSessionGrid(noSession, null)).toBe(noSession);
  });
});

describe('buildTickerSeries — the performance panel anchors at the window start', () => {
  const hist = {
    ACME: [
      { date: '2026-08-18T14:00', close: 200 },
      { date: '2026-08-18T17:00', close: 220 },
      { date: '2026-08-18T19:55', close: 240 },
    ],
  };
  const marketData = { ACME: { prevClose: 220, lastPrice: 240 } };

  it('1D still anchors on the previous close by default (the day-chart convention)', () => {
    const ts = buildTickerSeries(hist, '2026-08-18', '1D', marketData, false);
    expect(ts.ACME.janPrice).toBe(220);
  });

  it('…but takes the window\'s first bar when asked to', () => {
    const ts = buildTickerSeries(hist, '2026-08-18', '1D', marketData, false, true);
    expect(ts.ACME.janPrice).toBe(200);
  });

  it('the difference is a whole percentage point on the panel', () => {
    // Closed form. [•] shares + $[•] cash, window [•] -> [•]:
    //   value      [•] -> [•] a clean +[•] % move
    //   prevClose basis [•] x [•] + [•] = [•]
    //     first point ([•]-[•])/[•] = -[•] %
    //     last  point ([•]-[•])/[•] = +[•] %
    //     rebased                       = +[•] %   <- not the move
    //   window-start basis [•] x [•] + [•] = [•]
    //     first point [•] %, last point +[•] %    <- the move
    // The Investment view of the same window reads +[•] % either way,
    // so the first reading put two numbers for one quantity on one
    // screen — which is the bug class that matters most here.
    const portfolio = {
      holdings: {
        ACME: { shares: 10, cost: 200, lastPrice: 240, currency: 'USD',
                lots: [{ date: '2026-01-02', shares: 10, cost: 200 }] },
        CASH: { shares: 1, cost: 0, lastPrice: 500, isCash: true },
      },
    };
    const opts = {
      ...baseOpts, portfolio, marketData,
      yearStart: '2026-08-18', yearStartDate: '2026-08-18T14:00',
      liveAnchorDate: '2026-08-18T19:55', todayMs: Date.parse('2026-08-18T19:55Z'),
    };
    const pctFor = (anchorAtWindowStart) => {
      const ts = buildTickerSeries(hist, '2026-08-18', '1D', marketData, false, anchorAtWindowStart);
      const at = (date) => {
        const r = computeAt({ ...opts, tickerSeries: ts, date });
        return r.basis > 0 ? ((r.value - r.basis) / r.basis) * 100 : 0;
      };
      return at('2026-08-18T19:55') - at('2026-08-18T14:00');
    };
    expect(pctFor(false)).toBeCloseTo(14.81, 2);
    expect(pctFor(true)).toBeCloseTo(16.00, 2);
  });
});

// The value line has to survive a position being sold DOWN, not just
// bought into. Skipping sales said a trimmed holding was still whole —
// and the ledger is the broker's executed fills now, so this is the
// ordinary case rather than an edge one.
//
// Each case is checked against arithmetic done by hand, because the
// alternative is a formula that agrees with itself.
describe('computeAt — sales', () => {
  const series = (pts) => ({
    X: {
      janPrice: 120,
      series: pts.map(([d, c]) => ({ date: d, close: c })),
      map: Object.fromEntries(pts),
    },
  });
  const BARS = [['2026-01-01', 120], ['2026-06-01', 140], ['2026-08-18', 150]];
  const base = {
    tickerSeries: series(BARS), marketData: {}, yearStart: '2026-01-01',
    yearStartDate: '2026-01-01', todayMs: Date.parse('2026-08-18'),
    liveAnchorDate: '', useExt: false, fxToUSD: () => 1,
  };
  const portfolio = (lots, sells) => ({
    holdings: { X: { shares: lots.reduce((n, l) => n + l.shares, 0) - sells.reduce((n, s) => n + s.shares, 0), lots, sells, lastPrice: 150 } },
    positions: { P: { tickers: ['X'] } },
  });

  it('a sale before the window removes those shares at the anchor price', () => {
    // Bought [•] @ [•] in [•] sold [•] @ [•] in [•]. Six shares enter the
    // window at [•] and are worth [•] now: [•] → [•] +[•]%.
    const out = computeAt({
      ...base, date: '2026-08-18',
      portfolio: portfolio(
        [{ date: '2025-03-01', shares: 10, cost: 100 }],
        [{ date: '2025-09-01', shares: 4, price: 130 }],
      ),
    });
    expect(out.value).toBeCloseTo(900, 9);
    expect(out.basis).toBeCloseTo(720, 9);
  });

  it('a sale inside the window takes its proceeds out of the basis', () => {
    // Ten shares enter at [•] (=[•]). Selling [•] @ [•] takes [•] out, so
    // [•] of capital is left standing behind six shares now worth [•].
    const out = computeAt({
      ...base, date: '2026-08-18',
      portfolio: portfolio(
        [{ date: '2025-03-01', shares: 10, cost: 100 }],
        [{ date: '2026-06-01', shares: 4, price: 130 }],
      ),
    });
    expect(out.value).toBeCloseTo(900, 9);
    expect(out.basis).toBeCloseTo(680, 9);
  });

  it('bought and sold inside the window nets to what netPosition says', () => {
    // Buy [•] @ [•] and sell [•] @ [•] both inside: [•] in, [•] back out,
    // [•] behind six shares — a net cost of [•] each, which is exactly
    // what `netPosition` reports for the same ledger.
    const out = computeAt({
      ...base, date: '2026-08-18',
      portfolio: portfolio(
        [{ date: '2026-02-01', shares: 10, cost: 100 }],
        [{ date: '2026-06-01', shares: 4, price: 130 }],
      ),
    });
    expect(out.value).toBeCloseTo(900, 9);
    expect(out.basis).toBeCloseTo(480, 9);
    expect(out.basis / 6).toBeCloseTo(netPosition(
      [{ date: '2026-02-01', shares: 10, cost: 100 }],
      [{ date: '2026-06-01', shares: 4, price: 130 }],
    ).avgCost, 9);
  });

  it('a sale still to come is not counted early', () => {
    const ledger = [
      [{ date: '2025-03-01', shares: 10, cost: 100 }],
      [{ date: '2026-08-01', shares: 4, price: 130 }],
    ];
    const before = computeAt({ ...base, date: '2026-06-01', portfolio: portfolio(...ledger) });
    expect(before.value).toBeCloseTo(10 * 140, 9);   // all ten still held
    const after = computeAt({ ...base, date: '2026-08-18', portfolio: portfolio(...ledger) });
    expect(after.value).toBeCloseTo(6 * 150, 9);
  });

  it('a fully sold-out position is worth nothing, not its old size', () => {
    const out = computeAt({
      ...base, date: '2026-08-18',
      portfolio: portfolio(
        [{ date: '2025-03-01', shares: 10, cost: 100 }],
        [{ date: '2026-06-01', shares: 10, price: 130 }],
      ),
    });
    expect(out.value).toBeCloseTo(0, 9);
  });
});

describe('resampleToSlots — the 3M chart\'s explicit grid', () => {
  const at = (iso) => Date.parse(iso + 'Z');
  // One September weekday's six slots, in UTC (BST + EDT: London
  // 01/05/09/13/17 and a 21:00 London close).
  const SLOTS = ['2026-09-17T00:00', '2026-09-17T04:00', '2026-09-17T08:00',
                 '2026-09-17T12:00', '2026-09-17T16:00', '2026-09-17T20:00'].map(at);

  it('each slot takes the last bar at or before it', () => {
    const bars = [
      { date: '2026-09-16T19:30', close: 100 },
      { date: '2026-09-16T20:30', close: 101 },   // yesterday's last print
      { date: '2026-09-17T13:30', close: 110 },   // US open, EDT
      { date: '2026-09-17T19:30', close: 120 },   // closing bar
    ];
    expect(resampleToSlots(bars, SLOTS)).toEqual([
      { date: '2026-09-17T00:00', close: 101 },
      { date: '2026-09-17T04:00', close: 101 },
      { date: '2026-09-17T08:00', close: 101 },
      { date: '2026-09-17T12:00', close: 101 },   // US hasn't opened
      { date: '2026-09-17T16:00', close: 110 },
      { date: '2026-09-17T20:00', close: 120 },   // the close
    ]);
  });

  it('the overnight slots carry the previous close — they do not interpolate', () => {
    const out = resampleToSlots(
      [{ date: '2026-09-16T20:30', close: 101 }, { date: '2026-09-17T19:30', close: 141 }],
      SLOTS,
    );
    // A 40-point gap; four slots sit inside it and every one reads 101.
    expect(out.slice(0, 5).map(p => p.close)).toEqual([101, 101, 101, 101, 101]);
    expect(out[5].close).toBe(141);
  });

  it('a date-only bar counts as that day\'s CLOSE, not its 00:00', () => {
    // A CN fund's NAV is published once, in the evening. Plain string
    // comparison puts '2026-09-17' before '2026-09-17T01:00', so without
    // this the 01:00 slot would read a price set nineteen hours later.
    const nav = [{ date: '2026-09-16', close: 9 }, { date: '2026-09-17', close: 10 }];
    expect(resampleToSlots(nav, SLOTS).map(p => p.close)).toEqual([9, 9, 9, 9, 9, 9]);
    // It does become available on the NEXT day's grid.
    expect(resampleToSlots(nav, [at('2026-09-18T00:00')])).toEqual([
      { date: '2026-09-18T00:00', close: 10 },
    ]);
  });

  it('slots before the series starts emit nothing rather than a guess', () => {
    expect(resampleToSlots([{ date: '2026-09-17T19:00', close: 5 }], SLOTS)).toEqual([
      { date: '2026-09-17T20:00', close: 5 },
    ]);
  });

  it('unsorted input is sorted, and empty input stays empty', () => {
    const shuffled = [
      { date: '2026-09-17T19:30', close: 120 },
      { date: '2026-09-16T20:30', close: 101 },
    ];
    expect(resampleToSlots(shuffled, SLOTS).map(p => p.close)).toEqual([101, 101, 101, 101, 101, 120]);
    expect(resampleToSlots([], SLOTS)).toEqual([]);
    expect(resampleToSlots(/** @type {any} */ (null), SLOTS)).toEqual([]);
    expect(resampleToSlots([{ date: '2026-09-17T19:30', close: 1 }], /** @type {any} */ (null))).toEqual([]);
  });
});

describe('the four-hour grid on a multi-venue book — why 3M samples overnight at all', () => {
  // A September weekday: the UK is on BST and the US on EDT, so the
  // London slots 01/05/09/13/17 are UTC 00/04/08/12/16 and the US close
  // (21:00 London) is 20:00 UTC.
  const SLOTS = ['2026-09-17T00:00', '2026-09-17T04:00', '2026-09-17T08:00',
                 '2026-09-17T12:00', '2026-09-17T16:00', '2026-09-17T20:00'];

  // 60-minute bars, each venue printing only while it is open.
  const HIST = {
    // US regular session, 13:30-20:00 UTC under EDT.
    NVDA: [
      { date: '2026-09-16T19:30', close: 100 },   // yesterday's last bar
      { date: '2026-09-17T13:30', close: 100 },
      { date: '2026-09-17T15:30', close: 104 },
      { date: '2026-09-17T19:30', close: 110 },   // the closing bar
    ],
    // Hong Kong, 01:30-08:00 UTC under HKT.
    '0700.HK': [
      { date: '2026-09-16T07:30', close: 400 },   // yesterday's HK close
      { date: '2026-09-17T01:30', close: 400 },
      { date: '2026-09-17T03:30', close: 420 },
      { date: '2026-09-17T07:30', close: 440 },
    ],
  };
  const PORTFOLIO = {
    holdings: {
      NVDA:      { shares: 10,  cost: 50,  currency: 'USD', lastPrice: 110,
                   lots: [{ date: '2026-01-05', shares: 10,  cost: 50 }] },
      '0700.HK': { shares: 100, cost: 300, currency: 'HKD', lastPrice: 440,
                   lots: [{ date: '2026-01-05', shares: 100, cost: 300 }] },
    },
  };
  const FX = (/** @type {string} */ cur) => (cur === 'HKD' ? 0.128 : 1);
  const anchor = '2026-06-16';

  const valueAt = (hist, date) => computeAt({
    portfolio: PORTFOLIO,
    tickerSeries: buildTickerSeries(hist, anchor, '3M', {}, false, true),
    marketData: {},
    yearStart: anchor,
    yearStartDate: SLOTS[0],
    todayMs: Date.parse('2026-09-17T20:00Z'),
    liveAnchorDate: 'never',     // no live substitution: pure history
    useExt: false,
    fxToUSD: FX,
    date,
  }).value;

  it('the book moves at slots where the US tape is shut, because other venues are not', () => {
    const vals = SLOTS.map(d => valueAt(HIST, d));
    // Closed form, 10 NVDA in USD + 100 0700.HK at HKD 0.128:
    //   00:00  10x100 + 100x400x0.128 = 1000 + 5120 = 6120
    //   04:00  10x100 + 100x420x0.128 = 1000 + 5376 = 6376   HK open
    //   08:00  10x100 + 100x440x0.128 = 1000 + 5632 = 6632   HK closed at 440
    //   12:00  unchanged — HK shut, US not open yet          = 6632
    //   16:00  10x104 + 5632                                 = 6672   US open
    //   20:00  10x110 + 5632                                 = 6732   US close
    expect(vals.map(v => Math.round(v * 100) / 100))
      .toEqual([6120, 6376, 6632, 6632, 6672, 6732]);
  });

  it('a daily grid collapses all of that into one point', () => {
    // The counterfactual for the whole change. Give the same book the
    // bars 3M USED to fetch — one close a day — and sample it the way
    // 3M used to be sampled, and the day is a single number: every
    // overnight move above is simply not in the series.
    const daily = {
      NVDA:      [{ date: '2026-09-16', close: 100 }, { date: '2026-09-17', close: 110 }],
      '0700.HK': [{ date: '2026-09-16', close: 400 }, { date: '2026-09-17', close: 440 }],
    };
    expect(valueAt(daily, '2026-09-17')).toBeCloseTo(6732, 2);
    expect(new Set(SLOTS.map(d => valueAt(HIST, d))).size).toBe(5);
  });

  it('the benchmark is flat across those same overnight slots, and honestly so', () => {
    // ^GSPC has no tape at 01:00 London. The index's value there IS its
    // previous close, so carrying it forward is not a drawing artifact
    // — it is the difference the panel exists to show: the book moved
    // overnight and the S&P did not.
    const gspc = [
      { date: '2026-09-16T19:30', close: 5000 },
      { date: '2026-09-17T13:30', close: 5000 },
      { date: '2026-09-17T15:30', close: 5050 },
      { date: '2026-09-17T19:30', close: 5100 },
    ];
    expect(resampleToSlots(gspc, SLOTS.map(d => Date.parse(d + 'Z'))).map(p => p.close))
      .toEqual([5000, 5000, 5000, 5000, 5050, 5100]);
  });
});

// A coin's 1D with extended hours off reads from US close to US close, and on the day after Thanksgiving the close was 13:00
// ET (18:00 UTC). Thanksgiving itself has no close, though the coin printed at 21:00 UTC.
describe('crypto 1D US-session windows around an early close', () => {
  const pts = ['2026-11-25T20:55', '2026-11-25T21:00', '2026-11-26T21:00', '2026-11-27T17:55', '2026-11-27T18:00',
    '2026-11-27T18:30', '2026-11-27T21:00', '2026-11-27T22:30'].map((date, i) => ({ date, close: 100 + i }));
  const mh = usMarketHoursUtc(new Date('2026-11-27T22:30:00Z'));
  it('market closed: Wednesday 16:00 ET to Friday 13:00 ET, skipping the holiday', () => {
    expect(windowBetweenLastTwoUsCloses(pts, mh, isUsTradingDateStr)?.map((p) => p.date))
      .toEqual(['2026-11-25T21:00', '2026-11-26T21:00', '2026-11-27T17:55', '2026-11-27T18:00']);
  });
  it('the session open: from Wednesday\'s close (the half-day morning)', () => {
    const morning = pts.slice(0, 4);
    expect(windowSinceLastUsClose(morning, usMarketHoursUtc(new Date('2026-11-27T17:56:00Z')), isUsTradingDateStr)?.[0]?.date)
      .toBe('2026-11-25T21:00');
  });
});

// A lot or sale that carries the minute it was booked (`at`) is in the book from that minute; the live point is the book now.
// Made-up figures (QUOTES-IN-HISTORY, 2026-12-21).
describe('ledgerMoment and bookAsOf — when an event is in the book, and when the live point reads it', () => {
  it('takes a well-formed minute over the day, and the day otherwise', () => {
    expect(ledgerMoment({ date: '2026-12-17', at: '2026-12-17T15:30' })).toBe('2026-12-17T15:30');
    expect(ledgerMoment({ date: '2026-12-17', at: '2026-12-17 15:30' })).toBe('2026-12-17');
    expect(ledgerMoment({ date: '2026-12-17' })).toBe('2026-12-17');
  });
  it('reads the live point at now, never earlier than the point itself', () => {
    const now = Date.parse('2026-12-19T16:30:00Z');
    expect(bookAsOf('2026-12-18T19:55', true, now)).toBe('2026-12-19T16:30');
    expect(bookAsOf('2026-12-18', true, now)).toBe('2026-12-19T16:30');
    expect(bookAsOf('2026-12-18T19:55', false, now)).toBe('2026-12-18T19:55');
    expect(bookAsOf('2026-12-20T10:00', true, now)).toBe('2026-12-20T10:00');
  });
  it('computeAt: a timed lot is held from its minute, its money `later` before it; a lot by its day all that day', () => {
    const ts = buildTickerSeries({ X: [{ date: '2026-12-17T14:00', close: 10 }, { date: '2026-12-17T17:00', close: 10 }] }, '2026-12-17', '1W', {}, false, true);
    const holding = (/** @type {any} */ lot) => ({ holdings: { X: { shares: 15, lastPrice: 10, lots: [{ date: '2026-01-02', shares: 10, cost: 8 }, lot] } } });
    const opts = { tickerSeries: ts, yearStart: '2026-12-17', yearStartDate: '2026-12-17T14:00', todayMs: Date.parse('2026-12-17T23:00:00Z'),
      liveAnchorDate: '2026-12-17T17:00', useExt: false, fxToUSD: () => 1 };
    const timed = holding({ date: '2026-12-17', at: '2026-12-17T15:30', shares: 5, cost: 10 });
    expect(computeAt({ ...opts, portfolio: timed, date: '2026-12-17T14:00' })).toEqual({ value: 100, basis: 100, later: 50 });
    expect(computeAt({ ...opts, portfolio: timed, date: '2026-12-17T17:00' })).toEqual({ value: 150, basis: 150, later: 0 });
    // By its day alone (no `at`): in the book at 14:00 already, as before; nothing `later`.
    const daily = holding({ date: '2026-12-17', shares: 5, cost: 10 });
    expect(computeAt({ ...opts, portfolio: daily, date: '2026-12-17T14:00' })).toEqual({ value: 150, basis: 150, later: 0 });
  });
});

// YTD counts from last year's [•] December close (Davies, [•]-[•]-[•]). Made-up book, worked by hand:
//   ACME [•] bought in [•] at [•]: [•] December close [•] first session [•] now [•]; [•] more bought on [•] March at [•].
//   $[•] cash. Basis [•] x [•] + [•] = [•] and [•] x [•] = [•] from [•] March.
//   [•] Dec [•] ([•] %), [•] Jan [•] (+[•] %), now [•] x [•] + [•] = [•] on [•]: +[•] %.
//   From the first session's close (until then): basis [•] [•] on [•] +[•] %.
describe('ytdWindow: YTD\'s points, from the 31 December close', () => {
  const bar = (/** @type {string} */ date, /** @type {number} */ close) => ({ date, close });
  const SP = [bar('2025-12-30', 4980), bar('2025-12-31', 5000), bar('2026-01-02', 5050), bar('2026-04-27', 5500)];
  const now = new Date('2026-04-27T21:00:00Z');

  it('starts at last year\'s last close, and the book\'s value there is its basis', () => {
    const win = ytdWindow(SP, now);
    expect(win).toEqual([bar('2025-12-31', 5000), bar('2026-01-02', 5050), bar('2026-04-27', 5500)]);
    const portfolio = { holdings: {
      ACME: { shares: 12, lastPrice: 240, lots: [{ date: '2025-06-02', shares: 10, cost: 150 }, { date: '2026-03-02', shares: 2, cost: 220 }] },
      CASH: { shares: 1, lastPrice: 500, isCash: true },
    } };
    const tickerSeries = buildTickerSeries({
      ACME: [bar('2025-12-31', 200), bar('2026-01-02', 210), bar('2026-04-27', 240)],
    }, anchorDateFor('YTD', now), 'YTD', {}, false, true);
    const at = (/** @type {string} */ date) => computeAt({
      date, portfolio, tickerSeries, marketData: {}, yearStart: win[0].date, yearStartDate: anchorDateFor('YTD', now),
      todayMs: now.getTime(), liveAnchorDate: '2026-04-27', useExt: false, fxToUSD: () => 1,
    });
    expect(at('2025-12-31')).toMatchObject({ value: 2500, basis: 2500 });
    expect(ytdPct(at('2026-01-02'))).toBeCloseTo(4, 6);
    expect(at('2026-04-27')).toMatchObject({ value: 3380, basis: 2940 });
    expect(ytdPct(at('2026-04-27'))).toBeCloseTo(14.9660, 3);
  });

  it('the close is 31 December\'s whatever day the market last traded, and the year is the UTC one', () => {
    // 2028 ends on a Sunday: its last session is Friday the 29th.
    expect(ytdWindow([bar('2028-12-29', 100), bar('2029-01-02', 101)], new Date('2029-01-02T22:00:00Z'))[0]).toEqual(bar('2028-12-31', 100));
    expect(anchorDateFor('YTD', new Date('2026-12-31T23:59:59Z'))).toBe('2026-01-01');
    expect(anchorDateFor('YTD', new Date('2027-01-01T00:00:00Z'))).toBe('2027-01-01');
  });

  it('before the year\'s first bar the second point is today, at the quote or that same close', () => {
    const old = [bar('2026-12-30', 4990), bar('2026-12-31', 5000)];
    const day1 = new Date('2027-01-01T00:30:00Z');
    expect(ytdWindow(old, day1)).toEqual([bar('2026-12-31', 5000), bar('2027-01-01', 5000)]);
    expect(ytdWindow(old, day1, 5030)[1]).toEqual(bar('2027-01-01', 5030));
  });

  it('with no bar of the year before, the year\'s own bars alone; with none at all, nothing', () => {
    expect(ytdWindow(SP.slice(2), now)).toEqual(SP.slice(2));
    expect(ytdWindow([], now)).toEqual([]);
  });
});
