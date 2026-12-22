// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildHoldingsRows, sortHoldingsRows, HoldingsListModal, COMPANY_NAMES } from './holdings_list.jsx';
import { buildSectorGroups, sortSectorGroups } from './sectors_list.jsx';

// metrics-shaped fixture: two positions, three holdings + cash.
const METRICS = {
  marketValue: 10000,
  positions: {
    CM: {
      label: 'CM', players: [
        { ticker: 'NVDA', shares: 50, cost: 100, fx: 1, marketValue: 6000, dayChange: 300, dayPct: 5.0 },
        { ticker: 'KO', shares: 20, cost: 150, fx: 1, marketValue: 2000, dayChange: -40, dayPct: -2.0 },
      ],
    },
    GK: {
      label: 'GK', players: [
        { ticker: 'CASH', isCash: true, shares: 1, cost: 0, fx: 1, marketValue: 1000, dayChange: 0, dayPct: 0 },
      ],
    },
    LW: {
      label: 'LW', players: [
        { ticker: 'MSTR', shares: 10, cost: 120, fx: 1, marketValue: 1000, dayChange: 50, dayPct: 5.26 },
      ],
    },
  },
};

describe('buildHoldingsRows', () => {
  it('flattens players, excludes cash, computes exposure / cost / unrl', () => {
    const rows = buildHoldingsRows(METRICS, { NVDA: 'NVIDIA Corporation' });
    expect(rows.map(r => r.ticker).sort()).toEqual(['KO', 'MSTR', 'NVDA']); // no CASH
    const nvda = /** @type {any} */ (rows.find(r => r.ticker === 'NVDA'));
    expect(nvda.exposure).toBeCloseTo(60, 4);      // 6000 / 10000
    expect(nvda.costBasis).toBeCloseTo(5000, 4);   // 50 * 100 * 1
    expect(nvda.unrlGL).toBeCloseTo(1000, 4);      // 6000 - 5000
    expect(nvda.unrlPct).toBeCloseTo(20, 4);       // 1000 / 5000
    expect(nvda.name).toBe('NVIDIA Corporation');
    expect(/** @type {any} */ (rows.find(r => r.ticker === 'KO')).name).toBe('--'); // not in the map
  });

  it('handles empty / missing metrics', () => {
    expect(buildHoldingsRows(null)).toEqual([]);
    expect(buildHoldingsRows({})).toEqual([]);
    expect(buildHoldingsRows({ marketValue: 0, positions: {} })).toEqual([]);
  });
});

describe('sortHoldingsRows', () => {
  const rows = buildHoldingsRows(METRICS);
  it('sorts numerically desc / asc', () => {
    expect(sortHoldingsRows(rows, 'exposure', 'desc').map(r => r.ticker)).toEqual(['NVDA', 'KO', 'MSTR']);
    expect(sortHoldingsRows(rows, 'exposure', 'asc').map(r => r.ticker)).toEqual(['MSTR', 'KO', 'NVDA']);
    expect(sortHoldingsRows(rows, 'dayChange', 'desc')[0].ticker).toBe('NVDA');
    expect(sortHoldingsRows(rows, 'dayChange', 'asc')[0].ticker).toBe('KO');
  });
  it('sorts text lexically', () => {
    expect(sortHoldingsRows(rows, 'ticker', 'asc').map(r => r.ticker)).toEqual(['KO', 'MSTR', 'NVDA']);
  });
  it('does not mutate the input', () => {
    const before = rows.map(r => r.ticker);
    sortHoldingsRows(rows, 'exposure', 'asc');
    expect(rows.map(r => r.ticker)).toEqual(before);
  });
});

