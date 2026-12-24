// Pin test for the heatmap tile's display-label helper. The label drops
// the Yahoo exchange suffix so tight tiles aren't cluttered by ".PA" /
// ".L"; the FULL symbol still rides on tile.ticker for clicks + the
// chart-open title, so this strip must never touch anything that would
// change which instrument the click resolves.
//
// Made-up books: no weight, rank or tile here is the real book's. Every book below is a formula's smooth curve over
// tickers that do not exist (T01, T02, … from the largest down), and every size and rectangle follows from it.

import { describe, it, expect } from 'vitest';
import { displayTicker, fitTicker, heatmapItems, treemap, SIX_MIN_RATIO, STACK_MIN_RATIO, STACK_MAX_RATIO } from './heatmap.jsx';

describe('displayTicker', () => {
  it('strips the exchange suffix from foreign-listed tickers', () => {
    expect(displayTicker('AIR.PA')).toBe('AIR'); // Euronext Paris
    expect(displayTicker('VUKE.L')).toBe('VUKE');   // London
    expect(displayTicker('0700.HK')).toBe('0700');  // Hong Kong
    expect(displayTicker('HEIA.AS')).toBe('HEIA');  // Amsterdam
    expect(displayTicker('SAP.DE')).toBe('SAP');    // XETRA
  });

  it('leaves US equities, indices and bare fund codes untouched', () => {
    expect(displayTicker('NVDA')).toBe('NVDA');
    expect(displayTicker('^GSPC')).toBe('^GSPC');
    expect(displayTicker('005827')).toBe('005827'); // CN fund code
  });

  it('does not strip hyphenated symbols (no exchange dot)', () => {
    // The dot-suffix shape is what we strip — BF-B / BTC-USD use a
    // hyphen, so the part after it is NOT an exchange and must stay.
    expect(displayTicker('BF-B')).toBe('BF-B');
    expect(displayTicker('BTC-USD')).toBe('BTC-USD');
  });

  it('maps aliased foreign-listing codes to the home-market symbol (MBG → SAND)', () => {
    // Mercedes-Benz Group’s German listing — heatmap tiles show the
    // Stockholm home symbol. Applied after the suffix strip so every
    // listing variant maps; everywhere else in the app keeps MBG.
    expect(displayTicker('MBG')).toBe('SAND');
    expect(displayTicker('MBG.F')).toBe('SAND');
    expect(displayTicker('MBG.DE')).toBe('SAND');
  });
});

// displayTicker now lives in formatters.js because three surfaces label
// tickers the same way — heatmap tiles, tactics-board chips and Top
// Movers rows. The chart modal is deliberately the ONE place that keeps
// showing the true Yahoo symbol, so a tap still resolves the right
// instrument and the user can see which listing they actually hold.
describe('displayTicker — shared across heatmap / pitch / top movers', () => {
  it('maps every MBG listing variant to SAND, including .SG', () => {
    expect(displayTicker('MBG.SG')).toBe('SAND'); // Stuttgart
    expect(displayTicker('MBG.F')).toBe('SAND');  // Frankfurt
    expect(displayTicker('MBG.DE')).toBe('SAND'); // XETRA
    expect(displayTicker('MBG')).toBe('SAND');
  });

  it('is null/undefined-safe (chips render before data lands)', () => {
    expect(displayTicker(/** @type {any} */ (undefined))).toBe('');
    expect(displayTicker(/** @type {any} */ (null))).toBe('');
    expect(displayTicker('')).toBe('');
  });
});

