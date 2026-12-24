// Per-position portfolio rollup ("computeMetrics") + formation
// detection. The numbers on the scoreboard, the heatmap tile sizes,
// and the position drill modal all come from here. Lifted out of
// the since-retired utils.js barrel so a test/file that only cares about the math doesn't
// pull in fetch plumbing / market hours / Storage.

import { fxRateToUSD } from './fx.js';
import { gainPctOf } from '../app/formatters.js';
import { isUsEquity, isEuroExchange, isCnFund, isCrypto, isIndex, isForex, lastPriceRuns } from '../prices/ticker_class.js';
import { foreignSessionIsOpen, isForeignListing } from '../prices/market_hours.js';

// Yahoo's `postMarketPrice` for OTC ADRs like NSRGY is bogus — it
// ships today's regular-session OPEN as if it were an after-hours
// quote, even though NSRGY doesn't actually trade AH. The result on
// the home page was a +8 % "AH move" the ticker never made.
//
// FALLBACK ONLY. The primary verdict is `h.extPriceTrusted`, set by
// the app's refresh path from the real intraday series
// (`extPriceIsRealAh` in indicators.js — the same check the chart
// modal runs), which has no divergence cap and accepts an honest
// >5 % earnings-night AH move. This quote-only heuristic is consulted
// only while that verdict is missing: the first paint before a
// refresh completes, or an ext-series fetch failure. Within that
// window a real >5 % AH move reads as flat on the tactics board —
// self-correcting on the next refresh tick, and the modal (which
// fetches its own series) shows the true move all along.
//
// 5 % threshold: real AH quotes usually sit within a couple of
// percent of the regular close; the NSRGY-shape bug spikes [•] %+.
const EXT_PRICE_MAX_DIVERGENCE = 0.05;

/** @param {number | null | undefined} extPrice @param {number | null | undefined} lastPrice */
function extPriceLooksReal(extPrice, lastPrice) {
  if (typeof extPrice !== 'number' || extPrice <= 0) return false;
  if (typeof lastPrice !== 'number' || lastPrice <= 0) return true; // no anchor → trust extPrice
  return Math.abs(extPrice - lastPrice) / lastPrice < EXT_PRICE_MAX_DIVERGENCE;
}

/**
 * Whether the board values a holding at its extended-hours price when the switch is on: `computeMetrics`' verdict (the
 * reasons are beside its call there), and the performance panel's for its live point (charts/perf_chart.jsx), so the
 * chart's right edge and PORTFOLIO price a holding alike. Until 2026-12-21 the panel took any extended-hours price, and a
 * quote the board rejected (no after-hours bar behind it) put the live point above or below PORTFOLIO by the gap.
 * @param {string} t @param {any} h
 */
export function extPriceIsTrusted(t, h) {
  return isCrypto(t)
    ? (typeof h?.extPrice === 'number' && h.extPrice > 0)
    : (typeof h?.extPriceTrusted === 'boolean'
        ? h.extPriceTrusted
        : extPriceLooksReal(h?.extPrice, h?.lastPrice));
}

/**
 * Every holding's own quote by its ticker, beside `marketData`, as the 24H value line reads them (`computeAt`): an
 * extended-hours price only where the board values the holding at it (`extPriceIsTrusted`), so the line's live end is
 * PORTFOLIO: a quote the board rejected put it above or below by the gap (2026-12-21). The performance panel's and the home
 * screen widget's.
 * @param {Record<string, any> | null | undefined} holdings @param {Record<string, any> | null | undefined} marketData
 */
export function bookQuotes(holdings, marketData) {
  /** @type {Record<string, any>} */
  const out = { ...marketData };
  for (const [t, h] of Object.entries(holdings || {})) {
    if (h.isCash || t === 'CASH') continue;
    out[t] = { prevClose: h.prevClose, lastPrice: h.lastPrice, extPrice: extPriceIsTrusted(t, h) ? (h.extPrice ?? null) : null, dayPct: h.dayPct };
  }
  return out;
}