describe('HoldingsListModal', () => {
  beforeEach(() => cleanup());

  it('renders rows sorted by exposure desc by default + clicking a ticker fires onTickerClick', async () => {
    const user = userEvent.setup();
    const onTickerClick = vi.fn();
    render(<HoldingsListModal metrics={METRICS} hideValues={false} onTickerClick={onTickerClick} onClose={vi.fn()} />);
    const firstRow = screen.getAllByRole('row').slice(1)[0];
    expect(within(firstRow).getByText('NVDA')).toBeInTheDocument(); // exposure desc default
    await user.click(screen.getByText('NVDA')); // clicking the symbol → onTickerClick
    expect(onTickerClick).toHaveBeenCalledWith('NVDA');
  });

  it('clicking a column header re-sorts', async () => {
    const user = userEvent.setup();
    render(<HoldingsListModal metrics={METRICS} hideValues={false} onTickerClick={vi.fn()} onClose={vi.fn()} />);
    // Click "Day Change" → desc → NVDA (+300) first.
    await user.click(screen.getByText(/Day Change/));
    let first = screen.getAllByRole('row').slice(1)[0];
    expect(within(first).getByText('NVDA')).toBeInTheDocument();
    // Click again → asc → KO (-[•]) first.
    await user.click(screen.getByText(/Day Change/));
    first = screen.getAllByRole('row').slice(1)[0];
    expect(within(first).getByText('KO')).toBeInTheDocument();
  });

  it('copy button writes the TSV (header + every row, current sort) to the clipboard', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<HoldingsListModal metrics={METRICS} hideValues={false} onTickerClick={vi.fn()} onClose={vi.fn()} />);
    await user.click(screen.getByLabelText('Copy table including header'));
    expect(writeText).toHaveBeenCalledTimes(1);
    const tsv = /** @type {string} */ (writeText.mock.calls[0][0]);
    expect(tsv.split('\n')[0].split('\t')).toEqual([
      'Symbol', 'Name', 'Exposure', 'Cost Basis', 'Market Value',
      'Day Change', 'Day Change %', 'Unrealized G/L', 'Unrealized G/L %',
    ]);
    // All three holdings present (cash excluded), default exposure-desc order.
    const firstCells = tsv.split('\n').slice(1).map(l => l.split('\t')[0]);
    expect(firstCells).toEqual(['NVDA', 'KO', 'MSTR']);
  });

  it('download button emits a holdings-*.xlsx blob and clicks the anchor', async () => {
    const user = userEvent.setup();
    /** @type {Blob[]} */
    const blobs = [];
    /** @type {string[]} */
    const downloads = [];
    // jsdom ships no object-URL implementation — stub both (cast at the
    // assignment since the lib.dom signature is wider than our Blob arg).
    const createURL = vi.fn((/** @type {Blob} */ b) => { blobs.push(b); return 'blob:mock'; });
    URL.createObjectURL = /** @type {any} */ (createURL);
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      downloads.push(/** @type {any} */ (this).download);
    });
    render(<HoldingsListModal metrics={METRICS} hideValues={false} onTickerClick={vi.fn()} onClose={vi.fn()} />);
    await user.click(screen.getByLabelText('Download as Excel'));
    expect(blobs).toHaveLength(1);
    expect(blobs[0]).toBeInstanceOf(Blob);
    expect(blobs[0].type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(downloads[0]).toMatch(/^holdings-\d{4}-\d{2}-\d{2}\.xlsx$/);
    clickSpy.mockRestore();
  });
});

// The site is English-only. A Chinese fund's own name (005827 shipped as
// its Chinese title) showed up in the holding list and the chart modal.
describe('COMPANY_NAMES', () => {
  // The map itself lives in the `data` function since 2026-11-09 (its English-only pin is there, company_names.test.ts):
  // the bundle carried every holding the book ever had to every visitor. The page holds what the `load` answer sent.
  it('starts empty and holds what the load answer sent, replaced whole by the next', async () => {
    const { setCompanyNames } = await import('./company_names.js');
    expect(COMPANY_NAMES).toEqual({});
    setCompanyNames({ NVDA: 'NVIDIA Corporation', BAD: 7 });
    expect(COMPANY_NAMES).toEqual({ NVDA: 'NVIDIA Corporation' });
    expect(buildHoldingsRows(METRICS).find((r) => r.ticker === 'NVDA')?.name).toBe('NVIDIA Corporation');
    setCompanyNames({ ACME: 'Acme' });
    expect(COMPANY_NAMES).toEqual({ ACME: 'Acme' });
    setCompanyNames(null);
    expect(COMPANY_NAMES).toEqual({});
  });
});

