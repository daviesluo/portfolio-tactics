// Pins for the CN-fund range trim. Both the danjuanapp and xueqiu
// endpoints return ~500 daily bars regardless of the chart range, so
// trimCnFundToRange is what makes 1M / 3M / YTD actually differ — the
// bug that originally shipped was every range rendering identical
// multi-year data. (fetchHistoricalBatch's Edge/proxy strategy is
// pinned separately in utils.test.js.)
import { describe, it, expect, vi } from 'vitest';
import { trimCnFundToRange, yahooWindow, closeAnchorOf, nextTodayCloses, TODAY_CLOSES_TTL_MS, TODAY_CLOSES_RETRY_MS } from './historical.js';

const DAY = 86_400_000;
const ymd = (msAgo) => new Date(Date.now() - msAgo).toISOString().slice(0, 10);

// Wide margins on either side of each cutoff so the local-vs-UTC
// midnight fuzz in the comparison can't flip a case.
const OLD = { date: ymd(400 * DAY), close: 1 };   // ~13 months ago
const MID = { date: ymd(50 * DAY), close: 2 };    // ~7 weeks ago
const NEW = { date: ymd(10 * DAY), close: 3 };    // ~10 days ago
const points = [OLD, MID, NEW];

describe('trimCnFundToRange', () => {
  it('passes through empty / non-array inputs untouched', () => {
    expect(trimCnFundToRange([], '1mo')).toEqual([]);
    expect(trimCnFundToRange(/** @type {any} */ (null), '1mo')).toBeNull();
  });

  it('keeps everything for an unknown range', () => {
    expect(trimCnFundToRange(points, '5y')).toBe(points);
  });

  it('1mo keeps only the last ~35 days', () => {
    const out = trimCnFundToRange(points, '1mo');
    expect(out).toEqual([NEW]);
  });

  it('3mo keeps the last ~100 days', () => {
    const out = trimCnFundToRange(points, '3mo');
    expect(out).toEqual([MID, NEW]);
  });

  it('1y keeps the last ~380 days (drops the 400-day-old bar)', () => {
    const out = trimCnFundToRange(points, '1y');
    expect(out).toEqual([MID, NEW]);
    // case-insensitive on the range label
    expect(trimCnFundToRange(points, '1Y')).toEqual([MID, NEW]);
  });

  it('ytd keeps the current UTC year\'s bars and the prior year\'s last ones', () => {
    const year = new Date().getUTCFullYear();
    const kept = [{ date: `${year - 1}-12-30`, close: 2 }, { date: `${year}-01-02`, close: 3 }];
    expect(trimCnFundToRange([{ date: `${year - 1}-06-15`, close: 1 }, ...kept], 'ytd')).toEqual(kept);
  });

  it('asks Yahoo for ytd by its dates, so the 31 December close is in it, and for any other range by its name', () => {
    const now = Date.parse('2027-01-01T00:30:00Z');
    expect(yahooWindow('ytd', now)).toBe(`period1=${Date.parse('2026-12-18T00:00:00Z') / 1000}&period2=${now / 1000}`);
    expect(yahooWindow('1mo', now)).toBe('range=1mo');
  });

  it('returns the original (not an empty array) when the cutoff would drop everything', () => {
    // All bars older than the 1mo cutoff → the trim would empty the
    // series, so it falls back to the full set rather than a blank chart.
    const allOld = [OLD, { date: ymd(420 * DAY), close: 0.5 }];
    expect(trimCnFundToRange(allOld, '1mo')).toBe(allOld);
  });
});