// The 3 + 1 bug: a four-character ticker on a narrow tile kept its
// 11px, overflowed, and `word-break: break-all` wrapped it 3 + 1 — a
// lone "D" under "ABC", with the % pressed against the bottom edge.
//
// Closed-form: a glyph costs 0.64 x fontSize (0.6em advance + 0.04em
// tracking) and `.hm-ticker` eats 2px of padding per side, so a label of
// `n` characters fits one line iff  n x 0.64 x fs <= tw - 4.
describe('fitTicker — a ticker fits its tile, or breaks in the middle', () => {
  const fitsOneLine = (label, tw, fs) => label.length * 0.64 * fs <= tw - 4;

  it('shrinks a 4-char ticker until it fits the tile on one line', () => {
    // A roomy tile, 70px wide. 11px would need 4 x 0.64 x 11 = 28.2px —
    // that fits, so the old size was fine here…
    expect(fitsOneLine('ABCD', 70, fitTicker('ABCD', 70, 70).fontSize)).toBe(true);
    // …but the narrow ones are where it broke. 30px wide leaves 26px:
    // 4 x 0.64 x 11 = 28.2 > 26, so 11px cannot work and the old code
    // used it anyway.
    const tight = fitTicker('ABCD', 30, 40);
    expect(tight.fontSize).toBeLessThan(11);
    expect(fitsOneLine('ABCD', 30, tight.fontSize)).toBe(true);
  });

  it('never orphans a single character — the only break is the midpoint', () => {
    expect(fitTicker('ABCD', 40, 40).mid).toBe(2);   // AB / CD
    expect(fitTicker('EFGH', 40, 40).mid).toBe(2);   // EF / GH
    expect(fitTicker('IJKL', 40, 40).mid).toBe(2);
    expect(fitTicker('MNOP', 40, 40).mid).toBe(2);
    expect(fitTicker('QRST', 40, 40).mid).toBe(2);
    // Odd lengths lean the extra character to the TOP line, never
    // leaving one alone at the bottom.
    expect(fitTicker('ABCDE', 40, 40).mid).toBe(3);  // ABC / DE
    expect(fitTicker('AB', 40, 40).mid).toBe(1);
  });

  it('leaves a short ticker on a roomy tile at full size', () => {
    expect(fitTicker('AB', 90, 90).fontSize).toBe(11);
    expect(fitTicker('IJKL', 90, 90).fontSize).toBe(11);
  });

  it('reserves room under the ticker for the % line', () => {
    // A 22px-tall tile: (22 - 3) * 0.55 / 1.05 = 9.95 -> 9px, so the
    // ticker cannot eat the height the % needs. At 11px the two lines
    // would have been 11.55 + 3 + 10 = 24.5px inside a 22px tile.
    expect(fitTicker('AB', 90, 22).fontSize).toBe(9);
    expect(fitTicker('AB', 90, 60).fontSize).toBe(11);
  });

  it('fits a 4-char ticker on one line at EVERY width the tile shows one', () => {
    // `showTicker` renders the label from 22px up. The old sizing was
    // `max(8, min(11, floor(min(tw, th) / 3)))`, and that 8px floor is
    // the bug: below ~25px it stopped shrinking while the tile kept
    // getting narrower, so the label overflowed and `break-all` wrapped
    // it 3 + 1. Sweep the whole range rather than trusting one tile —
    // the squarify layout will not reliably hand you a 23px tile.
    const oldFs = (tw, th) => Math.max(8, Math.min(11, Math.floor(Math.min(tw, th) / 3)));
    const overflowed = [];
    for (let tw = 22; tw <= 60; tw++) {
      const fs = fitTicker('ABCD', tw, 80).fontSize;
      expect(fitsOneLine('ABCD', tw, fs)).toBe(true);
      if (!fitsOneLine('ABCD', tw, oldFs(tw, 80))) overflowed.push(tw);
    }
    // Measured, not predicted: the old sizing overflowed at 22, 23, 24
    // (the 8px floor) and again at 27, where floor(27/3) = 9 needs
    // 23.04px of a 23px line. Every one of those tiles wrapped 3 + 1.
    expect(overflowed).toEqual([22, 23, 24, 27]);
  });

  it('never goes below 7px, however small the tile', () => {
    expect(fitTicker('LONGEST', 24, 22).fontSize).toBe(7);
    expect(fitTicker('', 24, 22).fontSize).toBeGreaterThanOrEqual(7);
  });
});

describe('heatmapItems — no tile while the exchange rates are loading (review batch 5)', () => {
  // A tile's size is its share of the book: before the first market data, one GBP holding at 1:1 sizes every tile
  // wrong, so the map waits empty (its own empty state) until the rates land.
  const metrics = { positions: {
    CB: { players: [{ ticker: 'BRIT.L', marketValue: 250, dayPct: 4.17, fxMissing: true }] },
    CM: { players: [{ ticker: 'ACME', marketValue: 1440, dayPct: 0.84 }, { ticker: 'CASH', isCash: true, marketValue: 500 }] },
  } };

  it('draws nothing while pending', () => {
    expect(heatmapItems(metrics, true)).toEqual([]);
  });

  it('draws every non-cash holding, largest first, once the rates are in', () => {
    expect(heatmapItems(metrics).map((i) => [i.ticker, i.value, i.pct])).toEqual([['ACME', 1440, 0.84], ['BRIT.L', 250, 4.17]]);
  });
});

// ── The desktop map's top four on the right: one column, as the phone draws them (Davies, 2026-10-20) ──────────────
//
// Two kinds of book are drawn below, both made up: `nodes`, a list of weights written out, and `curve`, a formula's
// smooth descending weights, 1000 for the largest. Each curve was picked by a search over the formula's three numbers
// for the shape its test is about, never from a holding's size.
/** @param {number[]} values @returns {{ ticker: string, value: number }[]}  T01 the first (the largest), T02 the next */
const nodes = (values) => values.map((value, i) => ({ ticker: `T${String(i + 1).padStart(2, '0')}`, value }));
/** `n` weights from 1000 down towards `floor` × 1000, the drop bent by `power`. @param {number} n @param {number} power @param {number} floor */
const curve = (n, power, floor) => nodes(Array.from({ length: n }, (_, i) => Math.round(1000 * (floor + (1 - floor) * (1 - i / n) ** power))));

// Through the split as it stood before 2026-10-20 this one draws the shape Davies did not like on the desktop: T01/T02
// over T03/T04 on the left, and T05/T06 over T07/T08 on the right, the same 2 × 2 again (a 4 × 2 block).
const TWO_GRIDS = curve(25, 1.1, 0.02);
const DESKTOP = [530, 810];
const PHONE = [336, 610]; // a 390px-wide phone: `.heatmap` is 100% wide there and 640px tall

