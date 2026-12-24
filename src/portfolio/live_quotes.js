// What a refresh writes onto a holding from its live quote, and the broker's extended-hours prices over it. Pure, and one
// copy: the page's refresh (app.jsx) and the home screen widget's numbers (src/widget/core.js) both call it, so the two
// cannot price a holding differently. Lifted out of app.jsx's refresh on 2026-12-24, unchanged.

import { extPriceIsRealAh } from '../charts/indicators.js';
import { usMarketHoursUtc, usOvernightRunning, usSessionUtcMins } from '../prices/market_hours.js';
import { applyTrading212NightPrice, staleExtTickers } from './trading212.js';

/** @typedef {{ lastPrice: number, extPrice?: number | null, prevClose?: number, dayPct?: number, currency?: string | null }} LiveQuote */

/**
 * The holding with its live quote on it.
 * @param {any} h  the holding as it stands
 * @param {LiveQuote} u  the quote the prices function (or its fallback) answered
 * @param {Array<{ date: string, close?: number }> | null | undefined} extSer  the ticker's intraday bars, extended hours in
 *   them, when the refresh fetched them (outside the regular session)
 * @param {ReturnType<typeof usMarketHoursUtc>} mh  today's session, for a day with none of its own
 */
export function quotedHolding(h, u, extSer, mh) {
  // Respect the Edge response's `extPrice` verbatim — including
  // an explicit null. The previous `?? prev` fallback was
  // intended for the case where a refresh tick briefly omitted
  // the field, but Edge always populates it (number | null per
  // the PriceResult type), so the fallback only ever served to
  // keep a STALE extPrice alive when Edge correctly told us to
  // clear it (e.g. an LSE ticker after the prices fix below).
  const extPrice = u.extPrice ?? null;
  // Real-AH verdict from the intraday series the refresh fetched —
  // the same check the chart modal runs, so the position card
  // and the modal agree. Computed whenever the series is
  // available, regardless of toggle state, so toggling ext on
  // doesn't have to wait for the next auto-refresh to revalidate
  // — computeMetrics ignores the verdict when ext is off. null
  // when no series (regular hours or fetch failed), so the
  // metrics layer falls back to the lightweight ±5% quote
  // heuristic.
  // The open/close minutes are the session's of the day the bars are
  // from (13:00 ET on an early close), today's when a series has none.
  const mins = Array.isArray(extSer) && extSer.length > 0 ? usSessionUtcMins(extSer[extSer.length - 1]?.date, mh) : null;
  return {
    ...h,
    lastPrice: u.lastPrice,
    extPrice,
    prevClose: u.prevClose ?? h.prevClose,
    dayPct: u.dayPct ?? h.dayPct,
    // Mirror the extPrice logic above: Edge response is the
    // source of truth, no stale fallback.
    extDayPct: (u.extPrice != null && u.lastPrice > 0) ? ((u.extPrice - u.lastPrice) / u.lastPrice) * 100 : null,
    extPriceTrusted: mins && extSer ? extPriceIsRealAh(extSer, extPrice, mins.openMins, mins.closeMins) : null,
    // Carry currency from the price fetch if present; otherwise keep what's
    // already stored (from detectCurrency at add time).
    currency: u.currency ?? h.currency,
  };
}

/**
 * Trading 212's extended-hours prices, written into `holdings` (mutated) where Yahoo has none: every US holding while the
 * overnight session runs, and before the open or after the close the ones whose Yahoo bars stop before the session now
 * running (`staleExtTickers`; Davies, 2026-11-27, the day after Thanksgiving, when Yahoo served no pre-market bar at all:
 * "主页数据有问题 怎么只显示到8点多了，而且还偏低").
 *
 * The overnight half is asked of the session itself, not the phase's overnight bucket (`usOvernightRunning`): a weekend, a
 * holiday, the evening before one and an early close's evening are in that bucket too, with nothing trading and Trading
 * 212's price a frozen close.
 * @param {Record<string, any>} holdings
 * @param {Record<string, number> | null | undefined} prices  the broker's own, by ticker
 * @param {Record<string, Array<{ date?: string }>> | null | undefined} extSeries
 * @param {string} phase  `usMarketPhase`
 * @param {Date} [now]
 */
export function applyBrokerExtPrices(holdings, prices, extSeries, phase, now = new Date()) {
  const night = phase === 'overnight' && usOvernightRunning(now);
  return applyTrading212NightPrice(holdings, prices, night || staleExtTickers(extSeries, phase, now));
}
