// Pure portfolio-performance chart math, extracted from PerfChart so it's
// unit-testable independently of React rendering, network fetches and DOM
// state. Supports five time ranges (1D / 1W / 1M / 3M / YTD); the formula
// is the same for all of them, only the anchor price (chart's leftmost
// "starting value") differs.
//
// Range catalogue:

import { netPosition } from '../portfolio/transactions.js';
import { isUsCloseStamp } from '../prices/market_hours.js';

/**
 * @typedef {'1D'|'1W'|'1M'|'3M'|'YTD'} RangeKey
 */
export const RANGES = {
  // Intraday intervals on 1W / 1M so a 5-day or 30-day chart has enough
  // points to read at a glance (was 5 / 22 daily bars; now ~65 / ~150).
  // Yahoo limits 30m bars to 60 days and 60m bars to 730 days, both well
  // within these ranges.
  '1D':  { yahooRange: '1d',  interval: '5m',  label: '1D'  },
  // 1W fetches a MONTH and trims to the trailing 168 h (see
  // `fetchParamsFor` / `applyVariantFilter`). Yahoo's `5d` means five
  // TRADING sessions — Mon 09:30 to Fri 16:00 is 4.3 days, not a week —
  // so the button was showing noticeably less than it claimed. There is
  // no Yahoo range between `5d` and `1mo`, so the week has to be cut out
  // of the month client-side.
  //
  // `15m`, not `60m`. At 60m a trailing week held ~35 points (7 bars a
  // session x 5 sessions) against 1M's ~154, so the two buttons drew
  // the same book at four times the density and 1W read as a sparse,
  // angular sketch beside it. 15m gives ~130 — the same order as 1M.
  // Yahoo serves 15m bars back 60 days, comfortably inside the month
  // this fetches. The cost is a ~3.7x bigger download per ticker, which
  // is why the cache TTL in perf_chart.jsx drops to 15 m in step: no
  // point re-fetching faster than Yahoo publishes a bar.
  '1W':  { yahooRange: '1mo', interval: '15m', label: '1W'  },
  '1M':  { yahooRange: '1mo', interval: '60m', label: '1M'  },
  // `60m`, not `1d`. 3M draws on an explicit four-hour London grid
  // (`fourHourSlots`) rather than on whatever bars the benchmark
  // happens to have, and a grid finer than the bars would sample the
  // same daily close six times over — a staircase, and a lookahead:
  // the 01:00 slot would already be reading a close printed twenty
  // hours later. 60m is the coarsest interval that gives every slot
  // inside a session its own bar, and Yahoo serves it back 730 days,
  // well past this range's 93.
  '3M':  { yahooRange: '3mo', interval: '60m', label: '3M'  },
  'YTD': { yahooRange: 'ytd', interval: '1d',  label: 'YTD' },
  // 1Y (trailing 12 months) is a ticker-MODAL-only range — deliberately
  // NOT in RANGE_KEYS below, so the portfolio PerfChart (whose math
  // anchors a Jan-1 cost basis and has no trailing-12-month basis model)
  // doesn't sprout a 1Y button it can't compute. The chart modal
  // composes its own button row as [...RANGE_KEYS, '1Y', …]; the chart
  // Edge Function already accepts range='1y'.
  '1Y':  { yahooRange: '1y',  interval: '1d',  label: '1Y'  },
  // 6M (trailing six months of daily bars) is the ticker modal's third
  // daily range and replaced YTD there (Davies, 2026-10-16: "ytd的图全改成6M").
  // Modal-only like 1Y: the portfolio PerfChart keeps its Jan-1 YTD.
  '6M':  { yahooRange: '6mo', interval: '1d',  label: '6M'  },
};
// PerfChart + the perf-side prefetch iterate this; the modal adds '1Y'
// (and PE/PS) on top of it for its own range row.
export const RANGE_KEYS = ['1D', '1W', '1M', '3M', 'YTD'];

/** The ticker modal's own price ranges, in button order: YTD is 6M here and 1Y follows. */
export const MODAL_RANGE_KEYS = ['1D', '1W', '1M', '3M', '6M', '1Y'];

/**
 * A modal range key as the modal now knows it: the old YTD button is 6M, so a YTD that
 * arrives from anywhere (an old caller, a stored value) lands on 6M and not on a range
 * the modal no longer has. Every other key is returned as it came.
 * @param {string} rangeKey
 */
export function modalRangeKey(rangeKey) {
  return rangeKey === 'YTD' ? '6M' : rangeKey;
}

/**
 * Button label on the vs-S&P / Investment panel range row. The shortest
 * window is two things (Davies, 2026-10-07): with extended hours on, a
 * trailing 24 hours on the futures from its own first point, so `24H`;
 * with them off, the latest regular session measured from its previous
 * close, a day, so `1D`. The internal key stays `1D` either way so
 * fetch / cache / prefetch don't fork; tests find the button by its
 * `data-range` key, not its label.
 *
 * @param {string} rangeKey
 * @param {boolean} [extendedHours]
 * @returns {string}
 */
export function panelRangeLabel(rangeKey, extendedHours = false) {
  if (rangeKey === '1D') return extendedHours ? '24H' : '1D';
  return RANGES[rangeKey]?.label ?? rangeKey;
}

/**
 * Pick (yahooRange, interval, includePrePost) for a given chart range.
 * 1D has three sub-modes per the user spec:
 *   - phase === 'regular' (market is open) → fetch 5d / 5m / prepost,
 *                                            then slice client-side to
 *                                            the last 24 h. Yahoo's
 *                                            `1d` range only ever
 *                                            returns the current
 *                                            session even with prepost,
 *                                            so to get yesterday's
 *                                            close visible we need a
 *                                            wider window.
 *   - extendedHours ON + phase != 'regular' → past 24 h with pre/post
 *                                            included; chart draws a
 *                                            vertical CLOSE line at the
 *                                            last regular close.
 *   - extendedHours OFF + market closed     → previous regular trading
 *                                            day's intraday only (we
 *                                            fetch a 5-day window then
 *                                            keep the most recent
 *                                            calendar day's points).
 *
 * @param {string} rangeKey
 * @param {boolean} extendedHours
 * @param {string} phase  — 'regular' | 'premarket' | 'afterhours' | 'overnight'
 * @returns {{ yahooRange: string, interval: string, includePrePost: boolean, variant: string }}
 */