// The split as it was before 2026-10-20, kept here as the reference every other layout must still match.
function oldTreemap(nodes, x, y, w, h) {
  if (!nodes.length) return [];
  if (nodes.length === 1) return [{ ...nodes[0], x, y, w, h }];
  const total = nodes.reduce((s, n) => s + n.value, 0);
  let acc = 0, split = 0;
  for (let i = 0; i < nodes.length - 1; i++) {
    acc += nodes[i].value;
    split = i;
    if (acc * 2 >= total) break;
  }
  const g1 = nodes.slice(0, split + 1);
  const g2 = nodes.slice(split + 1);
  const frac = g1.reduce((s, n) => s + n.value, 0) / total;
  if (w >= h) {
    const w1 = Math.max(1, Math.round(w * frac));
    return [...oldTreemap(g1, x, y, w1, h), ...oldTreemap(g2, x + w1, y, w - w1, h)];
  }
  const h1 = Math.max(1, Math.round(h * frac));
  return [...oldTreemap(g1, x, y, w, h1), ...oldTreemap(g2, x, y + h1, w, h - h1)];
}
const rects = (tiles) => Object.fromEntries(tiles.map((t) => [t.ticker, [t.x, t.y, t.w, t.h]]));
const changed = (a, b) => Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
const RIGHT4 = ['T05', 'T06', 'T07', 'T08'];
// The map's six largest, which the 2026-11-16 rule (below) re-lays when they alone fill its top block: with 12 to 16
// holdings of these books, never with all of them.
const TOP6 = ['T01', 'T02', 'T03', 'T04', 'T05', 'T06'];

describe('treemap — a tile\'s area is its holding\'s share', () => {
  it('within the pixel rounding, on every curve below at both canvas sizes', () => {
    for (const book of [TWO_GRIDS, PLAIN_SIX, STACKED_SIX, TWO_COLUMNS, TOP_SIX, TOP_SEVEN]) {
      const total = book.reduce((s, n) => s + n.value, 0);
      for (const [w, h] of [DESKTOP, PHONE]) {
        const tiles = treemap(book, 0, 0, w, h);
        expect(tiles.map((t) => t.ticker)).toEqual(book.map((n) => n.ticker));
        expect(tiles.reduce((s, t) => s + t.w * t.h, 0)).toBe(w * h);
        for (const t of tiles) expect(Math.abs((t.w * t.h) / (w * h) / (t.value / total) - 1)).toBeLessThan(0.03);
      }
    }
  });
});