/**
 * Aggregate every position in `portfolio` into `{ marketValue,
 * dayChange, unrlGL, positions: {[k]: ...}, fxMissingTickers }`.
 * The `players` array on each position has per-ticker USD-converted
 * marketValue / dayChange / cost plus the native lastPrice so modals
 * can render with the correct currency symbol.
 *
 * @param {{
 *   holdings: Record<string, any>,
 *   positions: Record<string, { role: string, tickers: string[], label?: string }>,
 * }} portfolio
 * @param {{
 *   extended?: boolean,
 *   marketData?: Record<string, { lastPrice?: number }>,
 *   now?: Date,
 * }} [opts]
 *   `now`: the moment the prices are of, when it is not this one (the home screen widget values the last recording's):
 *   whether a foreign exchange is open is asked of it.
 */
/**
 * Whether the board's dollar figures wait for the exchange rates. Before the first market data has landed (a first
 * visit, or a market cache over a week old) a holding whose FX pair is missing is valued at [•]:[•] USD (`fxRateToUSD`): a
 * CNY fund at seven times its size, a GBP stock a fifth short, and every total and share of the book with them. Until
 * then each surface that shows one waits with a dash or its own waiting state: the scoreboard (since [•]-[•]-[•]
 * review F13), the position cards, FORMATION VALUE, Top Movers in dollars, the heat map, the captain's armband and the
 * board's modals. Once the market data has landed, a pair still missing is the FX MISSING badge's, as before. ONE rule:
 * the scoreboard (header_sidebar.jsx) and app.jsx both ask it.
 * @param {{ fxMissingTickers?: string[] } | null | undefined} metrics
 * @param {boolean} marketDataReady
 */
export function fxPendingOf(metrics, marketDataReady) {
  return !marketDataReady && (metrics?.fxMissingTickers?.length ?? 0) > 0;
}