export function fetchParamsFor(rangeKey, extendedHours, phase) {
  const r = RANGES[rangeKey] || RANGES.YTD;
  // 1W downloads a month (see RANGES) and must be trimmed back to a week
  // — hence its own variant rather than the pass-through 'std'.
  if (rangeKey === '1W') return { yahooRange: r.yahooRange, interval: r.interval, includePrePost: false, variant: 'w1' };
  if (rangeKey !== '1D') return { yahooRange: r.yahooRange, interval: r.interval, includePrePost: false, variant: 'std' };
  if (phase === 'regular') return { yahooRange: '5d', interval: '5m', includePrePost: true,  variant: 'reg' };
  if (extendedHours)       return { yahooRange: '5d', interval: '5m', includePrePost: true,  variant: 'ext' };
  return                     { yahooRange: '5d', interval: '5m', includePrePost: false, variant: 'closed' };
}

/**
 * Fetch params for the moving-average overlay's wider history series.
 * Same shape as fetchParamsFor but tuned for "MA window prior to the
 * leftmost displayed bar". 1D and PE return null (no MA overlay).
 * dailyOnly tickers (CN funds / .PVT) override interval to 1d at every
 * range — Yahoo has no intraday for them and the eastmoney path
 * returns daily NAVs only.
 *
 * @param {string} rangeKey
 * @param {boolean} [dailyOnly]
 * @returns {{ range: string, interval: string } | null}
 */
export function maFetchParamsFor(rangeKey, dailyOnly = false) {
  const intraday = {
    // 15m to match `RANGES['1W'].interval`. The overlay is computed in
    // BARS ("MA20" = 20 of them), so a cadence that differs from the
    // chart's makes the line cover a different span of time than the
    // bars it is drawn over. 1mo at 15m still leaves ~440 bars of
    // lead-in before the 130-bar display window.
    '1W':  { range: '1mo', interval: '15m' },
    '1M':  { range: '3mo', interval: '60m' },
    // 6mo at 60m is ~910 bars against a ~455-bar display window, so
    // the MA has ~455 bars of lead-in for a window `maBarsFor` puts at
    // 20 days x 7 bars = 140.
    '3M':  { range: '6mo', interval: '60m' },
    // 6M's own bars are ~126 trading days; 1y of daily bars leaves ~126
    // before the leftmost one, comfortably past the 50-day window, so both
    // the MA 50 and the MA 20 start at the chart's left edge.
    '6M':  { range: '1y',  interval: '1d'  },
    // 1Y view draws a 200-day MA, so the overlay needs ~200 trading
    // days of lead-in BEFORE the leftmost (12-months-ago) display bar.
    // 2y of daily bars (~504 td) minus the 1y display window (~252 td)
    // leaves ~252 td of history ahead of the leftmost bar — comfortably
    // ≥ 200, so the MA200 is fully populated to the chart's left edge
    // (a freshly-listed name with < 200 td of prior history correctly
    // shows the MA line starting where its window first fits).
    '1Y':  { range: '2y',  interval: '1d'  },
  }[rangeKey];
  if (!intraday) return null;
  if (dailyOnly && (rangeKey === '1W' || rangeKey === '1M' || rangeKey === '3M')) {
    return { range: intraday.range, interval: '1d' };
  }
  return intraday;
}

/**
 * Keep only the bars within the trailing `hours` window. Generalises
 * `filterToLast24h` — crypto 1D keeps a wider (multi-day) window so the
 * modal can slice a full close-to-close day for the ext-OFF market-closed
 * view (windowBetweenLastTwoUsCloses) while ext ON still trims to 24 h.
 * Bars are tagged with a UTC timestamp string ("YYYY-MM-DDTHH:MM");
 * without the trailing Z `new Date()` would parse them as local, so append
 * it explicitly.
 * @template {{date:string}} T
 * @param {T[]} points
 * @param {number} hours
 * @returns {T[]}
 */
export function filterToLastHours(points, hours) {
  if (!Array.isArray(points) || points.length === 0) return points;
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  const out = points.filter(p => {
    const isUtcIso = typeof p.date === 'string' && p.date.length === 16 && p.date[10] === 'T';
    const t = new Date(p.date + (isUtcIso ? 'Z' : '')).getTime();
    return Number.isFinite(t) && t >= cutoff;
  });
  // Defensive: if the filter wiped everything (e.g. clock skew or all
  // bars older than the window because the market was closed for a long
  // weekend), fall back to the most recent calendar day so the chart
  // still has data to draw rather than going blank.
  return out.length >= 2 ? out : filterToLatestDay(points);
}

/**
 * Resample a bar series onto an explicit grid of instants.
 *
 * Each slot takes the last bar AT OR BEFORE it — the same "last print
 * so far" rule `closeOn` applies to the portfolio, so the benchmark and
 * the book are read the same way and cannot drift apart. A slot before
 * the series starts emits nothing.
 *
 * A DATE-ONLY bar (`YYYY-MM-DD`, what a CN fund's once-a-day NAV
 * arrives as) is treated as that day's close, not as its 00:00 — string
 * comparison would otherwise make the day's NAV available at the 01:00
 * slot, hours before it is published.
 *
 * @template {{date: string, close: number}} T
 * @param {T[]} points
 * @param {number[]} slots  epoch ms, ascending
 * @returns {{date: string, close: number}[]}
 */
export function resampleToSlots(points, slots) {
  if (!Array.isArray(points) || points.length === 0 || !Array.isArray(slots)) return [];
  const sorted = points.slice().sort((a, b) => a.date.localeCompare(b.date));
  const keyOf = (d) => (typeof d === 'string' && d.length === 10 ? `${d}T23:59` : d);
  /** @type {{date: string, close: number}[]} */
  const out = [];
  let i = 0;
  /** @type {{date: string, close: number} | null} */
  let last = null;
  for (const ms of slots) {
    const slotKey = new Date(ms).toISOString().slice(0, 16);
    while (i < sorted.length && keyOf(sorted[i].date) <= slotKey) last = sorted[i++];
    if (last) out.push({ date: slotKey, close: last.close });
  }
  return out;
}

/**
 * For the "1D regular" variant the fetch returns up to 5 trading days
 * worth of bars; we only want the last 24 hours so the chart matches
 * the user's "past 24 hours" expectation.
 * @template {{date:string}} T
 * @param {T[]} points
 * @returns {T[]}
 */
export function filterToLast24h(points) {
  return filterToLastHours(points, 24);
}

/**
 * For the "1D + ext OFF + market closed" variant the fetched series spans
 * 5 days; we want only the most recent calendar day's bars. Returns the
 * filtered array (or the input untouched for other variants).
 */