describe('treemap — a 2×2 beside a 2×2 stacks its right half into one column (2026-10-20)', () => {
  it('reproduces the old desktop shape first: T05/T06 over T07/T08, a 2×2 on the right', () => {
    const old = rects(oldTreemap(TWO_GRIDS, 0, 0, DESKTOP[0], DESKTOP[1]));
    expect(RIGHT4.map((t) => old[t])).toEqual([
      [291, 0, 123, 229], [414, 0, 116, 229],
      [291, 229, 123, 206], [414, 229, 116, 206],
    ]);
  });

  it('stacks T05, T06, T07, T08 in one column on the desktop map, as the phone does', () => {
    const now = rects(treemap(TWO_GRIDS, 0, 0, DESKTOP[0], DESKTOP[1]));
    expect(RIGHT4.map((t) => now[t])).toEqual([
      [291, 0, 239, 117],
      [291, 117, 239, 112],
      [291, 229, 239, 106],
      [291, 335, 239, 100],
    ]);
    // The column fills exactly the block the 2×2 filled: x 291..530, y 0..435.
    // Each tile as drawn (3px gap off each side) is wider than tall and no flatter than 3 : 1: 2.43 at most (T08).
    for (const t of RIGHT4) {
      const [, , w, h] = now[t];
      expect((w - 3) / (h - 3)).toBeGreaterThanOrEqual(STACK_MIN_RATIO);
      expect((w - 3) / (h - 3)).toBeLessThanOrEqual(STACK_MAX_RATIO);
    }
  });

  it('leaves every other tile of that map where it was', () => {
    const now = rects(treemap(TWO_GRIDS, 0, 0, DESKTOP[0], DESKTOP[1]));
    const old = rects(oldTreemap(TWO_GRIDS, 0, 0, DESKTOP[0], DESKTOP[1]));
    // T09 and T10: the bottom-left six stacking their first two since 2026-10-21 (below), the shape he chose then.
    expect(changed(now, old)).toEqual([...RIGHT4, 'T09', 'T10']);
  });

  it('changes nothing on the phone, which already stacks them, but the top six of 2026-11-16 (below)', () => {
    const differs = [];
    for (let n = 1; n <= TWO_GRIDS.length; n++) {
      const set = TWO_GRIDS.slice(0, n);
      const d = changed(rects(treemap(set, 0, 0, PHONE[0], PHONE[1])), rects(oldTreemap(set, 0, 0, PHONE[0], PHONE[1])));
      if (d.length) differs.push(`${n}: ${d.join(' ')}`);
    }
    expect(differs).toEqual([14, 15].map((n) => `${n}: ${TOP6.join(' ')}`));
    expect(rects(treemap(TWO_GRIDS, 0, 0, PHONE[0], PHONE[1])).T08).toEqual([185, 253, 151, 75]);
  });

  it('changes only that case across the book\'s every prefix at five canvas sizes', () => {
    const differs = [];
    for (let n = 1; n <= TWO_GRIDS.length; n++) {
      for (const [w, h] of [DESKTOP, PHONE, [530, 610], [400, 810], [300, 610]]) {
        const set = TWO_GRIDS.slice(0, n);
        const d = changed(rects(treemap(set, 0, 0, w, h)), rects(oldTreemap(set, 0, 0, w, h)));
        if (d.length) differs.push(`${n} on ${w}x${h}: ${d.join(' ')}`);
      }
    }
    // 21 to 25 holdings: the top block as above. 14 holdings: the same shape one level down, T11 to T14 a 2×2 beside
    // T07 to T10, now in one column. 24 and 25 also stack T09 over T10, the 2026-10-21 rule below. 12 to 15: the top six
    // of 2026-11-16, below.
    expect(differs).toEqual([
      `12 on 530x810: ${TOP6.join(' ')}`,
      `13 on 530x810: ${TOP6.join(' ')}`,
      `14 on 530x810: ${TOP6.join(' ')} T11 T12 T13 T14`,
      `14 on 336x610: ${TOP6.join(' ')}`,
      `15 on 336x610: ${TOP6.join(' ')}`,
      ...[21, 22, 23].map((n) => `${n} on 530x810: ${RIGHT4.join(' ')}`),
      ...[24, 25].map((n) => `${n} on 530x810: ${RIGHT4.join(' ')} T09 T10`),
    ]);
  });

  it('leaves other books alone: equal weights, a steep book, one dominant holding — all but sixteen equal tiles', () => {
    const books = [
      nodes([1, 1, 1, 1]), nodes([1, 1, 1, 1, 1, 1, 1, 1]), nodes(Array(16).fill(1)),
      nodes(Array.from({ length: 12 }, (_, i) => 100 * 0.8 ** i)),
      nodes([60, 10, 9, 8, 7, 6]),
    ];
    const differs = [];
    books.forEach((book, i) => {
      for (const [w, h] of [DESKTOP, PHONE, [530, 610], [800, 400]]) {
        const d = changed(rects(treemap(book, 0, 0, w, h)), rects(oldTreemap(book, 0, 0, w, h)));
        if (d.length) differs.push(`${i} on ${w}x${h}: ${d.join(' ')}`);
      }
    });
    // Sixteen equal holdings are the one book here with the same shape: a 4 × 4 grid is two 2×2 pairs per half,
    // and each right-hand 2×2 now stacks (T05-T08, T13-T16), at the desktop and phone sizes and the wide one alike.
    expect(differs).toEqual(['2 on 530x810', '2 on 336x610', '2 on 800x400'].map((k) => `${k}: T05 T06 T07 T08 T13 T14 T15 T16`));
  });

  it('keeps the 2×2 when stacking would flatten a tile past 3 : 1', () => {
    // Left and right are each 70 × 100, cut 60 / 40 into pairs 70 wide: both 2×2. Stacked, the right's 10 would
    // be 70 × 10 (7 : 1), so it stays put; with near-equal weights the column reads 2.7 to 2.9 : 1 and stacks.
    const flat = nodes([30, 30, 30, 10, 30, 30, 30, 10]);
    expect(treemap(flat, 0, 0, 140, 100)).toEqual(oldTreemap(flat, 0, 0, 140, 100));
    const even = nodes([26, 25, 25, 24, 26, 25, 25, 24]);
    expect(rects(treemap(even, 0, 0, 140, 100))).toMatchObject({
      T05: [70, 0, 70, 26], T06: [70, 26, 70, 25], T07: [70, 51, 70, 25], T08: [70, 76, 70, 24],
    });
    // The curve's own boundary: at h 810 the column's T08 would pass 3 : 1 from a 666px-wide canvas on, and the
    // 2×2 stays. (`.heatmap` caps at 560px, a 530px canvas, so the desktop map never gets there.)
    expect(rects(treemap(TWO_GRIDS, 0, 0, 665, 810)).T08[2]).toBe(665 - 366);
    const at666 = rects(treemap(TWO_GRIDS, 0, 0, 666, 810)), old666 = rects(oldTreemap(TWO_GRIDS, 0, 0, 666, 810));
    expect(RIGHT4.map((t) => at666[t])).toEqual(RIGHT4.map((t) => old666[t]));
  });

  it('keeps the right 2×2 when the left half is not a 2×2 as well', () => {
    // Seven tiles: the left half is three (35, 35, 30), so the right four keep the split's own 2×2.
    const book = nodes([35, 35, 30, 26, 25, 25, 24]);
    expect(treemap(book, 0, 0, 140, 100)).toEqual(oldTreemap(book, 0, 0, 140, 100));
  });
});