describe('HoldingsListModal — waits for the exchange rates (review batch 5)', () => {
  // Before the first market data a holding in another currency is valued at 1:1, and the book's total with it: every
  // dollar figure and every share of the book waits with a dash, and nothing exports, until the rates are in.
  beforeEach(() => cleanup());

  it('dashes the dollars and the shares, keeps the holdings own percentages, and does not export', () => {
    render(<HoldingsListModal metrics={METRICS} hideValues={false} onTickerClick={vi.fn()} onClose={vi.fn()} fxPending />);
    const nvda = screen.getAllByRole('row').slice(1).find((r) => within(r).queryByText('NVDA'));
    const cells = within(/** @type {HTMLElement} */ (nvda)).getAllByRole('cell').slice(1).map((c) => c.textContent);
    expect(cells).toEqual(['—', '—', '—', '—+5.00%', '—+20.00%']);
    expect(document.body.textContent).not.toContain('$6,000');
    expect(screen.getByLabelText('Copy table including header')).toBeDisabled();
  });
});

// [•]-[•]-[•] the site check. A strategy that has paid out more than it was given has a negative cost: its gain has no percent, and
// the lists wrote it in grey with "[•]%". Its row's name read "--". Made-up money: $-[•] of cost, $[•] of value, a gain of $[•].
describe('a strategy with more taken out than put in', () => {
  const m = { marketValue: 1080, positions: {
    LB: { label: 'LB', players: [{ ticker: 'a private slot', strategy: true, shares: 100, cost: -0.2, fx: 1, marketValue: 80, dayChange: 0, dayPct: 0 }] },
    CM: { label: 'CM', players: [{ ticker: 'KO', shares: 10, cost: 110, fx: 1, marketValue: 1000, dayChange: 0, dayPct: 0 }] },
  } };
  it('its gain has no percent, its name is the strategy\'s, and it sorts last by percent either way', () => {
    const rows = buildHoldingsRows(/** @type {any} */ (m), {});
    const b = /** @type {any} */ (rows.find((r) => r.ticker === 'a private slot'));
    expect([b.unrlGL, b.unrlPct, b.name]).toEqual([100, null, 'a private slot']);
    expect(sortHoldingsRows(rows, 'unrlPct', 'asc').map((r) => r.ticker)).toEqual(['KO', 'a private slot']);
    expect(sortHoldingsRows(rows, 'unrlPct', 'desc').map((r) => r.ticker)).toEqual(['KO', 'a private slot']);
    const g = buildSectorGroups(/** @type {any} */ (m), {});
    expect(g.map((x) => [x.key, x.agg.unrlPct == null, x.rows[0].name])).toContainEqual(['LB', true, 'a private slot']);
    expect(sortSectorGroups(g, 'unrlPct', 'asc').map((x) => x.key)).toEqual(['CM', 'LB']);
  });
  it('the list draws it in the gain\'s colour with a dash for its percent', () => {
    render(<HoldingsListModal metrics={/** @type {any} */ (m)} hideValues={false} onClose={() => {}} onTickerClick={() => {}} />);
    const cells = [...(screen.getByText('a private slot').closest('tr')?.querySelectorAll('td') ?? [])];
    const last = /** @type {HTMLElement} */ (cells[cells.length - 1]);
    expect(last.style.color).toBe('var(--gain)');
    expect(last.textContent).toMatch(/\+\$100(\.00)?—$/);
  });
});