export function filterToLatestDay(points) {
  if (!Array.isArray(points) || points.length === 0) return points;
  const lastDate = points[points.length - 1].date.slice(0, 10);
  return points.filter(p => p.date.startsWith(lastDate));
}

/**
 * BTC-style US-session window for a 24/7 crypto's 1D chart when the
 * Extended Hours toggle is OFF: keep bars from the most recent US regular
 * close (the last bar at its day's close, `isUsCloseStamp`: 16:00 ET, 13:00 on an early close) through
 * the end, so the chart runs "from the previous US close to now" like a US
 * stock's 1D instead of a rolling 24 h. Crypto trades straight through the
 * close so the series has a bar there; falls back to the input unchanged
 * when no exact-close bar is present (holiday / gap). `mh` =
 * `usMarketHoursUtc()` (its `closeOn` gives each day's close in UTC, DST-aware).
 * `isTradingDay(dateStr)` (optional) rejects a 16:00-ET bar whose date is a
 * weekend / holiday — crypto has one EVERY day, and over a long holiday
 * weekend keying off a non-trading day's bar picks a fake "close".
 * @template {{date:string}} T
 * @param {T[]|null} points
 * @param {{closeHh:number, closeMm:number, closeOn?: (d: string) => ({hh: number, mm: number} | null)}|null} mh
 * @param {(dateStr:string)=>boolean} [isTradingDay]
 * @returns {T[]|null}
 */
export function windowSinceLastUsClose(points, mh, isTradingDay) {
  if (!Array.isArray(points) || points.length === 0 || !mh) return points;
  const ok = typeof isTradingDay === 'function' ? isTradingDay : () => true;
  for (let i = points.length - 1; i >= 0; i--) {
    const d = points[i] && points[i].date;
    if (isUsCloseStamp(d, mh) && ok(d)) return points.slice(i);
  }
  return points;
}

/**
 * BTC-style US-session window for a 24/7 crypto's 1D chart when the
 * Extended Hours toggle is OFF **and the US market is closed** (pre-market
 * / after-hours / overnight): show the last COMPLETE close-to-close trading
 * day — from the previous US regular close (16:00 ET) through the most
 * recent one, ending AT that close, NOT at "now". So, like a US stock's 1D
 * after hours, the chart stops at the regular close and hides the current
 * extended-hours / overnight move (which is exactly what "ext hours on's
 * start time" — the moment the current after-hours session began — marks).
 * Crypto trades straight through the close so both close bars exist; the
 * data hook keeps enough trailing history (see `applyChartWindow`) for the
 * previous close to be present. Each close is its own day's (`isUsCloseStamp`):
 * on the Monday after an early close the last two are Friday's 18:00 UTC bar
 * and Monday's 21:00.
 * Fallbacks: one close bar → start→that close (still ends at a close);
 * none (holiday / gap / no mh / empty) → the input unchanged.
 * `isTradingDay(dateStr)` (optional) skips a 16:00-ET bar on a weekend /
 * holiday — crypto has one every day, so over a long holiday weekend the
 * "last two closes" would otherwise be weekend bars, not real US sessions.
 * @template {{date:string}} T
 * @param {T[]|null} points
 * @param {{closeHh:number, closeMm:number, closeOn?: (d: string) => ({hh: number, mm: number} | null)}|null} mh
 * @param {(dateStr:string)=>boolean} [isTradingDay]
 * @returns {T[]|null}
 */
export function windowBetweenLastTwoUsCloses(points, mh, isTradingDay) {
  if (!Array.isArray(points) || points.length === 0 || !mh) return points;
  const ok = typeof isTradingDay === 'function' ? isTradingDay : () => true;
  /** @type {number[]} */
  const closeIdxs = [];
  for (let i = points.length - 1; i >= 0 && closeIdxs.length < 2; i--) {
    const d = points[i] && points[i].date;
    if (isUsCloseStamp(d, mh) && ok(d)) closeIdxs.push(i);
  }
  // Scanned back-to-front: closeIdxs = [lastCloseIdx, prevCloseIdx].
  if (closeIdxs.length === 2) return points.slice(closeIdxs[1], closeIdxs[0] + 1);
  if (closeIdxs.length === 1) return points.slice(0, closeIdxs[0] + 1);
  return points;
}

/**
 * Lay a sparse Yahoo intraday series onto a FIXED venue-session grid —
 * 5-min slots from `session.startMin` to `session.endMin` in the venue's
 * wall-clock `tz` — carrying the last known close flat through slots with
 * no bar. Illiquid venue listings (MBG.F) only get a Yahoo bar for buckets
 * with an actual trade, so their 1D line died at the day's last print
 * (e.g. 17:30) even though the venue trades to 21:00 UK; on the grid the
 * chart always spans the whole session ("一定要从7:00显示到21:00").
 *
 *   - One grid per venue-local calendar day present in the input; days
 *     iterate in order, so a multi-day window (the 'reg'/'ext' 24 h
 *     variants) gets each day's session frame back to back.
 *   - Real bars pass through as-is; gap slots are synthesised as
 *     `{date, close: <carried>, volume: 0}` (zero volume keeps the VWAP
 *     overlay's forward-fill honest — no phantom traded volume).
 *   - Leading slots before the day's first bar carry the previous day's
 *     last value, or (first day) backfill flat at the first bar's close.
 *   - The LIVE day's grid is capped at the last completed 5-min slot, so
 *     the line ends at "now", not at a future-flat 21:00.
 *   - Bars outside the frame (pre-07:00 auction prints etc.) are dropped —
 *     the frame owns the day.
 * DST-safe: the tz offset is sampled per day at local noon via Intl (the
 * session is nowhere near the 01:00–02:00 transition window).
 * Falls back to the input untouched on empty/malformed input.
 *
 * @param {Array<{date: string, close: number, volume?: number}> | null} points
 * @param {{tz: string, startMin: number, endMin: number} | null} session
 * @param {number} [nowMs]
 * @returns {Array<{date: string, close: number, volume?: number}> | null}
 */