export const computeMetrics = (portfolio, opts = {}) => {
  const ext = !!opts.extended;
  const marketData = opts.marketData || {};
  const now = opts.now ?? new Date();
  // `totalCost` carries cash at its value, so cash adds nothing to the G/L; `investedCost` is the holdings' cost alone,
  // the base of every UNREALIZED G/L percentage (Davies, 2026-10-08: cash is no part of that percentage).
  let marketValue = 0, totalCost = 0, investedCost = 0, dayChange = 0;
  /** @type {string[]} tickers whose FX pair couldn't be read live this tick */
  const fxMissingTickers = [];
  // Distinct non-cash tickers actually ON THE BOARD (referenced by a
  // position + present in holdings) — the scoreboard's "N tickers".
  // Counting holdings keys (the old way) kept counting a fully-sold
  // position: closing a position removes it from every position's
  // `tickers` but deliberately KEEPS the holding row so its buy/sell
  // ledger survives (portfolio_edits — `closed: true`), so the header
  // count never dropped after a full sale. Board scope matches how
  // marketValue / dayChange are computed (this same positions loop).
  const countedTickers = new Set();
  const positionsOut = {};
  // The day percents' bases, beside `prevMV`: the same for every holding but the board's strategies (a private slot, B and C), whose
  // percent is the day's time-weighted return, split at today's deposits (the server's `strategyHolding` dayPct,
  // _shared/board_strategies.ts `dayReturnOf`, the Agents page's own rule). Their day change stays TODAY, so their base is that
  // change over that percent (a positive one; without a percent, a day with no change, the day's start value as before), and the
  // slot's card and the board's DAY CHANGE % weigh each strategy by the money that made its day. Until 2026-11-20 the slot's and
  // the board's percents were on `prevMV`, which counts a deposit made today: Quotes C's tile read +1.40 % beside the Agents card's
  // +1.90 %.
  let pctBaseAll = 0;
  for (const [posKey, pos] of Object.entries(portfolio.positions)) {
    let posMV = 0, posPrev = 0, posCost = 0, posInvested = 0, posPctBase = 0;
    const players = [];
    for (const t of pos.tickers) {
      const h = portfolio.holdings[t];
      if (!h) continue;
      // Cash entries: MV = lastPrice (held as dollar amount); no P/L, no day change.
      const isCash = !!h.isCash;
      if (!isCash) countedTickers.add(t);
      // In extended mode use the extended price if it's a real AH
      // quote. The verdict is `h.extPriceTrusted` — set by the app's
      // ext-hours validation fetch, which inspects the intraday
      // series exactly the way the chart modal does, so the position
      // card and the drill modal never disagree (the PFE divergence
      // bug). When that verdict hasn't been computed yet (first paint,
      // or the validation fetch failed) fall back to the lightweight
      // ±5% quote-only heuristic. Cash always uses lastPrice.
      // Crypto trades 24/7, so its extPrice is always a real live trade
      // (never the NSRGY-style bogus quote the ±[•]% heuristic guards
      // against) — trust any positive value. The prices Edge Function has
      // already re-anchored crypto to the US session (lastPrice = today's
      // 16:00-ET close, extPrice = the live off-session price), so BTC
      // flows through the SAME extended-hours path as a US stock below.
      const trustExt = !isCash && ext && extPriceIsTrusted(t, h);
      const priceNative = trustExt ? h.extPrice : h.lastPrice;
      // `extActive` = "treat this row's day-change as a US extended-
      // hours move". US equities AND crypto: the prices Edge Function
      // re-anchors crypto to the US session (lastPrice = today's 16:00-ET
      // close, extPrice = the live off-session price), so BTC-USD behaves
      // exactly like a US stock here — anchored at the last US close, and
      // the ext toggle drives the same after-hours move. London / CN-fund
      // rows keep their own session's "since previous close", so they're
      // excluded. When active, the change is measured from today's RTH
      // close — a US name that doesn't actually trade AH shows 0%, not a
      // stale regular-session number. Also drives baselinePrice below.
      const extActive = ext && !isCash && (isUsEquity(t) || isCrypto(t));
      // LSE-only gate for the ext-hours toggle. LSE has no US-style
      // pre/after session, so when the toggle is on the row should
      // show the live LSE intraday pct ONLY while LSE itself is
      // currently trading (08:00-16:30 UK — covers US pre-market and
      // the first hour of US RTH). Outside LSE hours (US after-hours
      // / overnight / night-market for the East-Asia user) it should
      // read 0 — there is literally no movement happening. Without
      // this gate the toggle painted the stale LSE close pct as
      // "extended-hours" 24/7, which is what surfaced as the
      // "VUKE.L / VMID.L show non-zero ext-hours at midnight" bug.
      // Foreign listings (.L / euro) have no US-style pre/after
      // session, so with the toggle on they should show the live LOCAL
      // intraday pct only while their own exchange is actually
      // trading, and 0 otherwise — there is literally no movement
      // happening. Without this the toggle painted the stale local
      // close pct as "extended-hours" 24/7 (the "VUKE.L shows non-zero
      // ext-hours at midnight" bug, and AIR.PA before the Euronext
      // open). `foreignSessionIsOpen` is shared with the chart modal's
      // 1D anchor so the board and the modal can't disagree about
      // whether a foreign row is mid-session.
      const foreignSuppress = ext && !isCash && isForeignListing(t) && !foreignSessionIsOpen(t, now);
      // CN mutual funds (天天基金, 6-digit codes) have no intraday
      // session at all — their `gsz` is a once-daily NAV estimate, not
      // a live overnight trade — so they're suppressed unconditionally
      // whenever the toggle is on, matching every other no-US-ext name
      // (NSRGY / .L / euro) instead of alone polluting the heatmap and
      // Top Movers with a green tile.
      const cnSuppress = ext && !isCash && isCnFund(t);
      const sessionSuppress = foreignSuppress || cnSuppress;
      let pct;
      // `pctUnknown` separates "hasn't moved" from "nobody knows yet".
      // Both used to render as a flat 0.00%, which reads as a fact and
      // isn't one: a US name in the overnight window with no broker
      // quote yet has NO extended-hours figure, and painting it 0.00%
      // says it's unchanged. Surfaces on the heatmap as an em dash.
      let pctUnknown = false;
      if (extActive) {
        const known = trustExt && h.extDayPct != null;
        pct = known ? h.extDayPct : 0;
        pctUnknown = !known;
      } else if (sessionSuppress) {
        pct = 0;
      } else {
        pct = (h.dayPct ?? 0);
      }
      // Convert native → USD (cash is already USD; treat missing currency as USD).
      // `fxMissing` propagates to the player object so the UI can badge
      // it — without that flag a GBP holding silently falls back to
      // [•]:[•] USD and the portfolio value undercounts by ~[•]%.
      const fxResult = isCash
        ? { rate: 1, missing: false }
        : fxRateToUSD(h.currency, marketData);
      const fx = fxResult.rate;
      const fxMissing = fxResult.missing;
      const priceUSD = priceNative * fx;
      const mv = isCash ? h.lastPrice : h.shares * priceUSD;
      // Day-change baseline:
      //   - ext-on, extPrice trusted → today's RTH close, so the
      //     change is the AH move since 16:00 ET.
      //   - ext-on, extPrice rejected/absent (OTC ADRs like NSRGY
      //     that don't trade AH) → ALSO today's RTH close → 0, since
      //     the price genuinely hasn't moved since the close. (This
      //     used to fall back to yesterday's prevClose and show the
      //     regular-session move, but in ext mode that's a stale
      //     number — a non-AH-trading stock IS flat after the close.)
      //   - sessionSuppress (LSE/euro ticker, ext-on, local exchange
      //     closed) → current priceNative → dayChange = 0 too. These
      //     venues have no movement when their own session is closed,
      //     and the toggle visually promises "extended-hours" which
      //     doesn't exist for them.
      //   - ext-off → yesterday's prevClose, the full-session move.
      const baselinePrice = extActive
        ? (h.lastPrice ?? h.prevClose ?? priceNative)
        : sessionSuppress
          ? priceNative
          : (h.prevClose ?? priceNative);
      const prevMV = isCash ? mv : h.shares * baselinePrice * fx;
      const costUSD = isCash ? mv : h.shares * h.cost * fx;
      const dayDeltaUSD = mv - prevMV;
      const pctBase = h.strategy && !extActive && !sessionSuppress && Number.isFinite(pct) && pct !== 0 && dayDeltaUSD / (pct / 100) > 0
        ? dayDeltaUSD / (pct / 100)
        : prevMV;
      posPctBase += pctBase;
      posMV += mv; posPrev += prevMV; posCost += costUSD;
      if (!isCash) posInvested += costUSD;
      if (fxMissing) fxMissingTickers.push(t);
      // Player object: marketValue / dayChange / cost in USD; lastPrice
      // stays native so modals can render it with the correct currency
      // symbol. dayChange = mv − prevMV in the same units (USD).
      players.push({
        ticker: t, ...h,
        marketValue: mv,
        dayChange: mv - prevMV,
        lastPrice: priceNative,
        lastPriceUSD: priceUSD,
        fx,
        fxMissing,
        dayPct: pct,
        dayPctUnknown: pctUnknown,
      });
    }
    marketValue += posMV; totalCost += posCost; investedCost += posInvested;
    const dayDelta = posMV - posPrev;
    dayChange += dayDelta;
    pctBaseAll += posPctBase;
    positionsOut[posKey] = {
      ...pos,
      marketValue: posMV,
      dayChange: dayDelta,
      dayPct: posPctBase > 0 ? (dayDelta / posPctBase) * 100 : 0,
      unrlGL: posMV - posCost,
      unrlPct: gainPctOf(posMV - posCost, posInvested),
      players,
    };
  }
  return {
    marketValue,
    totalCost,
    dayChange,
    dayPct: pctBaseAll > 0 ? (dayChange / pctBaseAll) * 100 : 0,
    investedCost,
    unrlGL: marketValue - totalCost,
    unrlPct: gainPctOf(marketValue - totalCost, investedCost),
    tickerCount: countedTickers.size,
    positions: positionsOut,
    // Tickers whose native-currency → USD rate had to fall back to
    // 1:1 because the FX pair wasn't in marketData this tick. The
    // header surfaces this so a silent fxToUSD()→1 fallback can't
    // misreport the portfolio without the user noticing.
    fxMissingTickers,
  };
};

