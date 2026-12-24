// @vitest-environment jsdom
// The iPhone widget's setup page (widget_setup.jsx): the script it copies is the committed file, the key is shown once and
// kept nowhere, and a new one or the end of one is asked before it is done.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setAppToken } from '../app/auth.js';
import { SB_URL } from '../app/supabase_config.js';
import { WidgetSetupModal } from './widget_setup.jsx';

const KEY = `dpw_${'k'.repeat(43)}`;
const SCRIPT = fs.readFileSync(path.join(import.meta.dirname, 'phone_widget.js'), 'utf8');

/** @type {Array<{ url: string, method: string, headers: any }>} */
let calls;
/** @type {{ active: boolean, createdAt: string | null }} */
let server;
let down = false;

beforeEach(() => {
  calls = [];
  server = { active: false, createdAt: null };
  down = false;
  setAppToken('a.b');
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers });
    if (down) return new Response(null, { status: 503 });
    const action = new URL(String(url)).searchParams.get('action');
    if (action === 'key-new') { server = { active: true, createdAt: '2026-12-24T10:00:00Z' }; return Response.json({ key: KEY, createdAt: server.createdAt }); }
    if (action === 'key-revoke') server = { active: false, createdAt: null };
    return Response.json(server);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setAppToken(''); });

const copied = () => navigator.clipboard.readText();
const button = (/** @type {string} */ name) => screen.getByRole('button', { name });

describe('the iPhone widget\'s setup', () => {
  it('names the four steps in order, with the App Store and the script\'s own text to copy', async () => {
    const user = userEvent.setup();
    render(<WidgetSetupModal onClose={() => {}} />);
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Install Scriptable', 'Add the script', 'Add the key', 'Put it on the Home Screen']);
    expect(screen.getByRole('link', { name: 'App Store' })).toHaveAttribute('href', 'https://apps.apple.com/app/scriptable/id1405459188');
    await user.click(button('Copy script'));
    expect(await copied()).toBe(SCRIPT);
    expect(button('Copied')).toBeInTheDocument();
  });

  it('makes a key with the admin\'s token, shows it once, copies it, and keeps it nowhere', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<WidgetSetupModal onClose={() => {}} />);
    await waitFor(() => expect(button('Make key')).toBeEnabled());
    await user.click(button('Make key'));
    expect(await screen.findByTestId('widget-key')).toHaveTextContent(KEY);
    await user.click(button('Copy key'));
    expect(await copied()).toBe(KEY);
    expect(calls.map((c) => [c.method, c.url])).toEqual([['GET', `${SB_URL}/functions/v1/widget?action=key-status`], ['POST', `${SB_URL}/functions/v1/widget?action=key-new`]]);
    for (const c of calls) expect(c.headers['X-App-Token']).toBe('a.b');
    for (const store of [localStorage, sessionStorage]) expect(JSON.stringify({ ...store })).not.toContain(KEY);
    // Opened again, it says that a key works and not what it is.
    unmount();
    render(<WidgetSetupModal onClose={() => {}} />);
    expect(await screen.findByText('A key has been in use since 24 Dec 2026.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(KEY);
  });

  it('asks before a new key ends the one in use, and before the key is revoked', async () => {
    server = { active: true, createdAt: '2026-12-20T10:00:00Z' };
    const user = userEvent.setup();
    render(<WidgetSetupModal onClose={() => {}} />);
    await user.click(await screen.findByRole('button', { name: 'Make a new key' }));
    await user.click(button('Cancel'));
    expect(calls).toHaveLength(1);
    await user.click(button('Revoke key'));
    const dialog = screen.getByText('Revoke the key?').closest('.modal');
    await user.click(within(/** @type {HTMLElement} */ (dialog)).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(button('Make key')).toBeEnabled());
    expect(calls[1]).toMatchObject({ method: 'POST', url: `${SB_URL}/functions/v1/widget?action=key-revoke` });
    expect(screen.queryByRole('button', { name: 'Revoke key' })).toBeNull();
  });

  it('says so when the key could not be read or made, and asks first since one may be in use', async () => {
    down = true;
    const user = userEvent.setup();
    render(<WidgetSetupModal onClose={() => {}} />);
    expect(await screen.findByText('The key could not be checked.')).toBeInTheDocument();
    await user.click(button('Make key'));
    const dialog = screen.getByText('Make a new key?').closest('.modal');
    await user.click(within(/** @type {HTMLElement} */ (dialog)).getByRole('button', { name: 'Make key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The key was not made. Try again.');
    expect(screen.queryByTestId('widget-key')).toBeNull();
  });
});
