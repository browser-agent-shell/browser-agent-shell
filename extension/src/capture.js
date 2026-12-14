// Screenshots through the debugger session.
//
// Deliberately NOT chrome.tabs.captureVisibleTab: that needs activeTab (a user
// gesture on the toolbar), only ever captures the visible viewport, and cannot
// be clipped to an element. Page.captureScreenshot with a clip can.

import { sendCommand } from './debugger.js';
import { ERR, ShellError } from './const.js';

/**
 * Actual pixel size of a PNG, read from its IHDR chunk.
 * No Buffer here: this runs in a service worker, where only web APIs exist.
 */
export function pngSize(base64) {
  let binary;
  try {
    binary = atob(base64.slice(0, 48));
  } catch {
    return null;
  }
  if (binary.length < 24) return null;
  if (binary.slice(1, 4) !== 'PNG') return null;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * @param {{x:number,y:number,width:number,height:number}} clip
 *   CSS pixels relative to the layout viewport, from getBoundingClientRect().
 * @returns {{dataBase64:string, cssWidth:number, cssHeight:number,
 *            pixelWidth:number, pixelHeight:number, scale:number, dpr:number}}
 *
 * Why both sizes: CSS pixels are what callers reason about (the element is
 * `btn.box.w` wide), but the PNG comes back in device pixels. On a 2x display a
 * 140 CSS-px clip is a 280 px image. Reporting one number for both is how a
 * screenshot silently gets half the wrong region, so the two are separate and
 * both measured - the pixel size comes from the PNG header, not from arithmetic.
 */
/**
 * Hide the overlay for exactly one screenshot.
 *
 * The agent's own border, tint and cursor live in the page's DOM, so a screenshot
 * of the page includes them. The agent then reasons about a page with a blue frame
 * painted on it: its own UI shows up as content, and - measured on a real run - it
 * described the badge it had drawn as part of the site.
 *
 * This lives in `capture`, not at the call sites, so every path that takes a
 * picture goes through it: a new caller cannot forget.
 */
async function suppressOverlay(tabId, hidden) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'overlay-capture', hidden }, { frameId: 0 });
  } catch {
    // No overlay on this page (no content script, or a chrome:// document). Nothing
    // to hide, and nothing to restore.
  }
}

/**
 * Viewport facts from the browser: the scroll offset (CSS px), the viewport size (CSS
 * px) and the device pixel ratio. The ratio is measured, not assumed: the deprecated
 * device-pixel visualViewport divided by the CSS one.
 */
async function viewportMetrics(tabId) {
  const m = await sendCommand(tabId, 'Page.getLayoutMetrics').catch(() => null);
  const css = m?.cssVisualViewport ?? null;
  const device = m?.visualViewport ?? null;
  const dpr = css?.clientWidth && device?.clientWidth ? device.clientWidth / css.clientWidth : 1;
  return {
    pageX: css?.pageX ?? 0,
    pageY: css?.pageY ?? 0,
    width: css?.clientWidth ?? null,
    height: css?.clientHeight ?? null,
    dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
  };
}

/**
 * @param clip      CSS pixels relative to the viewport (getBoundingClientRect), or
 *                  relative to the document when `documentCoords` is set.
 * @param format    'jpeg' (default: a fraction of the size, which matters because the
 *                  image goes to a model) or 'png' (exact pixels).
 * @param maxWidth  cap on the output width in pixels; the scale is lowered to fit.
 *
 * Every capture uses a clip in document coordinates. Page.captureScreenshot reads a
 * clip that way, so a viewport rect used as-is pointed at the wrong region once the
 * page was scrolled (measured: scrolled 950 px, the ref of a red box came back blue).
 */
export async function capture(
  tabId,
  { clip, format = 'jpeg', quality = 80, scale = 1, maxWidth = 1600, documentCoords = false } = {},
) {
  if (format !== 'png' && format !== 'jpeg') {
    throw new ShellError(ERR.BAD_ARGS, `format must be png or jpeg; got ${JSON.stringify(format)}.`);
  }
  const vp = await viewportMetrics(tabId);
  const region = clip ?? { x: 0, y: 0, width: vp.width, height: vp.height };
  if (!region.width || !region.height || region.width <= 0 || region.height <= 0) {
    throw new ShellError(ERR.BAD_ARGS, 'clip must have positive width and height');
  }
  let effectiveScale = scale;
  if (maxWidth && region.width * effectiveScale * vp.dpr > maxWidth) {
    effectiveScale = maxWidth / (region.width * vp.dpr);
  }
  const docX = documentCoords ? region.x : region.x + vp.pageX;
  const docY = documentCoords ? region.y : region.y + vp.pageY;
  const insideViewport =
    !documentCoords &&
    region.x >= 0 &&
    region.y >= 0 &&
    vp.width !== null &&
    region.x + region.width <= vp.width + 1 &&
    region.y + region.height <= vp.height + 1;
  const params = {
    format,
    fromSurface: true,
    captureBeyondViewport: !insideViewport,
    clip: { x: docX, y: docY, width: region.width, height: region.height, scale: effectiveScale },
  };
  if (format === 'jpeg') params.quality = Math.max(1, Math.min(100, Math.round(quality)));
  let shot;
  await suppressOverlay(tabId, true);
  try {
    shot = await sendCommand(tabId, 'Page.captureScreenshot', params);
  } finally {
    await suppressOverlay(tabId, false);
  }
  if (!shot?.data) throw new ShellError(ERR.ATTACH_FAILED, 'screenshot returned no data');
  // PNG: the pixel size comes from the header, not from arithmetic. JPEG has no
  // fixed-offset header, so it is computed from the same numbers Chrome used.
  const size = format === 'png' ? pngSize(shot.data) : null;
  const pixelWidth = size?.width ?? Math.round(region.width * effectiveScale * vp.dpr);
  const pixelHeight = size?.height ?? Math.round(region.height * effectiveScale * vp.dpr);
  return {
    dataBase64: shot.data,
    mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
    cssWidth: Math.round(region.width),
    cssHeight: Math.round(region.height),
    pixelWidth,
    pixelHeight,
    // Pixels per CSS pixel in this image, so a point in the image maps back to a click:
    // css = pixel / pixelsPerCssPixel.
    pixelsPerCssPixel: +(pixelWidth / region.width).toFixed(3),
    dpr: +vp.dpr.toFixed(3),
    scale: +effectiveScale.toFixed(3),
    ...(effectiveScale < scale ? { downscaledTo: maxWidth } : {}),
  };
}