/**
 * The book's value at the previous close, as the scoreboard's DAY CHANGE
 * measures it with extended hours off: `marketValue − dayChange` of
 * `computeMetrics`, i.e. every holding at its `prevClose` (its price when
 * it has none) plus cash. The performance panel's 24H window with extended
 * hours off is measured from this number (Davies, 2026-10-07), so its live
 * end IS the scoreboard's DAY CHANGE %: one function, not a second
 * reconstruction of it. Null when the book has no positions or no value.
 * @param {any} portfolio
 * @param {any} marketData
 * @returns {number | null}
 */
export function previousCloseValue(portfolio, marketData) {
  if (!portfolio || !portfolio.positions || !portfolio.holdings) return null;
  const m = computeMetrics(portfolio, { extended: false, marketData });
  const prev = m.marketValue - m.dayChange;
  return Number.isFinite(prev) && prev > 0 ? prev : null;
}

/**
 * The move a Market Conditions card shows for one quote: the price it
 * reads, the anchor it measures from, and the percentage between them.
 * With extended hours on (outside the session) a card measures from the
 * most recent US regular close (`todayRegularClose`, `closeAnchorOf` in
 * prices/historical.js). A future reads its extended price; an index never
 * takes one (Yahoo ships a synthetic one for ^VIX, which the drill modal
 * rejects), nor does FX: the prices function picks an FX pair's extended
 * price by US hours on London's clock, so from 09:30 to 16:00 UK it was the
 * 09:25 bar, hours old, while `lastPrice` is live. Without that anchor a
 * quote whose price is still running (`lastPriceRuns`: futures, FX, an index)
 * is measured from its previous close; only one frozen at its close
 * (crypto, as the prices function pins it) from its last price. Until
 * 2026-12-17 every card fell back to its last price, so a future, ^VIX,
 * ^TNX or Brent read its live price against itself, +0.00 0.00 %, whenever
 * the anchor was missing, and ^TNX's always was (Davies: "extended hrs打开时
 * 这些都是0，有问题"). Otherwise it is the last price against the previous
 * close. The card draws it, and the performance panel's 24H S&P line with
 * extended hours off is measured on the same anchor and ends on the same
 * price, so the two cannot read differently.
 * @param {{ lastPrice?: number, prevClose?: number, extPrice?: number | null,
 *   todayRegularClose?: number, dayPct?: number } | null | undefined} d
 * @param {string} ticker
 * @param {boolean} useExt  extended hours on and the regular session not trading
 * @returns {{ price: number | null, anchor: number | null, pct: number | null }}
 */