export function fillVenueSessionGrid(points, session, nowMs = Date.now()) {
  if (!Array.isArray(points) || points.length === 0 || !session) return points;
  const STEP = 5 * 60_000;
  const bars = points.filter((p) => p && typeof p.date === 'string'
    && p.date.length === 16 && p.date[10] === 'T' && typeof p.close === 'number');
  if (bars.length === 0) return points;
  const byKey = new Map(bars.map((p) => [p.date, p]));
  const toMs = (d) => new Date(d + 'Z').getTime();
  const fmtUtc = (ms) => new Date(ms).toISOString().slice(0, 16);
  const dayFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: session.tz, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const hourFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: session.tz, hour: '2-digit', minute: '2-digit', hour12: false,
  });
  // Venue-local calendar days present in the input, ascending.
  const days = [...new Set(bars.map((p) => dayFmt.format(toMs(p.date))))].sort();
  const out = [];
  let carry = bars[0].close;   // leading slots of day 1 backfill flat at the first bar
  for (const day of days) {
    const [y, m, d] = day.split('-').map(Number);
    // tz offset for this day, sampled at local noon (DST-safe for a
    // 07:00–21:00 frame — transitions happen 01:00–02:00 local).
    const probe = Date.UTC(y, m - 1, d, 12, 0);
    const parts = hourFmt.format(probe).split(':').map(Number);
    const offMs = ((parts[0] * 60 + parts[1]) - 12 * 60) * 60_000;
    const midnightUtc = Date.UTC(y, m - 1, d) - offMs;
    const startMs = midnightUtc + session.startMin * 60_000;
    let endMs = midnightUtc + session.endMin * 60_000;
    if (endMs > nowMs) endMs = Math.floor(nowMs / STEP) * STEP;   // live day → cap at now
    for (let t = startMs; t <= endMs; t += STEP) {
      const key = fmtUtc(t);
      const real = byKey.get(key);
      if (real) { carry = real.close; out.push(real); }
      else out.push({ date: key, close: carry, volume: 0 });
    }
  }
  return out.length >= 2 ? out : points;
}

// Apply the 1D fetch-variant's display window to a fetched series:
//   'closed' → trim to the latest available trading day
//   'reg' / 'ext' → trim to the trailing 24 h
//   anything else (daily ranges) → unchanged
// Single source for the if/else-if that was inlined identically at 8
// call sites across perf_chart.jsx, use_ticker_chart_data.js, and
// prefetch.js. Falsy `data` passes straight through so callers don't
// each need their own `data &&` guard.
export function applyVariantFilter(data, variant) {
  if (!data) return data;
  // 1W: cut the trailing week out of the fetched month. Both variants
  // trim — `1w-ext` (the ext-on week, which additionally pulls pre/post
  // bars) used to pass through untouched because the fetch was already a
  // 5-day window; now that 1W fetches a MONTH, letting it through would
  // draw a month under a button labelled 1W.
  if (variant === 'w1' || variant === '1w-ext') return filterToLastHours(data, 24 * 7);
  // Every 1D variant is the same trailing 24 h. `closed` used to take the
  // latest CALENDAR day instead, so with Extended Hours off the window
  // silently changed length with the clock — a couple of hours just after
  // the open, a full session later on — and disagreed with what the same
  // button showed with the toggle on. Which bars are fetched (pre/post or
  // not) and which benchmark is drawn still follow the toggle; only the
  // window length is now the same either way.
  if (variant === 'closed' || variant === 'reg' || variant === 'ext') return filterToLast24h(data);
  return data;
}

/**
 * What the performance panel keeps of a fetched series: `applyVariantFilter`,
 * except on 24H with extended hours off. That window is the latest regular
 * session measured from its previous close (Davies, 2026-10-07), and the
 * latest session can have opened more than 24 hours ago — a Saturday
 * afternoon, a market holiday — so a trailing-24-hour cut kept only its
 * tail. Those rows keep the whole five-day fetch, and the panel picks the
 * session out when it draws (`latestSessionBars`). The ticker modal's rows,
 * from the same fetch, still take `applyVariantFilter`.
 *
 * Keyed on the range and the switch, not on the fetch's variant: with
 * extended hours ON in the session the fetch's variant is `reg` too
 * (`fetchParamsFor` asks about the phase first), and keeping five days
 * there made the futures' trailing 24 h five days of bars — the session
 * matrix in perf-matrix.mjs read +8.85 % where +6.92 % was right.
 * @template T
 * @param {T} data
 * @param {string} rangeKey
 * @param {boolean} extendedHours
 * @param {string} variant  the fetch's (`fetchParamsFor`)
 * @returns {T}
 */
export function perfRowFilter(data, rangeKey, extendedHours, variant) {
  if (rangeKey === '1D' && !extendedHours) return data;
  return applyVariantFilter(data, variant);
}

/** Computes the date string the chart's leftmost edge should sit at, given
 *  a range. For 1D the anchor is "now" so we use today's date with the
 *  earliest practical timestamp; for daily ranges it's a pure YYYY-MM-DD. */
export function anchorDateFor(rangeKey, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  if (rangeKey === '1D')  return today;
  if (rangeKey === 'YTD') return `${now.getUTCFullYear()}-01-01`;
  // Approximate calendar-day cutoffs. The chart's actual leftmost data
  // point is whatever the fetched series starts at; this only affects the
  // pre-anchor / in-range classification of lots, so daily granularity
  // is fine.
  const days = rangeKey === '1W' ? 7 : rangeKey === '1M' ? 31 : rangeKey === '3M' ? 93 : 0;
  const cutoff = new Date(now.getTime() - days * 86400_000);
  return cutoff.toISOString().slice(0, 10);
}

/**
 * YTD's window out of the benchmark's daily bars: last year's last close, dated 31 December, then the year's own bars.
 *
 * YTD counts from the 31 December close (Davies, 2026-12-24). Until then it started at the first session's close, so that
 * session's move was in neither line, and from 1 January to the second session (the 5th, in 2027) the window held fewer than
 * the two bars a line needs and both tabs drew nothing. The close is dated 31 December whatever day the market last traded
 * (the 29th, in a year that ends on a Sunday): the book is read at that date, so what was bought or paid in on the days
 * between is last year's too.
 *
 * While the year has no bar yet (New Year's Day, the weekend after it, the first session before its open, or rows fetched
 * before it) the second point is today, at `lastPrice` when the caller has the benchmark's quote and at that same close when
 * it does not: the last price known, as everywhere else. With no bar of the year before (rows fetched before the chart
 * function sent one, a listing of this year) the window is the year's bars alone, as it was.
 *
 * @param {Array<{date: string, close: number}>} bars  ascending
 * @param {Date} [now]
 * @param {number | null} [lastPrice]
 * @returns {Array<{date: string, close: number}>}
 */
