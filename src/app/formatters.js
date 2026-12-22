// Pure display formatters and the hidden-values mask. Lifted out of
// the since-retired utils.js barrel so a one-line component can `import { fmtMoney } from
// './formatters.js'` instead of pulling in fetch plumbing /
// portfolio math / FX / market-hours / etc. Same exports, same
// behaviour — just narrower scope.

import { isCrypto } from '../prices/ticker_class.js';

/**
 * Replaces each digit in a formatted string with a centred bullet so
 * the masked text stays vertically aligned with neighbouring real
 * numbers ("$[•]" → "$••,•••.••"). Bullet is preferred over
 * asterisk because `*` sits high in the x-height of our mono font and
 * makes masked rows look elevated.
 * @param {any} s
 */
export function maskDigits(s) {
  return typeof s === 'string' ? s.replace(/\d/g, '•') : s;
}

/**
 * The site's month abbreviations: ONE table for every date it prints. `Intl` spells
 * September "Sept" in en-GB (and en-AU, en-IE, en-IN), so a UK browser drew
 * "30 Sept" in Upcoming Earnings and on the chart axes while the Agents page,
 * which used a table like this one, said "Sep".
 */
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** @type {Map<string, Intl.DateTimeFormat>} */
const DAY_MONTH_FMTS = new Map();
/** @param {string | string[] | undefined} locale @param {string | undefined} timeZone @param {'2-digit' | 'numeric'} day */
function dayMonthFormats(locale, timeZone, day) {
  const key = `${String(locale ?? '')}|${timeZone ?? ''}|${day}`;
  let f = DAY_MONTH_FMTS.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale ?? [], { timeZone, day, month: 'short' });
    DAY_MONTH_FMTS.set(key, f);
  }
  let n = DAY_MONTH_FMTS.get(`${key}|n`);
  if (!n) {
    n = new Intl.DateTimeFormat('en-GB', { timeZone, month: 'numeric' });
    DAY_MONTH_FMTS.set(`${key}|n`, n);
  }
  return { f, n };
}

/**
 * A date's day and short month: "30 Sep" in the UK, "Sep 30" in the US. The
 * locale still decides the order and the time zone still decides the day; only
 * the month's spelling comes from `MONTHS`.
 * @param {Date} d
 * @param {{ locale?: string | string[], timeZone?: string, day?: '2-digit' | 'numeric' }} [opts]
 */
export function fmtDayMonth(d, opts = {}) {
  const { f, n } = dayMonthFormats(opts.locale, opts.timeZone, opts.day ?? 'numeric');
  const month = MONTHS[Number(n.format(d)) - 1] ?? '';
  return f.formatToParts(d).map((p) => (p.type === 'month' ? month : p.value)).join('');
}

/**
 * A date's short month alone, in the browser's own time zone: "Sep".
 * @param {Date} d
 */
export function fmtMonth(d) {
  return MONTHS[d.getMonth()] ?? '';
}

/**
 * @param {number | null | undefined} n
 * @param {{signed?: boolean, symbol?: string, compact?: boolean, precision?: number}} [opts]
 */
export const fmtMoney = (n, opts = {}) => {
  if (n == null || isNaN(n)) return "—";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : (opts.signed && n > 0 ? "+" : "");
  // Symbol defaults to "$" so every existing call site stays
  // byte-identical. The mobile scoreboard's currency-cycle button
  // passes "£" / "¥" to render GBP / CNY without touching anything
  // upstream of fmtMoney.
  const sym = opts.symbol ?? "$";
  // `compact: false` opts out of the M / B / T abbreviation tiers
  // and falls through to the full-digit toLocaleString path. Used
  // by the mobile scoreboard so a portfolio that's $[•] K in USD
  // doesn't collapse to "¥[•]" the moment the user cycles to
  // CNY — the user prefers the actual yuan amount over a
  // scale-units shorthand. Default `true` preserves every other
  // call site.
  if (opts.compact !== false) {
    if (abs >= 1e12) return sign + sym + (abs / 1e12).toFixed(2) + "T";
    if (abs >= 1e9) return sign + sym + (abs / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return sign + sym + (abs / 1e6).toFixed(2) + "M";
  }
  if (abs >= 1e3) return sign + sym + abs.toLocaleString(undefined, { maximumFractionDigits: 0 });
  // `precision` only affects the sub-[•] path where the default is
  // [•] (so a $[•] lot reads as "$[•]"). The mobile scoreboard's
  // DAY CHANGE passes `precision: [•]` so a sub-$[•] daily swing
  // reads as "$[•]" instead of "$[•]". The >=1e3 branch above
  // already uses maxFractionDigits: [•] so dollars-per-thousands
  // were always integer there.
  const prec = opts.precision ?? 2;
  return sign + sym + abs.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec });
};