// ── The bottom-left six: two stacked beside one tall over a row of three, not a plain 2 × 3 (Davies, 2026-10-21) ──
//
// PLAIN_SIX draws the shape he did not like: through the 10-20 split its bottom-left six come out T09 T10 T11 over
// T12 T13 T14, a plain 2 × 3. STACKED_SIX draws the one he prefers from the same split: T09 over T10 beside a tall T11,
// then T12 T13 T14 in a row.
const PLAIN_SIX = curve(20, 2.6, 0.36);
const STACKED_SIX = curve(27, 1.6, 0.1);
const SIX = ['T09', 'T10', 'T11', 'T12', 'T13', 'T14'];

// The split as it stood from 2026-10-20 (its right-hand 2×2 stacking included), the reference for this change.
function oct20Treemap(ns, x, y, w, h, column = false) {
  if (!ns.length) return [];
  if (ns.length === 1) return [{ ...ns[0], x, y, w, h }];
  const halve = (list) => {
    const total = list.reduce((s, n) => s + n.value, 0);
    let acc = 0, split = 0;
    for (let i = 0; i < list.length - 1; i++) {
      acc += list[i].value;
      split = i;
      if (acc * 2 >= total) break;
    }
    const a = list.slice(0, split + 1);
    return { g1: a, g2: list.slice(split + 1), frac: a.reduce((s, n) => s + n.value, 0) / total };
  };
  const twoByTwo = (list, w0, h0) => {
    if (list.length !== 4 || w0 >= h0) return false;
    const { g1, frac } = halve(list);
    if (g1.length !== 2) return false;
    const h1 = Math.max(1, Math.round(h0 * frac));
    return w0 >= h1 && w0 >= h0 - h1;
  };
  const { g1, g2, frac } = halve(ns);
  if (w >= h && !column) {
    const w1 = Math.max(1, Math.round(w * frac));
    const total = g2.reduce((s, n) => s + n.value, 0);
    const stack = twoByTwo(g1, w1, h) && twoByTwo(g2, w - w1, h)
      && g2.every((n) => { const r = (w - w1) / ((h * n.value) / total); return r >= 1 && r <= 3; });
    return [...oct20Treemap(g1, x, y, w1, h), ...oct20Treemap(g2, x + w1, y, w - w1, h, stack)];
  }
  const h1 = Math.max(1, Math.round(h * frac));
  return [...oct20Treemap(g1, x, y, w, h1, column), ...oct20Treemap(g2, x, y + h1, w, h - h1, column)];
}