// Pins the 200-wrapped-proxy-error backoff on the chart-history race:
// a proxy that answers 200 with its own error JSON (no Yahoo `chart`
// envelope) must get benched, not silently lose the race and re-enter
// the next one. See yahoo_fetch.test.js for the quote-path twin.
describe('fetchHistorical — proxies answering 200 with a non-Yahoo body get benched', () => {
  it('returns null and backs off every poisoned proxy', async () => {
    const { fetchHistorical } = await import('./historical.js');
    const { PROXIES, proxyIsAvailable, clearProxyBackoff } = await import('./proxy_chain.js');
    clearProxyBackoff();
    const origFetch = globalThis.fetch;
    globalThis.fetch = /** @type {any} */ (async () => ({
      ok: true,
      json: async () => ({ status: 429, message: 'proxy rate limit' }),
    }));
    try {
      expect(await fetchHistorical('NVDA', 'ytd', '1d')).toBe(null);
      for (let i = 0; i < PROXIES.length; i++) expect(proxyIsAvailable(i)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      clearProxyBackoff();
    }
  });
});

// 2026-12-23: with the chart function timing out, the board asked every public proxy for a private slot and a private slot.
describe("fetchHistorical — a board strategy's name never leaves for a public proxy", () => {
  it('answers null without one request, and still asks for a listed ticker', async () => {
    const { fetchHistorical } = await import('./historical.js');
    const { clearProxyBackoff } = await import('./proxy_chain.js');
    const { BOARD_STRATEGIES } = await import('../portfolio/board_strategies.js');
    clearProxyBackoff();
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = /** @type {any} */ (async () => { calls++; return { ok: false, status: 500, json: async () => ({}) }; });
    try {
      expect(BOARD_STRATEGIES.length).toBeGreaterThan(0);
      for (const s of BOARD_STRATEGIES) expect(await fetchHistorical(s.ticker, '1mo', '15m')).toBe(null);
      expect(calls).toBe(0);
      await fetchHistorical('NVDA', '1mo', '15m');
      expect(calls).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
      clearProxyBackoff();
    }
  });
});

// Codex #201 P2 (see yahoo_fetch.test.js for the quote-path twin): the
// proxy race's cleanup() aborts every loser the instant a winner lands,
// and that abort must not be mistaken for a genuine timeout/network
// error — a proxy that merely lost the race is not unhealthy.
describe('fetchHistorical — does not blacklist a healthy proxy that loses the race to cleanup()', () => {
  it('leaves losing proxies available after a winner resolves first', async () => {
    const { fetchHistorical } = await import('./historical.js');
    const { proxyIsAvailable, clearProxyBackoff } = await import('./proxy_chain.js');
    clearProxyBackoff();
    const origFetch = globalThis.fetch;
    const goodBody = {
      chart: { result: [{ timestamp: [1700000000], indicators: { quote: [{ close: [224.85] }] }, meta: { currency: 'USD' } }] },
    };
    globalThis.fetch = /** @type {any} */ (vi.fn((url, opts) => {
      if (String(url).includes('cors.lol')) {
        return Promise.resolve({ ok: true, json: async () => goodBody });
      }
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }));
    try {
      await fetchHistorical('NVDA', 'ytd', '1d');
      for (let i = 1; i < 5; i++) expect(proxyIsAvailable(i)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      clearProxyBackoff();
    }
  });
});

// The Market Conditions cards' extended-hours anchor (Davies, 2026-12-17, US pre-market, 14:12 UTC: "extended hrs打开时
// 这些都是0，有问题"). Bars as Yahoo served them that day (5-minute, UTC stamps, public prices).
describe('closeAnchorOf — the price at the most recent US close that has occurred', () => {
  const at = (iso) => Date.parse(iso);
  const ES = [
    { date: '2026-12-16T20:55', close: 7049.25 },
    { date: '2026-12-16T21:00', close: 7031.25 },   // Wednesday's 16:00 ET bar
    { date: '2026-12-16T21:05', close: 7033.5 },
    { date: '2026-12-17T14:10', close: 7114 },
  ];
  // ^TNX trades 08:20-15:00 ET: no bar at 16:00 on any day.
  const TNX = [
    { date: '2026-12-16T13:20', close: 4.873 },
    { date: '2026-12-16T19:55', close: 4.895 },
    { date: '2026-12-17T13:20', close: 4.947 },
    { date: '2026-12-17T14:10', close: 4.949 },
  ];

  it('pre-market reads yesterday\'s 16:00 ET bar, never a bar of today before today\'s close', () => {
    expect(closeAnchorOf(ES, at('2026-12-17T14:12:00Z'))).toBe(7031.25);
  });

  it('takes the last bar before the close for a series with none at it: ^TNX had no anchor at all, so its card read 0.00 %', () => {
    expect(closeAnchorOf(TNX, at('2026-12-17T14:12:00Z'))).toBe(4.895);
    // After Thursday's close, Thursday's last bar.
    expect(closeAnchorOf([...TNX, { date: '2026-12-17T19:55', close: 4.93 }], at('2026-12-17T21:30:00Z'))).toBe(4.93);
  });

  it('a weekend reads Friday\'s close, an early close its 13:00 ET bar, and nothing qualifies in an empty series', () => {
    const fri = [{ date: '2026-12-11T21:00', close: 100 }, { date: '2026-12-11T22:00', close: 101 }, { date: '2026-12-13T23:05', close: 102 }];
    expect(closeAnchorOf(fri, at('2026-12-13T23:10:00Z'))).toBe(100);
    // 2026-11-27, the Friday after Thanksgiving: the session ends at 13:00 ET (18:00 UTC).
    const half = [{ date: '2026-11-27T18:00', close: 50 }, { date: '2026-11-27T18:05', close: 51 }];
    expect(closeAnchorOf(half, at('2026-11-27T19:00:00Z'))).toBe(50);
    expect(closeAnchorOf([], at('2026-12-17T14:12:00Z'))).toBeNull();
    expect(closeAnchorOf(null, at('2026-12-17T14:12:00Z'))).toBeNull();
  });
});

describe('nextTodayCloses — a failed or partial read is asked for again within minutes', () => {
  const NOW = 1_800_000_000_000;
  const prev = { ts: NOW - 31 * 60_000, data: { 'ES=F': 7031.25 } };

  it('keeps the cache when nothing was asked, and a complete answer for the full 30 minutes', () => {
    expect(nextTodayCloses(prev, null, ['ES=F'], NOW)).toBe(prev);
    expect(nextTodayCloses(prev, { 'ES=F': 7031.25, '^TNX': 4.895 }, ['ES=F', '^TNX'], NOW))
      .toEqual({ ts: NOW, data: { 'ES=F': 7031.25, '^TNX': 4.895 } });
  });

  it('dates an answer short of a card so the next ask comes after the retry, not the 30 minutes ({} was kept 30)', () => {
    const empty = nextTodayCloses(prev, {}, ['ES=F', '^TNX'], NOW);
    expect(empty.data).toEqual({});
    expect(NOW + TODAY_CLOSES_RETRY_MS - empty.ts).toBe(TODAY_CLOSES_TTL_MS);
    const partial = nextTodayCloses(prev, { 'ES=F': 7031.25 }, ['ES=F', '^TNX'], NOW);
    expect(partial.data).toEqual({ 'ES=F': 7031.25 });
    expect(NOW + TODAY_CLOSES_RETRY_MS - partial.ts).toBe(TODAY_CLOSES_TTL_MS);
  });
});
