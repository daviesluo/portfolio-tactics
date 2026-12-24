// The board's slots fed by a private module, as the public mirror carries them: this copy holds no strategies and no
// slot is fed. The real module and its records are not part of this repository; this stub keeps the names the board imports,
// each answering "none", so the board, its charts and its cards build and run without it.

/** The holdings the private module feeds: none here. */
export const BOARD_STRATEGIES = /** @type {ReadonlyArray<{ ticker: string, slot: string, name: string }>} */ ([]);

/** Whether a ticker is one of those holdings: never, here. @param {string | null | undefined} _t */
export const isBoardStrategy = (_t) => false;

/** The holdings in an answer: none. @param {any} _body @returns {any[]} */
export function boardStrategiesOf(_body) {
  return [];
}

/**
 * The board with those holdings added: the board as it is.
 * @template P
 * @param {P} portfolio @param {any[] | null | undefined} _strategies
 * @returns {P}
 */
export function withBoardStrategies(portfolio, _strategies) {
  return portfolio;
}

/** An answer with what the last one held beside it: the answer. @param {any[]} list @param {any[] | null | undefined} _last */
export function withLastKeeper(list, _last) {
  return list;
}

/**
 * The positions the tactics board draws: as they are, nothing is added here.
 * @template P
 * @param {P} positions @param {any[] | null | undefined} _strategies @param {any} _marketData
 * @returns {P}
 */
export function withKeeperMoney(positions, _strategies, _marketData) {
  return positions;
}

/**
 * The tickers the board's load preloads: the book's holdings less cash, none added here.
 * @param {Record<string, any> | null | undefined} holdings @param {any[] | null | undefined} _strategies
 * @returns {string[]}
 */
export function preloadTickers(holdings, _strategies) {
  return Object.keys(holdings || {}).filter((t) => t !== 'CASH' && !holdings?.[t]?.isCash);
}

/**
 * The holdings the Transaction history lists: all of them, as none is one of those holdings here.
 * @template H
 * @param {H} holdings
 * @returns {H}
 */
export function withoutBoardStrategies(holdings) {
  return holdings;
}

/**
 * A holding's money as its cards would show it. Never called here, as no holding is one; it reads its value as any card does.
 * @param {{ shares: number, lastPrice: number }} h @param {number} fx
 */
export function strategyMoney(h, fx) {
  return { valueUsd: Number(h.shares) * Number(h.lastPrice) * fx, deployedUsd: null, deployedPct: null };
}

/**
 * The price a holding's 1D % is measured from in the ticker modal. Never called here, as no holding is one; its previous close.
 * @param {{ prevClose?: number } | null | undefined} h @returns {number | null}
 */
export function strategyDayAnchor(h) {
  const p = Number(h?.prevClose);
  return Number.isFinite(p) && p > 0 ? p : null;
}

/** The holdings now: none, and nothing is asked of any server. @param {typeof fetch} [_fetchImpl] @returns {Promise<any[]>} */
export async function fetchBoardStrategies(_fetchImpl) {
  return [];
}
