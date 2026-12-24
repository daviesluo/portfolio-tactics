// @vitest-environment jsdom
// YTD from the [•] December close, and the performance panel over New Year (Davies, [•]-[•]-[•]).
//
// Until then YTD started at the first session's close: that session's move was in neither line, and from [•] January until the
// second session opened both tabs drew nothing. Made-up money, every figure worked by hand:
//
//   closes      [•]-[•]-[•]  [•]-[•]-[•] ... [•]-[•]-[•]  [•]-[•]-[•]  [•]-[•]-[•]  [•]-[•]-[•]
//   ^GSPC          [•]        [•]           [•]        [•]        [•]        [•]
//   ACME            [•]         [•]            [•]         [•]         [•]         [•]
//   the book    ACME [•] bought in [•] at [•] $[•] cash: deposited [•]
//
//   [•] Dec [•] [•]:[•]   [•]'s YTD: [•] -> [•] +[•] %; S&P [•] -> [•] +[•] %
//                        (from the first session: [•] -> [•] +[•] %, S&P [•] -> [•] +[•] %)
//   [•] Jan to Mon [•] Jan before the open   the one close, [•] and [•] and now at the same prices: two points, +[•] %
//   Mon [•] Jan, [•]:[•]     ACME [•] S&P [•] in the session: [•] +[•] %; +[•] %
//   Tue [•] Jan, [•]:[•]     Monday's closes: [•] +[•] %; +[•] %
//   Tue [•] Jan, [•]:[•]     ACME [•] S&P [•]; [•] BETA bought that day at [•] now [•]: [•] + [•] + [•] = [•] on
//                        [•] + [•]: [•] / [•] = +[•] %; S&P +[•] %. VALUE [•] -> [•] +[•] %, DEPOSITED [•] -> [•]
//                        +[•] %
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const ctl = vi.hoisted(() => ({ answer: /** @type {(symbols: string[]) => any} */ (() => ({})) }));

vi.mock('../prices/historical.js', async () => {
  const actual = /** @type {any} */ (await vi.importActual('../prices/historical.js'));
  return {
    ...actual,
    fetchHistoricalBatch: vi.fn((symbols) => Promise.resolve(ctl.answer(symbols))),
    fetchHistorical: vi.fn(() => Promise.resolve(null)),
  };
});
vi.mock('../prices/price_snapshots.js', async () => {
  const actual = /** @type {any} */ (await vi.importActual('../prices/price_snapshots.js'));
  return { ...actual, refreshPriceSnapshots: vi.fn(() => Promise.resolve([])), readCachedPriceSnapshots: vi.fn(() => null) };
});
vi.mock('../prices/chart_store.js', () => {
  /** @type {Map<string, any>} */
  const store = new Map();
  const noop = { get: () => null, set: () => {}, del: () => {}, keys: () => [], pruneOlderThan: () => {} };
  return {
    YtdStore: {
      get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, v), del: (k) => store.delete(k),
      keys: () => Array.from(store.keys()), pruneOlderThan: () => {}, _testClear: () => store.clear(),
    },
    ChartStore: noop, MaStore: noop, chartStoresReady: () => true, hydrateAllChartStores: () => Promise.resolve(),
  };
});
vi.mock('../app/ops_error.js', () => ({ reportError: vi.fn() }));
vi.mock('../prices/overnight_intraday.js', async () => {
  const actual = /** @type {any} */ (await vi.importActual('../prices/overnight_intraday.js'));
  return { ...actual, fetchOvernightSeries: vi.fn(() => Promise.resolve(null)) };
});

import { PerfChart } from './perf_chart.jsx';
import { YtdStore } from '../prices/chart_store.js';

const DAYS = ['2025-12-31', '2026-01-02', '2026-12-30', '2026-12-31', '2027-01-04', '2027-01-05'];
const bars = (/** @type {number[]} */ closes, skip = 0) => closes.map((close, i) => ({ date: DAYS[skip + i], close }));
/** @type {Record<string, any[]>} */
const CLOSES = {
  '^GSPC': bars([4000, 4040, 4990, 5000, 5050, 5080]),
  ACME: bars([100, 110, 198, 200, 210, 215]),
  BETA: bars([90, 90, 94, 95, 98, 101]),
  GAMMA: bars([50, 55], 3),
  LATE: bars([40], 4),        // its first bar is Monday's
};
const lot = (date, shares, cost) => ({ date, shares, cost });
const holding = (shares, cost, lastPrice, lots) => ({ shares, cost, lastPrice, prevClose: lastPrice, dayPct: 0, currency: 'USD', ...(lots ? { lots } : {}) });
const bookOf = (/** @type {Record<string, any>} */ h) => ({
  positions: { CM: { role: 'MID', tickers: Object.keys(h) }, GK: { role: 'GK', tickers: ['CASH'] } },
  holdings: { ...h, CASH: { shares: 1, cost: 0, lastPrice: 500, dayPct: 0, isCash: true } },
  depositFxRates: { USD: 1 },
});
const acmeAt = (/** @type {number} */ price) => holding(10, 150, price, [lot('2025-06-02', 10, 150)]);

/** The rows the chart function answers with once the sessions up to `last` have a bar. */
const upTo = (/** @type {string} */ last) => (/** @type {string[]} */ symbols) => Object.fromEntries(symbols
  .filter((s) => CLOSES[s]).map((s) => [s, CLOSES[s].filter((b) => b.date <= last)]));