export function ytdWindow(bars, now = new Date(), lastPrice = null) {
  const jan1 = anchorDateFor('YTD', now);
  const ofYear = bars.filter((b) => b.date >= jan1);
  const prior = bars.filter((b) => b.date < jan1).pop();
  if (!prior) return ofYear;
  const out = [{ date: `${now.getUTCFullYear() - 1}-12-31`, close: prior.close }, ...ofYear];
  if (ofYear.length === 0) {
    out.push({ date: now.toISOString().slice(0, 10), close: lastPrice != null && lastPrice > 0 ? lastPrice : prior.close });
  }
  return out;
}

// The Yahoo-Finance-equivalent YTD formula:
//
//   For each lot (date, shares, cost) in each non-cash holding:
//
//     basis_price = (lot.date < yearStartDate) ? <31 December close>    // pre-year lot
//                                              : lot.cost                // year lot
//     value_price = close(ticker, d)                                     // historical close
//                  | live marketData price (only on the chart's last point)
//                  | linear interp cost → lastPrice (no historical data)
//
//   YTD%(d) = (Σ shares × value_price − Σ shares × basis_price)
//             ────────────────────────────────────────────────── × 100
//                       Σ shares × basis_price
//
// A pre-year lot whose ticker has no close by 31 December takes its first
// known one, and with no history at all it counts flat. The drawn line's
// first point is that same close (`ytdWindow`), so its value there IS the
// basis and the line starts at 0 % by the formula, not by the rebase.

/**
 * Build per-ticker historical series + anchor price from a raw hist map
 * (the shape returned by fetchHistoricalBatch). Each series is sorted
 * ascending by date string (which works for both `YYYY-MM-DD` and
 * `YYYY-MM-DDTHH:MM` formats since both sort lexicographically).
 *
 * Anchor price by range:
 *   - 1D + useExt → marketData[ticker].lastPrice (today's regular close).
 *           Pivots the chart's basis at the regular close so the right-
 *           edge % matches the scoreboard's DAY CHANGE %, which in ext-on
 *           AH/PM mode is computed as (extPrice − lastPrice) / lastPrice.
 *   - 1D otherwise → marketData[ticker].prevClose (yesterday's regular
 *           session close)
 *   - YTD → last close strictly before yearStart (prior-year-end close,
 *           Yahoo's YTD baseline)
 *   - 1W/1M/3M → last close strictly before anchorDate, else first close
 *           inside the fetched window
 *
 * @param {Record<string, {date:string, close:number}[]>} hist
 * @param {string} anchorDate    — chart's leftmost cutoff (YYYY-MM-DD)
 * @param {string} rangeKey      — '1D' | '1W' | '1M' | '3M' | 'YTD'
 * @param {Record<string, {prevClose?:number, lastPrice?:number}>} [marketData]
 * @param {boolean} [useExt]     - extendedHours and phase not 'regular'
 * @returns {Record<string, {series:{date:string,close:number}[], map:Record<string,number>, janPrice:number|null}>}
 */
