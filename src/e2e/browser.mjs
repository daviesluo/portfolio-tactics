// Which Chromium the two browser checks launch (review T2, 2026-10-08). Asked for a headless Chromium with no channel,
// Playwright 1.63 launches its headless shell, the old headless Chrome kept as a build of its own, which lays text out
// a few pixels differently from the Chrome the site's visitors run: with the site's own Inter four layout checks failed
// in the shell (141 and 153) and passed in full Chrome (141 and 153). `channel: 'chromium'` is Playwright's documented
// switch to its full Chromium in the new headless mode ("Use "chromium" to opt in to new headless mode"), the build
// `playwright install --no-shell chromium` downloads (once per machine: the gates run locally). A container that ships its own Chromium names it with
// PLAYWRIGHT_CHROMIUM_PATH, which wins. `e2e_browser.test.js` pins all three.

/**
 * The options `chromium.launch` takes in the sweep and the perf matrix.
 * @param {Record<string, string | undefined>} [env]
 */
export function launchOptions(env = process.env) {
  const executablePath = env.PLAYWRIGHT_CHROMIUM_PATH;
  return {
    ...(executablePath ? { executablePath } : { channel: 'chromium' }),
    args: ['--no-sandbox'],
  };
}

/**
 * Run in every page before its own code (`addInitScript`): an animation that never ends is held at its first frame, and one
 * that ends (a modal's rise, a figure's flash) runs as it does for a visitor. A page of either check has no GPU: with any
 * modal open on a desktop the backdrop's blur covers the pitch, whose ball bobs for ever, so all of the screen was blurred
 * again in software at every frame, one whole core for each browser while its page only stood there (2026-12-25; five of
 * them side by side on the gates' four cores). Held and not removed: the element keeps its animation, its transform and its
 * stacking, so nothing is laid out differently. No check reads what moves.
 */
export function holdEndless() {
  document.addEventListener('animationstart', (e) => {
    for (const a of /** @type {Element} */ (e.target).getAnimations({ subtree: true })) {
      if (a.playState === 'running' && a.effect?.getTiming().iterations === Infinity) { a.pause(); a.currentTime = 0; }
    }
  }, true);
}