const legend = (c) => Array.from(c.querySelectorAll('.perf-val')).map((n) => n.textContent);
const points = (c) => Array.from(c.querySelectorAll('svg path[d^="M"]')).map((p) => (p.getAttribute('d') || '').split('L').length);
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const chart = (portfolio, sp, view, props = {}) => (
  <PerfChart portfolio={portfolio} marketData={{ '^GSPC': { lastPrice: sp, prevClose: sp } }} extendedHours={false} phase="overnight"
    rangeKey="YTD" setRangeKey={() => {}} view={view} {...props} />
);

beforeEach(() => {
  cleanup();
  localStorage.clear();
  /** @type {any} */ (YtdStore)._testClear();
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => { vi.useRealTimers(); });

const flat = ['+0.00%', '+0.00%'];
const TURN = [
  // [now, last session with a bar, ACME, the S&P card, vs S&P 500, INVESTMENT, points]
  ['2026-12-31T23:30:00Z', '2026-12-31', 200, 5000, ['+66.67%', '+25.00%'], ['+66.67%', '+0.00%'], 4],
  ['2027-01-01T00:30:00Z', '2026-12-31', 200, 5000, flat, flat, 2],
  ['2027-01-01T12:00:00Z', '2026-12-31', 200, 5000, flat, flat, 2],
  ['2027-01-02T12:00:00Z', '2026-12-31', 200, 5000, flat, flat, 2],
  ['2027-01-04T10:00:00Z', '2026-12-31', 200, 5000, flat, flat, 2],
  // In the session on rows fetched that morning (YTD's keep twelve hours): the S&P's second point is its card's price.
  ['2027-01-04T15:00:00Z', '2026-12-31', 206, 5030, ['+2.40%', '+0.60%'], ['+2.40%', '+0.00%'], 2],
  ['2027-01-05T12:00:00Z', '2027-01-04', 210, 5050, ['+4.00%', '+1.00%'], ['+4.00%', '+0.00%'], 2],
];

describe('YTD from the 31 December close, over New Year', () => {
  it.each(TURN)('%s', async (now, last, acme, sp, vsSp, inv, pts) => {
    vi.setSystemTime(new Date(/** @type {string} */ (now)));
    ctl.answer = upTo(/** @type {string} */ (last));
    for (const [view, want] of [['sp', vsSp], ['investment', inv]]) {
      const { container, unmount } = render(chart(bookOf({ ACME: acmeAt(/** @type {number} */ (acme)) }), sp, view));
      await settle();
      expect(container.querySelector('.sparkline-empty')).toBeNull();
      expect(legend(container)).toEqual(want);
      expect(points(container)).toEqual([pts, pts]);
      unmount();
    }
  });

  it('a lot bought in the year counts from its cost on its date, and is paid in then', async () => {
    vi.setSystemTime(new Date('2027-01-05T15:00:00Z'));
    ctl.answer = upTo('2027-01-05');
    const book = bookOf({ ACME: acmeAt(216), BETA: holding(5, 100, 102, [lot('2027-01-05', 5, 100)]) });
    for (const [view, want] of [['sp', ['+5.67%', '+1.60%']], ['investment', ['+26.80%', '+25.00%']]]) {
      const { container, unmount } = render(chart(book, 5080, view));
      await settle();
      expect(legend(container)).toEqual(want);
      unmount();
    }
  });

  // GAMMA has no ledger (4 held, 50 -> 55), DELTA no history at all (2 at 100, flat), LATE no bar before Monday's 40 (5 held
  // since 2025, now 44): 2500 + 200 + 200 + 200 = 3100 -> 2600 + 220 + 200 + 220 = 3240, +4.52 %.
  it('owned with no ledger, no history, or no bar by 31 December: in the book from the first point, at what is known', async () => {
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'));
    ctl.answer = upTo('2027-01-04');
    const book = bookOf({
      ACME: acmeAt(210), GAMMA: holding(4, 30, 55), DELTA: holding(2, 90, 100, [lot('2025-03-03', 2, 90)]),
      LATE: holding(5, 10, 44, [lot('2025-03-03', 5, 10)]),
    });
    for (const [view, want] of [['sp', ['+4.52%', '+1.00%']], ['investment', ['+4.52%', '+0.00%']]]) {
      const { container, unmount } = render(chart(book, 5050, view));
      await settle();
      expect(legend(container)).toEqual(want);
      unmount();
    }
  });

  it('a page left open over midnight turns to the new year, and an answer that comes back empty does not blank it', async () => {
    vi.setSystemTime(new Date('2026-12-31T23:59:30Z'));
    ctl.answer = upTo('2026-12-31');
    const book = bookOf({ ACME: acmeAt(200) });
    const at = (/** @type {string} */ iso) => { vi.setSystemTime(new Date(iso)); return Date.parse(iso); };
    const { container, rerender } = render(chart(book, 5000, 'sp', { refreshedAt: Date.now() }));
    await settle();
    expect(legend(container)).toEqual(['+66.67%', '+25.00%']);
    ctl.answer = () => ({});
    rerender(chart({ ...book }, 5000, 'sp', { refreshedAt: at('2027-01-01T00:00:30Z') }));
    await settle();
    expect(container.querySelector('.sparkline-empty')).toBeNull();
    expect(legend(container)).toEqual(flat);
  });

  it('a first load that found nothing draws once a later refresh brings the bars', async () => {
    vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
    ctl.answer = () => ({});
    const book = bookOf({ ACME: acmeAt(200) });
    const { container, rerender } = render(chart(book, 5000, 'sp', { refreshedAt: 1 }));
    await settle();
    expect(container.querySelector('.sparkline-empty')?.textContent).toBe("Couldn't load history");
    ctl.answer = upTo('2026-12-31');
    rerender(chart(book, 5000, 'sp', { refreshedAt: 2 }));
    await settle();
    expect(legend(container)).toEqual(flat);
  });
});