describe('treemap — the bottom-left six stack their first two beside the third (2026-10-21)', () => {
  /** The six in the shape he prefers: first over second, beside a third as tall as both, over three in a row. */
  const preferredShape = (r) => {
    const [a, b, c, d, e, f] = SIX.map((t) => r[t]);
    return a[0] === b[0] && a[2] === b[2] && b[1] === a[1] + a[3] && c[0] === a[0] + a[2] && c[1] === a[1]
      && c[3] === a[3] + b[3] && d[1] === e[1] && e[1] === f[1] && d[1] === c[1] + c[3] && a[2] >= a[3] && b[2] >= b[3];
  };

  it('reproduces his plain 2 × 3 under the split as it stood, and his preferred shape on the other day', () => {
    const plain = rects(oct20Treemap(PLAIN_SIX, 0, 0, DESKTOP[0], DESKTOP[1]));
    expect(SIX.map((t) => plain[t])).toEqual([
      [0, 446, 104, 197], [104, 446, 97, 197], [201, 446, 92, 197],
      [0, 643, 102, 167], [102, 643, 98, 167], [200, 643, 93, 167],
    ]);
    expect(preferredShape(plain)).toBe(false);
    const preferred = rects(oct20Treemap(STACKED_SIX, 0, 0, DESKTOP[0], DESKTOP[1]));
    expect(preferredShape(preferred)).toBe(true);
    expect(preferred.T09).toEqual([0, 427, 190, 111]);
  });

  it('draws the plain day as the preferred one: T09 over T10 beside a tall T11, T12 T13 T14 below', () => {
    const now = rects(treemap(PLAIN_SIX, 0, 0, DESKTOP[0], DESKTOP[1]));
    expect(SIX.map((t) => now[t])).toEqual([
      [0, 446, 201, 102], [0, 548, 201, 95], [201, 446, 92, 197],
      [0, 643, 102, 167], [102, 643, 98, 167], [200, 643, 93, 167],
    ]);
    expect(preferredShape(now)).toBe(true);
    // As drawn (3px gap), T09 198 × 99 and T10 198 × 92: about 2 : 1, inside the stack bounds.
    for (const t of ['T09', 'T10']) {
      const [, , w, h] = now[t];
      expect((w - 3) / (h - 3)).toBeGreaterThanOrEqual(STACK_MIN_RATIO);
      expect((w - 3) / (h - 3)).toBeLessThanOrEqual(STACK_MAX_RATIO);
    }
  });

  it('moves nothing else on either day: only T09 and T10 on the plain one, nothing on the preferred one', () => {
    expect(changed(rects(treemap(PLAIN_SIX, 0, 0, DESKTOP[0], DESKTOP[1])), rects(oct20Treemap(PLAIN_SIX, 0, 0, DESKTOP[0], DESKTOP[1]))))
      .toEqual(['T09', 'T10']);
    expect(treemap(STACKED_SIX, 0, 0, DESKTOP[0], DESKTOP[1])).toEqual(oct20Treemap(STACKED_SIX, 0, 0, DESKTOP[0], DESKTOP[1]));
  });

  const CURVES = [['TWO_GRIDS', TWO_GRIDS], ['PLAIN_SIX', PLAIN_SIX], ['STACKED_SIX', STACKED_SIX]];

  it('changes nothing on the phone, whose six already stack, but the top six of 2026-11-16 (below)', () => {
    const differs = [];
    for (const [name, b] of /** @type {[string, any[]][]} */ (CURVES)) {
      for (let n = 1; n <= b.length; n++) {
        const set = b.slice(0, n);
        const d = changed(rects(treemap(set, 0, 0, PHONE[0], PHONE[1])), rects(oct20Treemap(set, 0, 0, PHONE[0], PHONE[1])));
        if (d.length) differs.push(`${name} ${n}: ${d.join(' ')}`);
      }
    }
    expect(differs).toEqual([
      ...[14, 15].map((n) => `TWO_GRIDS ${n}: ${TOP6.join(' ')}`),
      ...[15, 16].map((n) => `PLAIN_SIX ${n}: ${TOP6.join(' ')}`),
      ...[14, 15, 16].map((n) => `STACKED_SIX ${n}: ${TOP6.join(' ')}`),
    ]);
  });

  it('changes only that six across three books\' every prefix at five canvas sizes', () => {
    const differs = [];
    for (const [name, b] of /** @type {[string, any[]][]} */ (CURVES)) {
      for (let n = 1; n <= b.length; n++) {
        for (const [w, h] of [DESKTOP, PHONE, [530, 610], [400, 810], [300, 610]]) {
          const set = b.slice(0, n);
          const d = changed(rects(treemap(set, 0, 0, w, h)), rects(oct20Treemap(set, 0, 0, w, h)));
          if (d.length) differs.push(`${name} ${n} on ${w}x${h}: ${d.join(' ')}`);
        }
      }
    }
    // TWO_GRIDS' own bottom-left six are the same plain 2 × 3 with 24 and 25 holdings, and stack too. STACKED_SIX's 27
    // already stack on the desktop, as on the day he liked; with 23 of them the six come out plain and stack, and on
    // the squarer canvas so do they with 26 and 27, and the six from T08 with 22. And with 12 to 16 holdings, each
    // book's top six alone: the 2026-11-16 rule below.
    const top6 = (name, at) => at.map((k) => `${name} ${k}: ${TOP6.join(' ')}`);
    expect(differs).toEqual([
      ...top6('TWO_GRIDS', ['12 on 530x810', '13 on 530x810', '14 on 530x810', '14 on 336x610', '15 on 336x610']),
      ...[24, 25].map((n) => `TWO_GRIDS ${n} on 530x810: T09 T10`),
      ...top6('PLAIN_SIX', ['14 on 530x810', '15 on 530x810', '15 on 336x610', '16 on 336x610']),
      'PLAIN_SIX 20 on 530x810: T09 T10',
      ...top6('STACKED_SIX', ['13 on 530x810', '14 on 530x810', '14 on 336x610', '15 on 530x810', '15 on 336x610', '16 on 336x610']),
      'STACKED_SIX 22 on 530x610: T08 T09',
      'STACKED_SIX 23 on 530x810: T09 T10',
      ...[26, 27].map((n) => `STACKED_SIX ${n} on 530x610: T09 T10`),
    ]);
  });

  it('leaves the synthetic books alone', () => {
    const books = [
      nodes([1, 1, 1, 1]), nodes([1, 1, 1, 1, 1, 1]), nodes([1, 1, 1, 1, 1, 1, 1, 1]), nodes(Array(16).fill(1)),
      nodes(Array.from({ length: 12 }, (_, i) => 100 * 0.8 ** i)), nodes([60, 10, 9, 8, 7, 6]),
    ];
    for (const b of books) {
      for (const [w, h] of [DESKTOP, PHONE, [530, 610], [800, 400]]) expect(treemap(b, 0, 0, w, h)).toEqual(oct20Treemap(b, 0, 0, w, h));
    }
  });

  it('keeps the plain 2 × 3 when stacking would flatten a tile past 3 : 1', () => {
    // A 90 × 100 six on the left of a 174 × 100 book: 40 21 20 over 20 19 19, each three a row. Stacked, the 21
    // would be 68 × 20 (3.4 : 1), so the six stay plain; with 30 26 25 on top the pair reads about 2 : 1 and stacks.
    const flat = nodes([40, 21, 20, 20, 19, 19, 19, 19, 19, 19, 19, 19, 15]);
    expect(treemap(flat, 0, 0, 174, 100)).toEqual(oct20Treemap(flat, 0, 0, 174, 100));
    const even = nodes([30, 26, 25, 20, 19, 19, 19, 19, 19, 19, 19, 19, 15]);
    const now = rects(treemap(even, 0, 0, 174, 100)), was = rects(oct20Treemap(even, 0, 0, 174, 100));
    expect(changed(now, was)).toEqual(['T01', 'T02']);
    expect(now.T02[0]).toBe(now.T01[0]);
    expect(now.T02[1]).toBe(now.T01[1] + now.T01[3]);
  });

  it('keeps the six as the split lays them when no side-by-side cut puts them on the left', () => {
    const six = PLAIN_SIX.filter((n) => SIX.includes(n.ticker));
    expect(treemap(six, 0, 0, 300, 370)).toEqual(oct20Treemap(six, 0, 0, 300, 370));
  });
});