export function buildTickerSeries(hist, anchorDate, rangeKey = 'YTD', marketData = {}, useExt = false, anchorAtWindowStart = false) {
  /** @type {Record<string, {series:{date:string,close:number}[], map:Record<string,number>, janPrice:number|null}>} */
  const out = {};
  for (const [t, raw] of Object.entries(hist || {})) {
    const series = (raw || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    /** @type {Record<string, number>} */
    const map = {};
    for (const p of series) map[p.date] = p.close;

    let janPrice = null;
    // `anchorAtWindowStart` makes EVERY range take its baseline from the
    // window's own first bar, 1D included. That is what the performance
    // panel wants: its shortest window is a trailing 24 h measured from
    // its first point, so anchoring on yesterday's close instead reports
    // the change in return-vs-prevClose rather than the window's move —
    // measured on a fixture whose book went 2500 -> 2900 (a clean
    // +16.00 %), the panel read +14.81 % while the Investment view of
    // the same window read +16.00 %. The day-chart convention below is
    // still right for a chart that draws a previous-close marker.
    if (rangeKey === '1D' && !anchorAtWindowStart) {
      // 1D anchors at "the most recent 16:00 ET regular close that has
      // occurred". During regular hours that's yesterday's close (=
      // marketData.prevClose). In ext-on AH/PM that's today's regular
      // close (= marketData.lastPrice — Yahoo updates lastPrice to the
      // 16:00 ET print once the market closes). Same anchor as the
      // ticker-drill modal and the perf chart's S&P legend so the three
      // surfaces report the same %.
      const md = marketData[t];
      const ref = useExt ? md?.lastPrice : md?.prevClose;
      if (typeof ref === 'number' && ref > 0) {
        janPrice = ref;
      } else if (md && typeof md.prevClose === 'number' && md.prevClose > 0) {
        // Fallback: useExt requested but lastPrice missing — better to plot
        // against prevClose than render an empty chart.
        janPrice = md.prevClose;
      }
    } else {
      // Daily ranges: the close on the last trading day strictly before
      // anchorDate. Fall back to the first close inside the window for
      // tickers that started trading after the anchor.
      const prior = series.filter(p => p.date < anchorDate);
      if (prior.length > 0) {
        janPrice = prior[prior.length - 1].close;
      } else {
        const inRange = series.filter(p => p.date >= anchorDate);
        janPrice = inRange.length > 0 ? inRange[0].close : null;
      }
    }
    out[t] = { series, map, janPrice };
  }
  return out;
}

/**
 * Get the close for `ticker` on `date`. Falls back to the most recent close
 * on or before `date` (binary search), or null if the ticker is unknown /
 * has no data on or before `date`.
 *
 * @param {ReturnType<typeof buildTickerSeries>} tickerSeries
 * @param {string} ticker
 * @param {string} date
 * @returns {number | null}
 */
export function closeOn(tickerSeries, ticker, date) {
  const tm = tickerSeries[ticker];
  if (!tm) return null;
  if (tm.map[date] != null) return tm.map[date];
  let lo = 0, hi = tm.series.length - 1, best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tm.series[mid].date <= date) { best = tm.series[mid].close; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

/**
 * True when a ledger event happened strictly after a chart point.
 *
 * Lot and sell dates are plain `YYYY-MM-DD` and count for that whole
 * day; chart dates on an intraday range carry `THH:MM`. Comparing the
 * raw strings would read "2026-04-28" as BEFORE "2026-04-28T13:30" (10
 * chars sort under 16), so a lot bought today would count as not yet
 * owned on today's intraday points. Compare day-to-day, and only compare
 * minutes when BOTH sides carry them.
 *
 * `computeAt` (the value line) and `depositAt` (Deposited) decide with
 * this one function whether an event is in the book at a point, so the two
 * lines step at the same point (QUOTES-IN-HISTORY, 2026-12-21; it lived in
 * deposit_series.js, which re-exports it).
 *
 * @param {unknown} eventDate
 * @param {unknown} chartDate
 */
export function ledgerEventIsAfter(eventDate, chartDate) {
  const event = String(eventDate || '');
  const chart = String(chartDate || '');
  const eventDay = event.slice(0, 10);
  const chartDay = chart.slice(0, 10);
  if (!eventDay || !chartDay) return true;
  if (eventDay !== chartDay) return eventDay > chartDay;
  if (event.length >= 16 && chart.length >= 16) return event.slice(0, 16) > chart.slice(0, 16);
  return false;
}

/** `YYYY-MM-DDTHH:MM`, a UTC minute, as intraday chart dates are written. */
const MINUTE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/**
 * When a lot or a sale happened, as precisely as the ledger knows it: its
 * `at` (a UTC minute) when it has one, else its `date` (a whole day).
 *
 * A board strategy's lots and sales are its deposits and withdrawals
 * (portfolio/board_strategies.js), and the server knows each one's
 * five-minute slot (`at`, _shared/board_strategies.ts). Read by its day
 * alone, a deposit into Quotes C at 15:30 was in the book from the day's
 * first point (QUOTES-IN-HISTORY, Davies 2026-12-21: "四个后卫quotes的价格变动
 * 和deposit等也加入vs sp500和investment两个历史变动图中，确保全面与准确"): on 24H,
 * 1W, 1M and 3M the Value and Deposited lines stepped up to a day early
 * and the vs-S&P line priced the new units before they were bought. A
 * lot's `date` stays its day for every other reader (`cleanLots` keeps
 * only `YYYY-MM-DD`), so the minute rides beside it.
 * @param {{ date?: unknown, at?: unknown } | null | undefined} e
 * @returns {string}
 */
export function ledgerMoment(e) {
  return typeof e?.at === 'string' && MINUTE_RE.test(e.at) ? e.at : String(e?.date || '');
}

/**
 * The instant the book is read at for a chart point: the point's own
 * date, except at the live point, which is valued at live prices and so
 * is the book NOW (`nowMs`'s minute). Read at its bar's date, a deposit
 * made after the benchmark's last bar on a later day (a strategy's money
 * moves overnight and at weekends) was missing from the right edge of
 * 24H with extended hours off, 1M, 3M and YTD while the scoreboard's
 * PORTFOLIO held it (QUOTES-IN-HISTORY).
 * @param {string} date  the chart point's date
 * @param {boolean} live  whether it is the live point
 * @param {number} nowMs
 * @returns {string}
 */
export function bookAsOf(date, live, nowMs) {
  if (!live || !Number.isFinite(nowMs)) return date;
  const now = new Date(nowMs).toISOString().slice(0, 16);
  // Never earlier than the point itself (a clock behind its own bars reads the point as before).
  return ledgerEventIsAfter(now, date) ? now : date;
}

/**
 * The holdings the performance panel measures, on both tabs: every one on
 * the board, and every one sold out of it whose ledger survives. Null when
 * the book has no positions at all (unit fixtures), meaning every holding.
 * `computeAt` (the vs-S&P line, and INVESTMENT's Value: one series) and
 * `depositAt` (Deposited) take their scope from here and nowhere else, so
 * the lines cannot cover different books.
 *
 * A full sale takes a holding off every position but keeps it, `closed`,
 * with its buys and sales (portfolio_edits). Leaving those out (until
 * Davies, 2026-11-09: "似乎是把我换仓时卖了的钱再买别的股票时当成新deposit
 * 的钱了") said a holding sold this month had never been owned: its sale
 * never came off Deposited, its worth was missing from Value before the
 * sale, and the buy its money paid for stepped BOTH lines up as if new
 * money had come in, while the vs-S&P line never saw its move before the
 * sale. On the real book one month of rotations read Deposited up by over
 * a quarter where a few percent was paid in. Counted, a closed holding is
 * in the book until its last sale and nets to nothing from then on, so the
 * right edge (PORTFOLIO, DAY CHANGE, the session basis) is the board's.
 *
 * The read-only viewer is sent each such holding under an alias, its
 * numbers rescaled, never its name or its own prices
 * (supabase/functions/data/ro_view.ts `soldAliases`), so its page draws
 * the same lines from the same functions.
 *
 * Only a ledger that nets to zero shares counts: one that does not is not
 * a sold-out position this book can price, and stays out as before. A
 * holding off the board that is not `closed` is an orphan of an edit and
 * stays out too, as the scoreboard leaves it out.
 *
 * @param {{ holdings?: Record<string, any>, positions?: Record<string, any> } | null | undefined} portfolio
 * @returns {Set<string> | null}
 */
export function bookScope(portfolio) {
  /** @type {Set<string>} */
  const scope = new Set();
  for (const pos of Object.values(portfolio?.positions || {})) {
    if (pos && Array.isArray(pos.tickers)) for (const t of pos.tickers) scope.add(t);
  }
  if (scope.size === 0) return null;
  for (const [ticker, h] of Object.entries(portfolio?.holdings || {})) {
    if (scope.has(ticker) || !isSoldOut(h) || ticker === 'CASH') continue;
    scope.add(ticker);
  }
  return scope;
}

/**
 * A holding sold out of the board whose ledger survives: `closed`, no
 * shares, and lots and sales that net to zero (`bookScope`).
 * @param {any} h
 */
export function isSoldOut(h) {
  if (!h?.closed || h.isCash) return false;
  const lots = Array.isArray(h.lots) ? h.lots : [];
  if (lots.length === 0 || Math.abs(Number(h.shares) || 0) > 1e-6) return false;
  return netPosition(lots, Array.isArray(h.sells) ? h.sells : []).shares === 0;
}

/**
 * One holding's dated ledger for the chart: the buys AND the sales.
 *
 * Sales are not a detail. `computeAt` walks this to decide what was held
 * on a given date, and a ledger of buys alone says a position that was
 * sold down is still whole — on this book SYK alone is [•] fills netted
 * to [•] shares.
 *
 * The old form returned lots only and vetted them by summing the BUYS
 * against the board's share count. That worked while the ledger was
 * hand-kept and rarely had sales in it; now that it is rebuilt from the
 * broker's executed fills, every holding that was ever trimmed fails
 * that check and falls back to one undated block — losing the real
 * purchase dates the fills were fetched for in the first place. The
 * check is the NET position now, which is what the board's count means.
 *
 * The fallback stands: a ledger that doesn't reconcile is replaced by a
 * single lot at the board's share count, dated at the window start, so
 * the value is right even when the timing isn't knowable.
 *
 * @param {any} h
 * @param {string} yearStart
 * @returns {{lots: Array<{date: string, shares: number, cost: number}>,
 *            sells: Array<{date: string, shares: number, price: number}>}}
 */
export function ledgerFor(h, yearStart) {
  const lots = Array.isArray(h.lots) ? h.lots : [];
  const sells = Array.isArray(h.sells) ? h.sells : [];
  if (lots.length > 0) {
    const net = netPosition(lots, sells);
    if (Math.abs(net.shares - (Number(h.shares) || 0)) < 0.0001) return { lots, sells };
  }
  return { lots: [{ date: yearStart, shares: h.shares, cost: h.lastPrice || 0 }], sells: [] };
}

/**
 * Compute (Σ value_USD, Σ basis_USD) for the portfolio at a given date,
 * applying the YTD-formula rules per-lot.
 *
 * @param {{
 *   date: string,
 *   portfolio: { holdings: Record<string, any>, positions?: Record<string, { tickers?: string[] }> },
 *   tickerSeries: ReturnType<typeof buildTickerSeries>,
 *   marketData?: Record<string, { lastPrice?: number, extPrice?: number | null, prevClose?: number }>,
 *   yearStart: string,
 *   yearStartDate: string,
 *   todayMs: number,
 *   liveAnchorDate: string,
 *   useExt: boolean,
 *   fxToUSD: (currency: string | undefined, marketData: any) => number,
 *   prevCloseBasis?: boolean,
 *   shutAfter?: string | null,
 *   movesWhenShut?: (ticker: string) => boolean,
 * }} opts
 *   `shutAfter`: with extended hours off, the benchmark's last print once the
 *   panel's book goes on past it (perf_chart.jsx `bookTailDates`). At a point
 *   after it the markets are shut, so a holding is valued as at the live
 *   point, at its regular close, unless it trades round the clock with
 *   extended hours off too (`movesWhenShut`: a board strategy's NAV), which
 *   takes its bars. Without it a recorded after-hours print, or crypto's
 *   weekend bars, would move the line between the close and the live point
 *   and fall back at it.
 * @returns {{ value: number, basis: number, later: number }}
 *   `later`: the money of the timed events (`ledgerMoment` from an `at`: a
 *   board strategy's deposits, a withdrawal negative) the book had not yet
 *   seen at this point, in dollars at the FX the value takes. 24H with
 *   extended hours off measures every point from the scoreboard's
 *   previous-close value, which holds a strategy's deposits made since
 *   (its `prevClose` is its money at its day's start plus them, a unit);
 *   the panel takes `later` out of that basis at a point before them, so a
 *   deposit there is no loss before it and no gain after it.
 */
export function computeAt(opts) {
  const {
    date, portfolio, tickerSeries, marketData,
    yearStart, yearStartDate, todayMs, liveAnchorDate, useExt, fxToUSD,
    prevCloseBasis = false, shutAfter = null, movesWhenShut,
  } = opts;
  const useLive = date === liveAnchorDate;
  const shut = !useLive && typeof shutAfter === 'string' && date > shutAfter;
  // Lot dates are always YYYY-MM-DD (no intraday precision). The chart's
  // `date` and `yearStartDate` strings can be either YYYY-MM-DD (daily
  // ranges) or YYYY-MM-DDTHH:MM (1D intraday). Comparing "2026-04-28"
  // against "2026-04-28T13:30" naively returns true (the 10-char string
  // is lexicographically < the 16-char one because '' < 'T'), which would
  // misclassify a lot bought today as pre-anchor in the 1D range. Slice
  // the chart-side dates to YYYY-MM-DD before comparing with lot dates.
  const anchorDay = (yearStartDate || '').slice(0, 10);
  // What is held is read at the point's date, or at the live point now
  // (`bookAsOf`); each lot and sale from its moment (`ledgerMoment`), by the
  // one rule Deposited takes too (`ledgerEventIsAfter`).
  const asOf = bookAsOf(date, useLive, todayMs);
  const notYet = (/** @type {any} */ e) => ledgerEventIsAfter(ledgerMoment(e), asOf);
  let value = 0, basis = 0, later = 0;

  // Match the scoreboard's scope. computeMetrics iterates
  // positions → tickers → holdings[t], so only holdings actually placed
  // on the board count toward its DAY CHANGE / market value. A holding
  // left in `holdings` but not referenced by any position (orphaned by
  // an edit) would otherwise be summed by the chart but not the
  // scoreboard, splitting the two numbers for reasons unrelated to the
  // basis. Restrict to positioned tickers so the chart's PORTFOLIO line
  // is computed over exactly the same set.
  //
  // Plus the holdings sold out of the board whose ledger survives: their
  // past is the book's (`bookScope`). Null when there are no positions at
  // all (unit-test fixtures) → count every holding.
  const scope = bookScope(portfolio);

  for (const [ticker, h] of Object.entries(portfolio.holdings)) {
    if (h.isCash || ticker === 'CASH') continue;
    if (scope && !scope.has(ticker)) continue; // orphaned holding — not on the board
    // A holding sold out with no price history at all is left out: priced
    // by interpolating each row from its own date and cost, its buys and
    // sales would not net to nothing after its last sale.
    if (!tickerSeries[ticker] && isSoldOut(h)) continue;
    const { lots, sells } = ledgerFor(h, yearStart);
    const fx = (h.currency && h.currency !== 'USD') ? fxToUSD(h.currency, marketData) : 1;
    const ts = tickerSeries[ticker];
    const janPrice = ts ? ts.janPrice : null;
    const lastPrice = h.lastPrice;
    const md = marketData?.[ticker];
    // At the live point, or past the close with extended hours off for a holding that does not move then (`shutAfter`).
    const atLive = useLive || (shut && !movesWhenShut?.(ticker));
    const livePrice = atLive
      ? ((useExt && md?.extPrice != null && md.extPrice > 0) ? md.extPrice
         : (md?.lastPrice ?? lastPrice))
      : null;

    // Price for this ticker on `date`. Lifted out of the lot loop so the
    // SALES below can price themselves the same way — a sale has to be
    // valued at the same number the shares it removed were.
    const priceOn = (/** @type {string} */ refDate, /** @type {number} */ refCost) => {

      // Current price at date — prefer live for the latest chart point.
      // Computed first so the prevCloseBasis flat-fallback can reuse it.
      let priceAtD = (atLive && livePrice != null && livePrice > 0)
        ? livePrice
        : (ts ? closeOn(tickerSeries, ticker, date) : null);
      if (priceAtD == null) {
        // Before the series starts, carry its FIRST known close backwards.
        // `closeOn` only ever looks at or before the date, so on any date
        // to the left of a ticker's first bar it returns null — and the
        // interpolation below then guessed a price from the lot's cost,
        // inventing a move the stock never made. Measured against
        // closed-form arithmetic: a holding whose history starts late read
        // 4.20 % on a window that really did 5.83 %. "Flat before we have
        // data" is the ordinary treatment for a gap and is right far more
        // often.
        const known = ts && Array.isArray(ts.series) && ts.series.length > 0
          ? ts.series[0].close : null;
        if (typeof known === 'number' && known > 0) priceAtD = known;
      }
      if (priceAtD == null) {
        // Genuinely no series at all (a CN fund or `.PVT` on an intraday
        // range): interpolate from cost @ refDate to today's price.
        const lotMs = new Date(refDate).getTime();
        const dMs = new Date(date).getTime();
        const tgtPrice = (lastPrice != null && lastPrice > 0) ? lastPrice : refCost;
        if (todayMs <= lotMs || dMs >= todayMs) priceAtD = tgtPrice;
        else if (dMs <= lotMs) priceAtD = refCost;
        else {
          const t = (dMs - lotMs) / (todayMs - lotMs);
          priceAtD = refCost + (tgtPrice - refCost) * t;
        }
      }
      return priceAtD;
    };

    for (const lot of lots) {
      if (notYet(lot)) { // not yet held
        if (ledgerMoment(lot) !== lot.date) later += lot.shares * lot.cost * fx;
        continue;
      }
      const priceAtD = priceOn(lot.date, lot.cost);

      // Basis price for this lot.
      let basisPrice;
      if (prevCloseBasis) {
        // 1D day-change mode: the basis is ALWAYS the day anchor (janPrice
        // = prevClose in regular hours / today's regular close in ext)
        // for EVERY held lot, regardless of when it was bought — a "day
        // change" is measured vs yesterday's close, never the purchase
        // cost. Flat (basis = current price) when prevClose is missing,
        // so the holding still lands in the denominator instead of being
        // dropped. This mirrors computeMetrics' baselinePrice = prevClose
        // ?? currentPrice exactly, so the 1D right-edge % equals the
        // scoreboard DAY CHANGE. Without it, T212-synced lots (re-dated
        // `today` every refresh) and any same-/prior-day buy used
        // lot.cost as the basis, leaking the position's TOTAL gain into
        // the day %.
        basisPrice = (janPrice != null && janPrice > 0) ? janPrice : priceAtD;
      } else if (lot.date < anchorDay) {
        // No baseline for this lot → count it FLAT (basis = its price at
        // this date) rather than dropping it. The `continue` here removed
        // the holding from the value AND the basis at every point, so a
        // position with no fetchable price history — a CN fund or a
        // `.PVT` on an intraday range — was simply not in the portfolio
        // as far as this chart was concerned. That understated the value
        // line by the whole holding and skewed the percentage by leaving
        // it out of the denominator too (5.00 % on a window that really
        // did 4.17 %). Same principle the prevCloseBasis branch above
        // already applies when prevClose is missing: flat, not absent.
        basisPrice = (janPrice != null && janPrice > 0) ? janPrice : priceAtD;
      } else {
        basisPrice = lot.cost;
      }

      value += lot.shares * priceAtD * fx;
      basis += lot.shares * basisPrice * fx;
    }

    // Sales. Skipping them said a position that was sold down is still
    // whole — and the ledger is the broker's executed fills now, so SYK
    // alone is [•] of them netted to [•] shares.
    //
    // Value is the easy half: the shares are gone, so they come off at
    // the same price the lots went on at. The basis follows the net-cash
    // model this book uses everywhere else:
    //
    //   - sold BEFORE the window opened → those shares were never part
    //     of what the window started with, so remove them at the anchor
    //     price, exactly as the lots that bought them were added.
    //   - sold INSIDE the window → the sale took cash out of the
    //     position, so the basis drops by the proceeds. Buy [•] @ [•] and
    //     sell [•] @ [•] inside one window and the remaining [•] carry a net
    //     cost of [•] — which is what `netPosition` says too.
    const refLot = lots.length > 0 ? lots[0] : null;
    for (const sell of sells) {
      if (notYet(sell)) {                             // not yet sold
        if (ledgerMoment(sell) !== sell.date) later -= sell.shares * sell.price * fx;
        continue;
      }
      const priceAtD = priceOn(sell.date, refLot ? refLot.cost : sell.price);
      const anchorPrice = (janPrice != null && janPrice > 0) ? janPrice : priceAtD;
      value -= sell.shares * priceAtD * fx;
      basis -= sell.shares
        * ((prevCloseBasis || sell.date < anchorDay) ? anchorPrice : sell.price)
        * fx;
    }
  }

  // Cash (isCash holdings) — a constant balance that doesn't move with
  // the market. The header's DAY CHANGE % counts cash in its
  // denominator (computeMetrics: marketValue includes cash, so
  // dayPct = dayChange / yesterday's TOTAL incl. cash), so the chart's
  // PORTFOLIO line must too. Without it the line showed the
  // invested-only return and overstated the move whenever the book
  // holds meaningful cash — e.g. chart +4.27 % vs scoreboard +2.32 %.
  // Added to BOTH value and basis at every point: cash contributes
  // equally to numerator and denominator, diluting the % toward the
  // true account return. Mirrors computeMetrics' cash handling
  // (mv = lastPrice, treated USD) so the 1D live point matches the
  // scoreboard exactly during regular hours. Historical points use the
  // current balance as a constant (we don't track past cash balances)
  // — exact intraday for 1D, a reasonable held-constant approximation
  // for the longer ranges.
  let cashUSD = 0;
  for (const [ticker, h] of Object.entries(portfolio.holdings)) {
    if (!(h.isCash || ticker === 'CASH')) continue;
    if (scope && !scope.has(ticker)) continue; // same board-scope as above
    if (typeof h.lastPrice === 'number' && h.lastPrice > 0) cashUSD += h.lastPrice;
  }
  value += cashUSD;
  basis += cashUSD;
  return { value, basis, later };
}

/**
 * Convenience: compute YTD% from value/basis. Returns 0 when basis is
 * non-positive (degenerate portfolio).
 */
export function ytdPct({ value, basis }) {
  return basis > 0 ? ((value - basis) / basis) * 100 : 0;
}