/**
 * A whole number is written as an integer. Only a trailing ".00" is removed,
 * so "[•]" and "[•]%" stay, and "[•]" / "$[•]" / "+[•]%" do not.
 * A sign on a value that rounds to zero is dropped ("-$[•]" → "$[•]", "+[•]%" → "[•]%").
 * `fmtMoney` writes the browser's own decimal mark, so ",[•]" is a trailing zero
 * too (a comma group always has three digits, so "$[•]" is never touched), and
 * a zero followed by either mark is a fraction: "-$[•]" keeps its sign.
 * The homepage formatters do not call this; the Agents page does.
 * @param {string} text
 */
export function dropDot00(text) {
  return String(text)
    .replace(/(\d)[.,]00(?!\d)/g, '$1')
    .replace(/[+-]([$£¥])?0(?![\d.,])/g, (_, sym) => `${sym || ''}0`);
}

/**
 * A signed change to `digits` places; one that rounds to zero carries no sign ("0.00", never "-0.00" or "+0.00").
 * @param {number} n @param {number} digits
 */
export function signedFixed(n, digits) {
  const t = n.toFixed(digits);
  if (Number(t) === 0) return (0).toFixed(digits);
  return n > 0 ? `+${t}` : t;
}

/**
 * @param {number | null | undefined} n
 * @param {{precision?: number}} [opts]
 */
export const fmtPct = (n, opts = {}) => {
  if (n == null || isNaN(n)) return "—";
  // Default 2 decimals (the legacy behaviour every existing caller
  // sees). The mobile scoreboard's DAY CHANGE passes precision: 0
  // for an integer percent — see Header in header_sidebar.jsx.
  return signedFixed(n, opts.precision ?? 2) + "%";
};

/** The currency pairs shown to four decimals, on the Market Conditions card and its chart alike. */
export const FX_4DP = new Set(['GBPUSD=X', 'GBPCNY=X', 'USDCNY=X']);

