// G-Isolation - the page must not be able to see or restyle the overlay.
//
// Isolation is four layers (README §7.3.7): isolated world, closed shadow root,
// pointer-events: none on host and children, all: initial + max z-index. Each
// layer is asserted from the page's own side, not from the extension's.

import assert from 'node:assert/strict';
import test from 'node:test';
import { BUTTON_PAGE, fixture } from './_fixture.mjs';

test('G-Isolation: page sees host.shadowRoot === null and cannot alter the overlay', async (t) => {
  const fx = await fixture({ html: BUTTON_PAGE });
  t.after(() => fx.close());

  await fx.call('overlay.mount', fx.tabId);
  await fx.call('overlay.move', fx.tabId, { x: 300, y: 300, mode: 'immediate' });
  // The overlay fades its badge in over 180 ms. Measuring during that transition
  // reads an interpolated colour, which made this test compare "transparent" with
  // the final colour and fail for a reason that had nothing to do with isolation.
  await fx.page.waitForTimeout(300);
  const before = await fx.call('overlay.probe', fx.tabId);

  const fromPage = await fx.page.evaluate(() => {
    const host = document.getElementById('__agent_shell_overlay');
    if (!host) return { found: false };
    const hostStyle = getComputedStyle(host);
    // Attempts a page script would make to reach or restyle the overlay.
    let queryInside = null;
    try {
      queryInside = host.shadowRoot === null ? 'no-shadow-root' : host.shadowRoot.querySelectorAll('*').length;
    } catch (err) {
      queryInside = `threw: ${err.name}`;
    }
    const tryInject = document.createElement('style');
    tryInject.textContent = '.dot{display:none !important}.cursor{display:none !important}.frame{display:none !important}';
    document.head.appendChild(tryInject);
    host.style.setProperty('display', 'none', 'important');
    host.setAttribute('data-state', 'paused');
    return {
      found: true,
      shadowRoot: host.shadowRoot,
      queryInside,
      pointerEvents: hostStyle.pointerEvents,
      ariaHidden: host.getAttribute('aria-hidden'),
      zIndex: hostStyle.zIndex,
    };
  });

  assert.equal(fromPage.found, true, 'overlay host exists in the page');
  assert.equal(fromPage.shadowRoot, null, 'host.shadowRoot must be null from the page side');
  assert.equal(fromPage.queryInside, 'no-shadow-root', 'page cannot query into the shadow root');
  assert.equal(fromPage.pointerEvents, 'none', 'host must not receive pointer events');

  // The page can always reach the *host element* - that is unavoidable for a
  // same-document node. What must hold: state and geometry live inside the closed
  // shadow root (so the attribute it wrote changes nothing), and host tampering
  // is detected and reverted.
  await fx.page.waitForTimeout(300);
  const after = await fx.call('overlay.probe', fx.tabId);
  assert.equal(after.state, 'running', 'page cannot change the overlay state');
  assert.equal(after.rippleOffset.dx, before.rippleOffset.dx, 'dot geometry unchanged');
  assert.equal(after.ripple.w, before.ripple.w, 'dot keeps its size despite page CSS');
  assert.equal(after.host.display, 'block', 'page display:none on the host was reverted');
  assert.ok(after.host.tamperCount >= 1, 'tampering was detected and counted');
  assert.deepEqual(
    { bg: after.keyframes.badgeBg, border: after.keyframes.frameBorder },
    { bg: before.keyframes.badgeBg, border: before.keyframes.frameBorder },
    'page stylesheet cannot recolour the overlay',
  );
});