/**
 * Capture the whole document, not the window.
 *
 * A page 3000px tall came back as a 720px image, so everything below the fold - where the
 * footer, the second half of the table, the thing being asked about - was invisible to the
 * agent. Page.getLayoutMetrics gives the real content size; captureBeyondViewport then
 * renders it in one shot.
 *
 * Two limits are enforced here rather than documented: a 26000px page is not a slow
 * screenshot, it is a way to exhaust memory, and the answer should name the measurement
 * instead of the browser dying. Measured in the gate: 26000px is refused with the number.
 */
export async function captureFullPage(
  tabId,
  { scale = 1, maxHeight = 20000, maxPixels = 100_000_000, format = 'jpeg', quality = 80, maxWidth = 1600 } = {},
) {
  const metrics = await sendCommand(tabId, 'Page.getLayoutMetrics');
  const size = metrics?.cssContentSize ?? metrics?.contentSize ?? null;
  if (!size?.width || !size?.height) {
    throw new ShellError(ERR.ATTACH_FAILED, 'the page reported no content size to capture');
  }
  const width = Math.ceil(size.width);
  const height = Math.ceil(size.height);

  if (height > maxHeight) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `The page is ${height}px tall, over the ${maxHeight}px limit for a full-page capture. ` +
        'Capture the part you need by ref instead.',
      { height, width, maxHeight },
    );
  }
  const pixels = Math.round(width * scale) * Math.round(height * scale);
  if (pixels > maxPixels) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `A full-page capture at scale ${scale} would be ${pixels} pixels, over the ${maxPixels} limit. ` +
        'Lower the scale or capture by ref.',
      { height, width, scale, pixels, maxPixels },
    );
  }

  const shot = await capture(tabId, { clip: { x: 0, y: 0, width, height }, scale, format, quality, maxWidth, documentCoords: true });
  return { ...shot, fullPage: true, contentHeight: height, contentWidth: width };
}

/** Print the page to PDF. The only honest way to "print", since print preview is a WebUI. */
const PAPER = { A4: [8.27, 11.69], Letter: [8.5, 11], Legal: [8.5, 14] };

export async function capturePdf(tabId, { paperFormat = 'A4', landscape = false, printBackground = true, scale = 1 } = {}) {
  // Checked here as well as in the schema: a caller reaching the worker directly (the panel,
  // a future tool) would otherwise get an A4 silently instead of learning the name is wrong.
  const paper = PAPER[paperFormat];
  if (!paper) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `paperFormat must be one of ${Object.keys(PAPER).join(', ')}; got ${JSON.stringify(paperFormat)}.`,
      { paperFormat },
    );
  }
  const shot = await sendCommand(tabId, 'Page.printToPDF', {
    paperWidth: paper[0],
    paperHeight: paper[1],
    landscape: Boolean(landscape),
    printBackground: Boolean(printBackground),
    scale: Math.max(0.1, Math.min(2, Number(scale) || 1)),
    preferCSSPageSize: false,
  });
  const base64 = shot?.data ?? null;
  if (!base64) throw new ShellError(ERR.ATTACH_FAILED, 'printToPDF returned no data');
  return {
    dataBase64: base64,
    bytes: Math.round((base64.length * 3) / 4),
    paperFormat,
    landscape: Boolean(landscape),
    printBackground: Boolean(printBackground),
  };
}

/** Screenshot the element that a ref points at, using its own bounding box. */
export async function captureElement(tabId, expression, { scale = 1, format = 'png' } = {}) {
  const box = await sendCommand(tabId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  const rect = box?.result?.value;
  if (!rect || !rect.width || !rect.height) {
    throw new ShellError(ERR.BAD_ARGS, 'element has no layout box to capture');
  }
  return capture(tabId, { clip: rect, scale, format });
}