/** @param {number | null | undefined} n */
export const fmtPrice = (n) => {
  if (n == null || isNaN(n)) return "—";
  if (n >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (n >= 10) return n.toFixed(2);
  return n.toFixed(2);
};

/**
 * Share quantity for display — at most 2 decimal places, with no forced
 * trailing zeros (5 → "5", 18.5 → "18.5", 5.125 → "5.13", 0.3333 →
 * "0.33"). Holdings can carry fractional shares (DRIP / fractional buys)
 * with long trailing decimals; this trims the noise without padding whole
 * shares to "5.00".
 * @param {number | null | undefined} n
 * @param {number} [maxDecimals]  cap on decimal places (default 2)
 */
export const fmtShares = (n, maxDecimals = 2) => {
  if (n == null || isNaN(n)) return "—";
  return String(Number(n.toFixed(maxDecimals)));
};

/**
 * Shares formatted for a SPECIFIC ticker: crypto (`-USD`) shows up to 3
 * decimals — coin balances are often small fractions (0.043 BTC) that the
 * default 2-dp cap would round to a misleading "0.04". Everything else
 * keeps 2. Trailing zeros are still stripped (1 → "1", not "1.000").
 * @param {number | null | undefined} n
 * @param {string} ticker
 */
export const fmtSharesFor = (n, ticker) => fmtShares(n, isCrypto(ticker) ? 3 : 2);

/** @param {number | null | undefined} n */
export const pctColor = (n) => {
  if (n == null || isNaN(n) || Math.abs(n) < 0.005) return "var(--chalk-dim)";
  return n >= 0 ? "var(--gain)" : "var(--loss)";
};

/**
 * A gain's percent of what was put in. With nothing left in (a strategy that has paid out more than it was given) a gain has no
 * percent: null, never 0. No gain on nothing (the cash row) is 0 %.
 * @param {number} gain @param {number} base
 * @returns {number | null}
 */
export function gainPctOf(gain, base) {
  if (base > 0) return (gain / base) * 100;
  return Math.abs(gain) >= 0.005 ? null : 0;
}

/** A gain's colour: by its percent, or by the amount's own sign where it has none (`gainPctOf`). @param {number | null | undefined} pct @param {number | null | undefined} gain */
export const gainColor = (pct, gain) => pctColor(pct == null ? gain : pct);

/** The percent in brackets after a gain, a space before it; nothing where the gain has none. @param {number | null | undefined} pct */
export const pctInBrackets = (pct) => (pct == null ? '' : ` (${fmtPct(pct)})`);

// e.g. 1m 24s / 12s / 1h 03m
/** @param {number | null | undefined} ms */
export function formatAgo(ms) {
  if (ms == null || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), rs = s % 60;
  if (m < 60) return `${m}m ${String(rs).padStart(2, "0")}s`;
  const h = Math.floor(m / 60), rm = m % 60;
  return `${h}h ${String(rm).padStart(2, "0")}m`;
}

// ── Ticker display label ─────────────────────────────────────────────────
// Display-only aliases for holdings whose Yahoo symbol is an opaque
// foreign-listing code; the UI shows the company's home-market symbol
// instead. Applied AFTER the suffix strip so every variant of the
// listing (MBG / MBG.F / MBG.SG / MBG.DE) maps to one label.
// MBG = Mercedes-Benz Group’s German listing; its home (Nasdaq
// […]) symbol is SAND.
const TICKER_DISPLAY_ALIASES = { 'MBG': 'SAND' };

/**
 * Label for a ticker in the compact surfaces — heatmap tiles, tactics-
 * board chips, Top Movers rows. Strips the Yahoo exchange suffix
 * (AIR.PA → AIR, VUKE.L → VUKE, 0700.HK → [•]) so tight rows aren't
 * cluttered by ".PA" / ".L", then maps TICKER_DISPLAY_ALIASES.
 *
 * Display-only: the real symbol stays on the data everywhere it matters
 * (React keys, click handlers, the chart modal's own header) so a tap
 * still resolves the right instrument — the modal is deliberately the
 * one place that shows the true Yahoo ticker.
 *
 * Only a trailing dot + 1–4 letters is stripped, so hyphenated symbols
 * (BF-B, BTC-USD) and ^-prefixed indices survive intact, and bare CN
 * fund codes (005827) have nothing to strip.
 */
export function displayTicker(ticker) {
  const stripped = String(ticker || '').replace(/\.[A-Za-z]{1,4}$/, '');
  return TICKER_DISPLAY_ALIASES[stripped] || stripped;
}

/**
 * "Did this row actually move?" — one threshold, shared by every
 * surface that ranks or colours a day change.
 *
 * 0.005 is the rounding boundary of the two-decimal percent the UI
 * prints: anything under it renders as "0.00%". The heatmap already
 * painted those tiles flat/neutral, but Top Movers ranked them with a
 * bare `> 0` / `< 0`, so a -0.004 % row showed up as a dark "no change"
 * tile AND as a red LOSERS entry reading "-0.00%" at the same time
 * (MSFT, 2026-08). Same number, two different verdicts.
 */
export function pctIsFlat(pct) {
  return pct == null || !isFinite(pct) || Math.abs(pct) < 0.005;
}

/**
 * Normalise a decimal field's raw input as the user types.
 *
 * Two jobs. A bare leading decimal point gets its zero, so typing
 * `.5` in a shares / price box reads back as `[•]` (the look alone:
 * `Number('.5')` is already [•]). And commas between thousands go, as
 * a figure copied from a statement carries them: `Number('[•]')` is
 * NaN, which Save read as nothing — cash typed "[•]" was saved as [•]
 * and a trade of "[•]" shares dropped ([•]-[•]-[•]). Everything else
 * is returned untouched — this runs on every keystroke, so it must
 * never fight the user mid-entry (a half-typed `[•].` or `[•].` has to
 * survive), and a comma that is not between thousands ("[•]") stays
 * for `unreadableNumber` to say.
 */
export function normalizeDecimalInput(raw) {
  const s = String(raw ?? '');
  if (/^\s*-?[1-9]\d*(,\d{3})+(\.\d*)?\s*$/.test(s)) return s.replace(/[,\s]/g, '');
  if (s.startsWith('.')) return `0${s}`;
  if (s.startsWith('-.')) return `-0${s.slice(1)}`;
  return s;
}

/** Whether a number field holds something that is no number ("4,5", "abc"): Save would read it as nothing. An empty one is not. */
export function unreadableNumber(raw) {
  const s = String(raw ?? '').trim();
  return s !== '' && !Number.isFinite(Number(s));
}