export function quoteDayMove(d, ticker, useExt) {
  if (!d) return { price: null, anchor: null, pct: null };
  const takesExt = useExt && !isIndex(ticker) && !isForex(ticker) && d.extPrice != null && d.extPrice > 0;
  const price = takesExt ? /** @type {number} */ (d.extPrice) : (d.lastPrice ?? null);
  /** @type {number | null} */
  let anchor;
  if (useExt && typeof d.todayRegularClose === 'number' && d.todayRegularClose > 0) anchor = d.todayRegularClose;
  else if (useExt && lastPriceRuns(ticker) && d.prevClose && d.prevClose > 0) anchor = d.prevClose;
  else if (useExt && d.lastPrice && d.lastPrice > 0) anchor = d.lastPrice;
  else anchor = d.prevClose ?? d.lastPrice ?? null;
  const pct = (price != null && anchor != null && anchor > 0)
    ? ((price - anchor) / anchor) * 100
    : (d.dayPct ?? 0);
  return { price, anchor, pct };
}

/**
 * Build the "DEF-MID-FWD" formation string for the brand header.
 * GK is always 1 so we omit it.
 * @param {{ positions: Record<string, { role: string }> }} portfolio
 */
export const detectFormation = (portfolio) => {
  const counts = { DEF: 0, MID: 0, FWD: 0 };
  for (const pos of Object.values(portfolio.positions)) {
    if (pos.role !== "GK") {
      counts[pos.role] = (counts[pos.role] || 0) + 1;
    }
  }
  return `${counts.DEF}-${counts.MID}-${counts.FWD}`;
};