// ── The map's top six: a 2 × 2 beside a column of two, not a plain 2 × 3 (Davies, 2026-11-16) ──────────────────────
//
// "上面6个都是2*3太单调了": on his phone the six largest filled the map's top block as two columns of three. He prefers
// the shape of another day, a 2 × 2 beside a column. TWO_COLUMNS draws the plain one through the split as it stood: T01
// T02 T03 in the left column, T04 T05 T06 in the right.
const TWO_COLUMNS = curve(18, 1, 0.06);

describe('treemap — the top six as a 2 × 2 beside a column of two (2026-11-16)', () => {
  it('reproduces his two columns of three under the split as it stood', () => {
    const was = rects(oct20Treemap(TWO_COLUMNS, 0, 0, PHONE[0], PHONE[1]));
    expect(TOP6.map((t) => was[t])).toEqual([
      [0, 0, 183, 112], [0, 112, 183, 106], [0, 218, 183, 100],
      [183, 0, 153, 113], [183, 113, 153, 106], [183, 219, 153, 99],
    ]);
  });

  it('drew T01 T02 over T03 T04 beside T05 over T06 until 2026-11-18, now the nested shape of that day (below)', () => {
    // The 2026-11-16 layout, which he then found as plain as the grid it replaced; superseded by `sixAsTwoBesideFour`.
    // Now: T01 over T02 on the left, T03 over T04 as wide tiles on the right, T05 beside T06 beneath them.
    const now = rects(treemap(TWO_COLUMNS, 0, 0, PHONE[0], PHONE[1]));
    expect(TOP6.map((t) => now[t])).toEqual([
      [0, 0, 125, 163], [0, 163, 125, 155], [125, 0, 211, 87],
      [125, 87, 211, 82], [125, 169, 109, 149], [234, 169, 102, 149],
    ]);
    // The block is the one the grid filled: x 0..336, y 0..318. No skinny strip, nothing flatter than 3 : 1.
    for (const t of TOP6) {
      const [, , w, h] = now[t];
      expect(w / h).toBeGreaterThanOrEqual(SIX_MIN_RATIO);
      expect(w / h).toBeLessThanOrEqual(STACK_MAX_RATIO);
    }
  });

  it('moves nothing else on that map, and nothing of it on the desktop', () => {
    const at = (fn, w, h) => rects(fn(TWO_COLUMNS, 0, 0, w, h));
    expect(changed(at(treemap, PHONE[0], PHONE[1]), at(oct20Treemap, PHONE[0], PHONE[1]))).toEqual(TOP6);
    expect(changed(at(treemap, DESKTOP[0], DESKTOP[1]), at(oct20Treemap, DESKTOP[0], DESKTOP[1]))).toEqual([]);
  });

  it('keeps the grid when both shapes would pass a bound, and falls back to the 2 × 2 beside a column when only the nested one would', () => {
    // 50 30 25 25 25 25 in 110 × 110: two columns of three. Nested, the last two would be 30 × 55 (0.55 less a rounding);
    // as a 2 × 2 beside a column, the 30 33 × 68 or so (0.48): the grid stays. At 120 × 110 the nested shape fits.
    const six = nodes([50, 30, 25, 25, 25, 25]);
    expect(treemap(six, 0, 0, 110, 110)).toEqual(oct20Treemap(six, 0, 0, 110, 110));
    const nested = rects(treemap(six, 0, 0, 120, 110));
    expect(Object.values(nested)).toEqual([[0, 0, 53, 69], [0, 69, 53, 41], [53, 0, 67, 28], [53, 28, 67, 27], [53, 55, 34, 55], [87, 55, 33, 55]]);
    // 30 30 25 25 25 25 in 140 × 110: nested, the third and fourth would be 87 × 28 (3.1), flatter than 3 : 1, so the
    // 2026-11-16 shape is drawn instead: the first four a 2 × 2, the last two stacked beside them.
    const even = nodes([30, 30, 25, 25, 25, 25]);
    expect(Object.values(rects(treemap(even, 0, 0, 140, 110)))).toEqual([[0, 0, 48, 60], [48, 0, 48, 60], [0, 60, 48, 50], [48, 60, 48, 50], [96, 0, 44, 55], [96, 55, 44, 55]]);
  });

  it('touches only the map\'s top-left block: the same six anywhere else keep their grid', () => {
    const six = nodes([50, 30, 25, 25, 25, 25]);
    expect(treemap(six, 10, 0, 140, 110)).toEqual(oct20Treemap(six, 10, 0, 140, 110));
    expect(treemap(six, 0, 40, 140, 110)).toEqual(oct20Treemap(six, 0, 40, 140, 110));
  });
});

