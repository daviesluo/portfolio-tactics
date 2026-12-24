// The iPhone widget's setup (Davies, 2026-12-24), opened from the menu by the admin alone: the app that draws it, the script to
// paste there (phone_widget.js, its own text), the key it reads the numbers with, and how to put it on the Home Screen.
//
// The key is made by the `widget` Edge Function and comes back once, in the answer to the tap that made it. It lives in this
// page's state until the page is closed, on no disk, and is copied by a tap of its own: iOS lets a page write to the
// clipboard only inside a tap, and the one that made the key is over when the key arrives.
import React from 'react';
import { Modal, useConfirm } from '../board/modals.jsx';
import { getAppToken, noteAuthStatus } from '../app/auth.js';
import { copyText } from '../app/copy_text.js';
import { SB_ANON, SB_URL } from '../app/supabase_config.js';
import script from './phone_widget.js?raw';

const APP_STORE = 'https://apps.apple.com/app/scriptable/id1405459188';

/**
 * @param {'key-status' | 'key-new' | 'key-revoke'} action
 * @returns {Promise<{ active?: boolean, createdAt?: string | null, key?: string }>}
 */
async function ask(action) {
  const r = await fetch(`${SB_URL}/functions/v1/widget?action=${action}`, {
    method: action === 'key-status' ? 'GET' : 'POST',
    headers: { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}`, 'X-App-Token': getAppToken() },
    signal: AbortSignal.timeout(15000),
  });
  noteAuthStatus(r.status);
  if (!r.ok) throw new Error(`widget ${action} ${r.status}`);
  return r.json();
}

const day = (/** @type {string} */ iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** A button that copies its text and says so. @param {{ text: string, label: string }} props */
function CopyButton({ text, label }) {
  const [said, setSaid] = React.useState(/** @type {string | null} */ (null));
  const timer = React.useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const onClick = async () => {
    const ok = await copyText(text);
    setSaid(ok ? 'Copied' : 'Copy failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(null), 2000);
  };
  return <button type="button" className="btn-primary" onClick={onClick}>{said ?? label}</button>;
}

/** @param {{ onClose: () => void }} props */
export function WidgetSetupModal({ onClose }) {
  /** What the server says of the key: undefined while asked, null when it could not be read. */
  const [status, setStatus] = React.useState(/** @type {{ active?: boolean, createdAt?: string | null } | null | undefined} */ (undefined));
  const [key, setKey] = React.useState(/** @type {string | null} */ (null));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(/** @type {string | null} */ (null));
  const { confirm, element } = useConfirm();

  React.useEffect(() => {
    let gone = false;
    ask('key-status').then((s) => { if (!gone) setStatus(s); }, () => { if (!gone) setStatus(null); });
    return () => { gone = true; };
  }, []);

  const run = async (/** @type {'key-new' | 'key-revoke'} */ action, /** @type {string} */ failed) => {
    setBusy(true);
    setError(null);
    try {
      const a = await ask(action);
      setKey(a.key ?? null);
      setStatus({ active: !!a.key, createdAt: a.createdAt ?? null });
    } catch { setError(failed); }
    setBusy(false);
  };
  const onMake = async () => {
    // Unread, the server may still hold a key: the question is asked then too.
    if (status?.active !== false && !(await confirm({
      title: 'NEW KEY', message: 'Make a new key?', detail: 'The key in use now, if there is one, stops working at once.', confirmLabel: 'Make key',
    }))) return;
    await run('key-new', 'The key was not made. Try again.');
  };
  const onRevoke = async () => {
    if (!(await confirm({
      title: 'REVOKE', message: 'Revoke the key?', detail: 'The widget stops showing your numbers at its next refresh.', confirmLabel: 'Revoke', danger: true,
    }))) return;
    await run('key-revoke', 'The key was not revoked. Try again.');
  };

  return (
    <Modal onClose={onClose} size="md">
      <header className="modal-head">
        <div><h2 className="modal-title mono">iPhone widget</h2></div>
        <div className="modal-head-actions">
          <button className="btn-ghost icon" onClick={onClose} aria-label="Close">✕</button>
        </div>
      </header>
      <div className="modal-body wg-body">
        <ol className="wg-steps">
          <li>
            <span className="wg-num">1</span>
            <div>
              <h3>Install Scriptable</h3>
              <p>The free app that draws the widget.</p>
              <div className="wg-actions"><a className="btn-ghost" href={APP_STORE} target="_blank" rel="noopener noreferrer">App Store</a></div>
            </div>
          </li>
          <li>
            <span className="wg-num">2</span>
            <div>
              <h3>Add the script</h3>
              <p>Copy it. In Scriptable tap +, paste, and name the script Portfolio.</p>
              <div className="wg-actions"><CopyButton text={script} label="Copy script" /></div>
            </div>
          </li>
          <li>
            <span className="wg-num">3</span>
            <div>
              <h3>Add the key</h3>
              <p>Make a key and copy it, then run the script in Scriptable: it asks for the key. The key reads the numbers on the widget and nothing else.</p>
              {key && (
                <>
                  <div className="wg-key" data-testid="widget-key">{key}</div>
                  <p>Shown this once. It is not kept here.</p>
                </>
              )}
              {!key && status?.active && <p>A key has been in use since {day(String(status.createdAt))}.</p>}
              {!key && status === null && <p>The key could not be checked.</p>}
              {error && <p className="wg-error" role="alert">{error}</p>}
              <div className="wg-actions">
                {key ? <CopyButton text={key} label="Copy key" />
                  : <button type="button" className="btn-primary" onClick={onMake} disabled={busy || status === undefined}>{status?.active ? 'Make a new key' : 'Make key'}</button>}
                {status?.active && <button type="button" className="btn-ghost" onClick={onRevoke} disabled={busy}>Revoke key</button>}
              </div>
            </div>
          </li>
          <li>
            <span className="wg-num">4</span>
            <div>
              <h3>Put it on the Home Screen</h3>
              <p>Hold the Home Screen, tap Edit, Add Widget, then Scriptable, and pick a size. Hold the new widget, tap Edit Widget, and choose Portfolio as the script.</p>
            </div>
          </li>
        </ol>
      </div>
      {element}
    </Modal>
  );
}
