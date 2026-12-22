// @vitest-environment jsdom
// Escape closes the newest modal alone (src/board/modals.jsx; Davies, 2026-11-23: "Transaction history里的ticker点进去后再退出应该是
// Transaction history页而不是主页"): a ticker's page over a list closes back onto the list, where every open modal used to close at once.
import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup, fireEvent, act } from '@testing-library/react';
import { Modal } from './modals.jsx';

afterEach(() => { cleanup(); });

function Two() {
  const [list, setList] = React.useState(true);
  const [page, setPage] = React.useState(true);
  return (
    <>
      {list && <Modal onClose={() => setList(false)}><div>the list</div></Modal>}
      {page && <Modal onClose={() => setPage(false)}><div>the page</div></Modal>}
    </>
  );
}

describe('Escape over stacked modals', () => {
  it('closes the newest alone, then the one under it', () => {
    const { queryByText } = render(<Two />);
    expect(queryByText('the list')).not.toBe(null);
    expect(queryByText('the page')).not.toBe(null);
    act(() => { fireEvent.keyDown(window, { key: 'Escape' }); });
    expect(queryByText('the page')).toBe(null);
    expect(queryByText('the list')).not.toBe(null);
    act(() => { fireEvent.keyDown(window, { key: 'Escape' }); });
    expect(queryByText('the list')).toBe(null);
  });
});

// The website check of 2026-12-22: a strategy's page closed by its ✕ (or by Escape) left the focus at the top of the document, so the
// keyboard started again from the first button of the page instead of the row that had opened it.
describe('the focus after a modal closes', () => {
  function List() {
    const [open, setOpen] = React.useState(false);
    const [row, setRow] = React.useState(true);
    return (
      <>
        {row && <button type="button" onClick={() => setOpen(true)}>row</button>}
        {open && <Modal onClose={() => setOpen(false)}><button type="button" onClick={() => setOpen(false)}>close</button><input aria-label="field" autoFocus /><button type="button" onClick={() => { setRow(false); setOpen(false); }}>delete</button></Modal>}
      </>
    );
  }
  const openIt = (/** @type {ReturnType<typeof render>} */ r) => { const row = r.getByText('row'); row.focus(); fireEvent.click(row); return row; };

  it('goes back to what opened it (counterfactual: the document)', () => {
    const r = render(<List />);
    const row = openIt(r);
    expect(document.activeElement).toBe(r.getByLabelText('field'));   // a field inside takes it first
    fireEvent.click(r.getByText('close'));
    expect(document.activeElement).toBe(row);
  });
  it('stays where it is when what opened it is gone', () => {
    const r = render(<List />);
    openIt(r);
    fireEvent.click(r.getByText('delete'));
    expect(document.activeElement).toBe(document.body);
  });
});