// ── The map's top six, nested: two stacked beside two wide over a pair (Davies, 2026-11-18) ──────────────────────────
//
// "相比图一上半部分我更喜欢图二那种排列，不然上面光是2*3太无聊了": on his phone the 2026-11-16 rule above drew the six largest as two
// over two beside one over one, which reads as a plain 2 × 3; he prefers the nested shape of another day, a column of
// wide tiles beside two stacked over a pair. TOP_SIX's six largest come out both ways, by the rule of either date.
const TOP_SIX = curve(25, 2.5, 0.1);
// The rule of 2026-11-16 alone (the top six as a 2 × 2 beside a column, else the split): what he saw that day.
function nov16Treemap(ns, x, y, w, h) {
  const total = ns.reduce((s, n) => s + n.value, 0);
  const fw = Math.max(1, Math.round((w * ns.slice(0, 4).reduce((s, n) => s + n.value, 0)) / total));
  return [...oct20Treemap(ns.slice(0, 4), x, y, fw, h), ...oct20Treemap(ns.slice(4), x + fw, y, w - fw, h, true)];
}

describe('treemap — the top six nested, not a 2 × 2 beside a column (2026-11-18)', () => {
  it('reproduces his 2 × 2 beside a column under the rule of 2026-11-16', () => {
    // The split cuts the top block 336 × 312 off the phone's canvas, and the six as two columns of three in it.
    const all = rects(treemap(TOP_SIX, 0, 0, PHONE[0], PHONE[1]));
    const block = Object.values(all).filter(([x, y]) => y < 312 && x < 336).length;
    expect(block).toBe(6);
    const was = rects(nov16Treemap(TOP_SIX.slice(0, 6), 0, 0, 336, 312));
    expect(TOP6.map((t) => was[t])).toEqual([
      [0, 0, 128, 171], [128, 0, 117, 171], [0, 171, 128, 141],
      [128, 171, 117, 141], [245, 0, 91, 164], [245, 164, 91, 148],
    ]);
    // Its rows line up across the block (T01 T02 T05 over T03 T04 T06): the plain 2 × 3.
    expect(Math.abs(was.T01[3] - was.T05[3])).toBeLessThan(10);
  });

  it('draws T01 over T02 beside T03 over T04 as wide tiles over T05 | T06', () => {
    const now = rects(treemap(TOP_SIX, 0, 0, PHONE[0], PHONE[1]));
    expect(TOP6.map((t) => now[t])).toEqual([
      [0, 0, 134, 163], [0, 163, 134, 149], [134, 0, 202, 90],
      [134, 90, 202, 82], [134, 172, 106, 140], [240, 172, 96, 140],
    ]);
    for (const t of TOP6) {
      const [, , w, h] = now[t];
      expect(w / h).toBeGreaterThanOrEqual(SIX_MIN_RATIO);
      expect(w / h).toBeLessThanOrEqual(STACK_MAX_RATIO);
    }
  });

  it('moves nothing else on that map, and nothing of it on the desktop', () => {
    const at = (fn, w, h) => rects(fn(TOP_SIX, 0, 0, w, h));
    expect(changed(at(treemap, PHONE[0], PHONE[1]), at(oct20Treemap, PHONE[0], PHONE[1]))).toEqual(TOP6);
    expect(changed(at(treemap, DESKTOP[0], DESKTOP[1]), at(oct20Treemap, DESKTOP[0], DESKTOP[1]))).toEqual([]);
    // The desktop's six: the split's own.
    expect(TOP6.map((t) => at(treemap, DESKTOP[0], DESKTOP[1])[t])).toEqual([
      [0, 0, 158, 289], [158, 0, 145, 289], [0, 289, 303, 125], [303, 0, 227, 152], [303, 152, 227, 138], [303, 290, 227, 124],
    ]);
  });
});

// The other day's shape, the one he prefers, stays as it was: a book whose top block holds seven (T01 T02 T03 in a
// column of wide tiles beside T04 over T05 over T06 | T07), so neither six-tile rule touches it.
const TOP_SEVEN = curve(23, 2.9, 0.26);

describe('treemap — the nested top block he liked on 2026-11-18 lays out as before', () => {
  it('keeps T01 T02 T03 beside T04 over T05 over T06 | T07, the split\'s own on the phone', () => {
    const now = rects(treemap(TOP_SEVEN, 0, 0, PHONE[0], PHONE[1]));
    expect(changed(now, rects(oct20Treemap(TOP_SEVEN, 0, 0, PHONE[0], PHONE[1])))).toEqual([]);
    const [t1, t2, t3, t4, t5, t6, t7] = [...TOP6, 'T07'].map((t) => now[t]);
    // T01, T02, T03 one column at the left edge; T04 over T05, one width, to its right; T06 beside T07 below them.
    expect([t1[0], t2[0], t3[0]]).toEqual([0, 0, 0]);
    expect(t2[2]).toBe(t1[2]);
    expect(t3[2]).toBe(t1[2]);
    expect(t4[0]).toBe(t1[2]);
    expect([t5[0], t5[2]]).toEqual([t4[0], t4[2]]);
    expect(t6[1]).toBe(t7[1]);
    expect(t6[1]).toBe(t5[1] + t5[3]);
    expect(t7[0]).toBe(t6[0] + t6[2]);
  });
});
