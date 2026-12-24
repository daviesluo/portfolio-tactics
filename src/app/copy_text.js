/**
 * Puts text on the clipboard; whether it got there. Call it inside the click that asks for it, before awaiting anything
 * else: iOS Safari lets a page write to the clipboard during a tap alone.
 * @param {string} text
 */
export async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through to the older way */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}
