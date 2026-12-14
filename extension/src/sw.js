// browser-agent-shell service worker - the hub.
//
// Everything the daemon and the e2e harness call goes through `__agentShell` at
// the bottom of this file, so tests exercise the same path the product uses.
//
// Layer map:
//   debugger.js  attach/send/reconcile      input.js   trusted input dispatch
//   capture.js   screenshots                groups.js  tab groups
//   walker.js    DOM walk (in page)         refs.js    ref store + stale handling
//   lease.js     control lease + pause      grant.js   origin gates
//   sensitive.js sensitive-field predicate  tabs.js    target + ownership
//   overlay.js   overlay (content script)   panel.*    side panel

import { capture, captureFullPage, capturePdf } from './capture.js';
import * as consoleCapture from './console.js';
import * as dialog from './dialog.js';
import * as auth from './auth.js';
import * as clipboard from './clipboard.js';
import * as downloads from './downloads.js';
import * as files from './files.js';
import * as wait from './wait.js';
import { findElements, pageText as readPageText } from './find.js';
import { focusedField, hitTarget, hitTest, scrollApply, scrollSnapshot, selectAllInFocus, selectOption, setFormValue } from './walker.js';
import { ERR, LABELS, PALETTE, ShellError, STORAGE } from './const.js';
import * as dbg from './debugger.js';
import * as grant from './grant.js';
import * as groups from './groups.js';
import * as input from './input.js';
import * as lease from './lease.js';
import { push, read as readLog, clear as clearLog } from './log.js';
import * as refs from './refs.js';
import { assertTypeable, inspectSensitivity } from './sensitive.js';
import * as tabs from './tabs.js';
import * as bridge from './bridge-client.mjs';
import * as commands from './commands.js';
import * as notify from './notify.js';
import * as policy from './policy.js';
import { readSession, updateSession } from './session-store.js';
import { guardsFor } from './guards.js';
import { privilegedUrlReason } from './urls.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Shorten a page-derived string for a tooltip; never used as an instruction. */
const clip = (text, max) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

// ── overlay plumbing ───────────────────────────────────────────────────────

let cssCache = null;
async function overlayCss() {
  if (cssCache) return cssCache;
  const res = await fetch(chrome.runtime.getURL('src/overlay.css'));
  cssCache = await res.text();
  return cssCache;
}

async function tell(tabId, message) {
  // Always the top frame. With all_frames enabled, an untargeted sendMessage
  // returns whichever frame answers first - measured as an overlay probe coming
  // back from inside an iframe with coordinates offset by the frame's position.
  // Every visual the agent draws lives in the top frame.
  return chrome.tabs.sendMessage(tabId, { css: await overlayCss(), ...message }, { frameId: 0 });
}

/**
 * Make sure the overlay content script answers, injecting it on demand (a tab
 * that was already open when the extension loaded has no content script yet).
 */
async function ensureOverlay(tabId) {
  try {
    return await tell(tabId, { type: 'overlay-mount' });
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['src/overlay.js'] });
      return await tell(tabId, { type: 'overlay-mount' });
    } catch (err) {
      throw new ShellError(
        'OVERLAY_UNAVAILABLE',
        `Cannot draw the agent overlay on this page (${String(err?.message ?? err)}). ` +
          'The agent does not act invisibly, so the action was refused.',
        { tabId },
      );
    }
  }
}

/**
 * Draw the cursor, injecting the overlay first if this tab never had it.
 *
 * A tab that was open before the extension was installed or reloaded has no content
 * script: `ensureOverlay` exists exactly for that, and every other visual path uses
 * it. This one did not, so `page_scroll` and anything else that draws a cursor threw
 * the raw Chrome error "Could not establish connection. Receiving end does not exist"
 * instead of doing the obvious thing. Measured on a tab left open across a reload.
 */
async function cursor(tabId, patch = {}) {
  try {
    return await tell(tabId, { type: 'agent-cursor', ...patch });
  } catch (err) {
    const message = String(err?.message ?? err);
    if (!/Receiving end does not exist|Could not establish connection|message port closed/i.test(message)) {
      throw err;
    }
    // ensureOverlay injects and mounts, which is also what makes the cursor visible.
    await ensureOverlay(tabId);
    return tell(tabId, { type: 'agent-cursor', ...patch });
  }
}

async function overlayState(tabId, { state, label, active = true, visible }) {
  try {
    return await tell(tabId, { type: 'overlay-state', state, label, active, ...(visible === undefined ? {} : { visible }) });
  } catch {
    return null;
  }
}

/**
 * Is this tab the one the agent is driving?
 *
 * The single question that decides whether the overlay may draw anything. A tab
 * the person opened is never the agent's, so it must look untouched: no border, no
 * badge, no cursor. Reported from use - a plain YouTube tab the user had navigated
 * to was showing "Agent is controlling this tab" while the agent had no target at
 * all.
 */
async function isAgentTab(tabId) {
  if (!tabId) return false;
  const target = await tabs.getTarget().catch(() => null);
  if (!target || target.tabId !== tabId) return false;
  // A paused agent still owns its tab - the badge says "Paused by you" there,
  // which is information the person wants. Pausing is not stopping.
  return true;
}

/** Hide the overlay everywhere except `keepTabId`. */
async function hideOverlayExcept(keepTabId) {
  const snapshot = await tabs.listTabs().catch(() => null);
  const candidates = new Set();
  for (const tab of snapshot?.tabs ?? []) {
    if (tab.tabId !== keepTabId) candidates.add(tab.tabId);
  }
  const previous = await tabs.getTarget().catch(() => null);
  if (previous?.tabId && previous.tabId !== keepTabId) candidates.add(previous.tabId);
  for (const tabId of candidates) {
    await overlayState(tabId, { state: 'disconnected', label: LABELS.DISCONNECTED, active: false, visible: false }).catch(() => {});
  }
  return [...candidates];
}

async function agentWindow(tabId) {
  try {
    return await tell(tabId, { type: 'agent-window' });
  } catch {
    return null;
  }
}

/** Open/close a declared action session on the overlay's lease detector. */
async function actionSession(tabId, op) {
  try {
    return await tell(tabId, { type: 'agent-action', op });
  } catch {
    return null;
  }
}

/**
 * Move the cursor only to a point that actually holds something.
 *
 * The overlay previously accepted any coordinate it was given and drew the cursor
 * there, so a cursor could sit on empty background while the agent believed it had
 * aimed at an element. This asks the page what is at the point first.
 */
async function moveCursorChecked(tabId, { x, y, mode, action, allowEmpty = false }) {
  const probe = await refs.inject(tabId, hitTest, [{ x, y }]).catch(() => null);
  if (!probe?.hit && !allowEmpty) {
    return { cursorMoved: false, reason: probe?.reason ?? 'unverified', x, y };
  }
  const moved = await showAt(tabId, { x, y, mode, action });
  return { cursorMoved: true, at: moved?.position ?? { x, y }, hit: probe ?? null };
}

/** Overlay position for a coordinate, with the mode the action calls for. */
async function showAt(
  tabId,
  { x, y, mode, state = 'running', label = LABELS.RUNNING, pressed = false, holding = false, action },
) {
  return cursor(tabId, {
    x,
    y,
    mode,
    state,
    label,
    pressed,
    holding,
    ...(action === undefined ? {} : { action }),
  });
}

// ── preparation + audit ─────────────────────────────────────────────────────

function outcomeOf(err) {
  const code = err?.code;
  if (code === 'LEASE_LOST') return 'aborted';
  if (['PAUSED', 'SENSITIVE_FIELD', 'ORIGIN_NOT_GRANTED', 'NEEDS_CONFIRM', 'TAB_NOT_OWNED', 'STALE_REF', 'BAD_ARGS', 'OVERLAY_UNAVAILABLE'].includes(code)) {
    return 'refused';
  }
  if (err?.name === 'ShellError') return 'refused';
  return 'error';
}

function hashArgs(args) {
  const text = JSON.stringify(args ?? {});
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `h${(h >>> 0).toString(36)}`;
}

/** Wrap an action: refuse when paused, attach, check grant, log the outcome. */
async function action(tool, { tabId, args = {}, needsGrant = guardsFor(tool)?.grant ?? true, needsAttach = true } = {}) {
  const started = Date.now();
  try {
    // Read tools run while paused; pausing stops the agent acting, not looking.
    if (lease.isPaused() && (guardsFor(tool)?.pause ?? true)) {
      throw new ShellError(ERR.PAUSED, 'Paused. The agent does not act while paused.');
    }
    const id = tool === 'tabs_list' ? tabId : await tabs.resolveTargetTab(tabId);
    if (needsGrant && tool !== 'tabs_list' && tool !== 'tabs_select') {
      const tab = id ? await chrome.tabs.get(id).catch(() => null) : null;
      await grant.requireGrant(grant.originOf(tab?.url));
    }
    if (needsAttach && id) {
      await dbg.ensureAttached(id);
      // Page.enable has to happen before a dialog can open, otherwise the event is
      // never delivered and the page is blocked with no explanation.
      await dialog.install(id).catch(() => {});
      // Keep the page's input path alive while the tab is in the background.
      // Without this, document.hasFocus() is false on a background tab and many
      // sites drop key events - page_type reports success and the page stays empty.
      // It emulates focus for input handling; it does not bring the tab forward
      // or change which tab the person is looking at.
      await dbg
        .sendCommand(id, 'Emulation.setFocusEmulationEnabled', { enabled: true })
        .catch(() => {});
      const snap = refs.lastSnapshotFor(id);
      await consoleCapture.install(id, snap?.documentId ?? null).catch(() => {});
    }
    // Refuse before dispatching into a blocked pipeline.
    if (needsAttach && id) dialog.assertNoDialog(id);
    return { id };
  } catch (err) {
    // Logging happens in the outer tool wrapper, so an action that fails later  -
    // a stale ref, a lost lease, a refused field - is recorded too, once.
    throw err;
  }
}

async function logOk(tool, args, started, extra = {}) {
  await push({ step: 'action', tool, outcome: 'ok', argsHash: hashArgs(args), ms: Date.now() - started, ...extra });
}

/** Acquire the lease for an action, doing nothing if the user just acted. */
async function holdLease(reason) {
  const got = await lease.acquire({ reason });
  if (!got.ok) {
    throw new ShellError(ERR.LEASE_LOST, 'You are using the tab; the agent will wait.', { state: got.state });
  }
  return got;
}

// ── confirm queue (submit actions) ──────────────────────────────────────────

const pendingConfirms = new Map();

/**
 * The confirmation every submit-shaped click goes through, whichever tool makes it.
 * `target` is a resolved ref, or null to classify what is under `point`.
 * Returns the `confirmed` value for the result (null when not submit-shaped).
 */
async function confirmSubmitClick(tabId, { target = null, point = null, tool }) {
  let classified = target;
  if (!classified && point) {
    const under = await refs.inject(tabId, hitTest, [point]).catch(() => null);
    if (under?.control) {
      classified = { tag: under.control.tag, role: under.control.role, name: under.control.name, form: { type: under.control.type } };
    }
  }
  if (!isSubmitTarget(classified)) return null;
  const answer = await requestConfirm({
    tabId,
    kind: 'submit-click',
    summary: `Click "${classified.name || classified.tag}" - this looks like it submits something.`,
  });
  if (!answer.allowed) {
    await push({ step: 'action', tool, outcome: 'refused', code: ERR.NEEDS_CONFIRM, message: answer.reason });
    throw new ShellError(ERR.NEEDS_CONFIRM, `Not confirmed (${answer.reason}); nothing was clicked.`);
  }
  return confirmedFrom(answer);
}

/** What a result says about confirmation: asked now, approved earlier, or not asked by policy. */
function confirmedFrom(answer) {
  if (!answer) return null;
  if (answer.reason === 'approved') return 'asked';
  if (answer.reason === 'session-approved') return 'approved-earlier';
  if (answer.reason === 'skipped-by-policy') return 'skipped-by-policy';
  return null;
}

async function requestConfirm({ tabId, kind, summary, timeoutMs = 30000 }) {
  // Ask once per kind per tab when the session policy allows it. The first submit
  // still asks: that is the moment the person can see what "submit" means here.
  if (!(await policy.needsConfirm(tabId, kind))) {
    const never = (await policy.read().catch(() => ({})))?.submitConfirm === 'never';
    const reason = never ? 'skipped-by-policy' : 'session-approved';
    await push({ step: 'confirm-skipped', kind, tabId, reason });
    return { allowed: true, reason, id: null };
  }
  const id = `c${Date.now().toString(36)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingConfirms.delete(id);
      resolve({ allowed: false, reason: 'timeout', id });
    }, timeoutMs);
    pendingConfirms.set(id, {
      id,
      tabId,
      kind,
      summary,
      at: Date.now(),
      answer(allow) {
        clearTimeout(timer);
        pendingConfirms.delete(id);
        if (allow) policy.rememberApproval(tabId, kind);
        resolve({ allowed: allow, reason: allow ? 'approved' : 'declined', id });
      },
    });
    push({ step: 'confirm-requested', id, kind, summary, tabId });
    overlayState(tabId, { state: 'confirm', label: LABELS.CONFIRM }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'confirm-pending', id, summary }).catch(() => {});
    // If the panel is not open, this is the only way the person can learn that
    // something is waiting. Rate-limited; see notify.js.
    if (!panelIsOpen()) {
      notify.notifyConfirm({ id, message: summary }).catch(() => {});
    }
  });
}

export function answerConfirm(id, allow) {
  const entry = pendingConfirms.get(id);
  // An expired call stays expired: if the caller was already told it failed, a
  // late click must not make it run.
  if (!entry) return { ok: false, reason: 'expired' };
  entry.answer(Boolean(allow));
  chrome.runtime.sendMessage({ type: 'confirm-resolved', id, allow }).catch(() => {});
  return { ok: true };
}

export function pendingConfirmList() {
  return [...pendingConfirms.values()].map(({ id, kind, summary, at, tabId }) => ({ id, kind, summary, at, tabId }));
}

// ── tool implementations ────────────────────────────────────────────────────

/**
 * List tabs, by default only the agent's own and the one the person chose.
 *
 * Every tab used to come back with its full URL, so a reset link or a token in the
 * person's other tabs reached the agent. Now:
 *   scope 'agent'  (default) tabs the agent opened, plus the target;
 *   scope 'window' every tab in the target's window;
 *   scope 'all'    every tab.
 * A tab the agent did not open loses its query and fragment; a tab on an origin
 * that is not granted shows only its origin and no title.
 */
async function tabsList({ scope = 'agent' } = {}) {
  const started = Date.now();
  if (!['agent', 'window', 'all'].includes(scope)) {
    throw new ShellError(ERR.BAD_ARGS, `tabs_list scope must be agent, window or all; got ${JSON.stringify(scope)}.`);
  }
  const all = await tabs.listTabs();
  const target = await tabs.getTarget().catch(() => null);
  const grants = await grant.listGrants();
  const paused = lease.isPaused();
  const chosen = all.filter((tab) => {
    if (scope === 'all') return true;
    if (scope === 'window') return target ? tab.windowId === target.windowId : tab.owned;
    return tab.owned || tab.isTarget;
  });
  const list = chosen.map((tab) => {
    const origin = grant.originOf(tab.url);
    const granted = origin ? Boolean(grants[origin]) : false;
    let url = tab.url;
    let title = tab.title;
    if (!tab.owned) {
      if (!granted) {
        url = origin ?? null;
        title = null;
      } else {
        try {
          const u = new URL(tab.url);
          url = `${u.origin}${u.pathname}`;
        } catch {
          url = origin ?? null;
        }
      }
    }
    return { ...tab, url, title, granted, paused, dialogPending: Boolean(dialog.pending(tab.tabId)?.open) };
  });
  await logOk('tabs_list', { scope }, started);
  return {
    tabs: list,
    scope,
    ...(list.length === 0 ? { hint: 'No agent tabs yet. Open one with tabs_create, or list scope:"all".' } : {}),
  };
}

async function tabsSelect(tabId) {
  const started = Date.now();
  const target = await tabs.setTarget(tabId);
  // Selecting a target starts managing it: attach now, so dialog detection and
  // console capture are live before the first action rather than after it.
  // Console lines logged before Runtime.enable are unrecoverable, so this has to
  // happen at selection time, not lazily on the first tool that needs a command.
  await dbg.ensureAttached(tabId).catch(() => {});
  await dialog.install(tabId).catch(() => {});
  await consoleCapture.install(tabId, null).catch(() => {});
  await logOk('tabs_select', { tabId }, started);
  return target;
}

async function tabsCreate({ url, group = true, active = false, newWindow = false } = {}) {
  const started = Date.now();
  const privileged = privilegedUrlReason(url);
  if (privileged) throw new ShellError(ERR.PRIVILEGED_PAGE, privileged, { url });
  // Opening a page is driving that origin: the same grant rule as navigating to it.
  await grant.requireGrant(grant.originOf(url));
  const created = await tabs.createTab({ url, group, active, newWindow });
  // The tab the agent just opened is the one it means to work in: calls without a
  // tabId go there, not to whatever tab the person happens to be looking at.
  await tabs.setTarget(created.tabId).catch(() => {});
  await logOk('tabs_create', { url }, started, { newWindow: Boolean(newWindow) });
  return { ...created, target: true };
}

/**
 * Close a tab.
 *
 * Takes an object, like every other entry point: the bridge always calls
 * `api[fnName](args)`, so a scalar parameter receives `{ tabId }` and every lookup
 * built from it becomes "[object Object]". That is not a subtle failure - it made
 * `tabs_close` refuse every tab as "not opened by the agent", for its whole life,
 * while looking like a ownership rule doing its job.
 */
async function tabsClose({ tabId } = {}) {
  const started = Date.now();
  if (!Number.isFinite(tabId)) {
    throw new ShellError(ERR.BAD_ARGS, 'tabs_close needs a numeric tabId.');
  }
  const closed = await tabs.closeTab(tabId);
  await logOk('tabs_close', { tabId }, started);
  return closed;
}

/**
 * Bring a tab to the front, and its window with it.
 *
 * G-Focus says no tool may change which tab the person is looking at as a side
 * effect, and that stays true: every other tool keeps working on a background tab
 * without the viewport moving. Activation lives here alone, behind a call that
 * names the tab, because "show me what you are doing" is a request only the person
 * can make - and when they make it, watching a busy tab in the background is not
 * what they asked for.
 *
 * Through action(), so the same guards apply as everywhere else: Pause refuses it, and
 * the grant policy decides whether this origin may be driven at all - with the default
 * session auto-allow that is a grant on first touch, with auto-allow off an ungranted
 * origin is refused. Focusing never grants or widens anything by itself.
 * The tab is not attached - focusing is not acting on the page, and attaching would
 * start dialog and console capture on a tab the agent may never touch.
 */
async function tabsFocus({ tabId } = {}) {
  const started = Date.now();
  if (!Number.isFinite(tabId)) {
    throw new ShellError(ERR.BAD_ARGS, 'tabs_focus needs a numeric tabId.');
  }
  const { id } = await action('tabs_focus', { tabId, needsAttach: false });
  const before = await chrome.tabs.get(id).catch(() => null);
  if (!before) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId: id });
  await chrome.tabs.update(id, { active: true });
  // Activating a tab in a window that is itself behind another window changes
  // nothing the person can see, and "watch me do this" would be a lie.
  await chrome.windows.update(before.windowId, { focused: true }).catch(() => {});
  const after = await chrome.tabs.get(id);
  await logOk('tabs_focus', { tabId: id }, started, { active: after.active });
  return {
    tabId: id,
    active: after.active,
    windowId: before.windowId,
    url: after.url,
    title: after.title,
  };
}

/**
 * Arm a capture-phase change listener on a file input, before any file is attached.
 *
 * Read-back alone is not enough evidence, and GitHub proved it: filling its avatar input
 * opened the crop dialog and left input.files empty, because the uploader reads the File
 * and clears the input. A strict "files must still be there" check called that a failure
 * while the upload had in fact worked. The listener runs before the page's own handler,
 * so it records the file count at the moment of the event.
 */
async function armUploadListener(id, objectId) {
  await dbg.sendCommand(id, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function () {
      this.__casUpload = { armed: true, fired: false, count: 0, reset: false };
      const self = this;
      this.addEventListener('change', () => {
        const count = self.files ? self.files.length : 0;
        self.__casUpload = { armed: true, fired: true, count, reset: count === 0 };
      }, { capture: true, once: true });
    }`,
  });
}

/** Poll the input for what the page ended up with. Stops as soon as the listener speaks. */
async function readUploadEvidence(id, objectId, expected) {
  let observed = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const state = await dbg.sendCommand(id, 'Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        return {
          files: this.files ? [...this.files].map((f) => ({ name: f.name, size: f.size, type: f.type })) : [],
          upload: this.__casUpload ?? null,
        };
      }`,
    });
    observed = state?.result?.value ?? null;
    if (observed?.upload?.fired) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const held = Array.isArray(observed?.files) ? observed.files : [];
  const change = observed?.upload ?? null;
  // Two kinds of evidence: the change event fired with the files, or the files are still
  // sitting in the input. Either means the page got them.
  const delivered = (change?.fired && change.count >= expected) || held.length >= expected;
  return { files: held, change, delivered };
}

/** Confirm the node behind a backendNodeId really is a file input. */
async function describeFileInput(id, objectId) {
  const described = await dbg.sendCommand(id, 'Runtime.callFunctionOn', {
    objectId,
    returnByValue: true,
    functionDeclaration: `function () {
      return {
        tag: this.tagName ? this.tagName.toLowerCase() : null,
        type: this.getAttribute ? this.getAttribute('type') : null,
        multiple: this.hasAttribute ? this.hasAttribute('multiple') : false,
        accept: this.getAttribute ? this.getAttribute('accept') : null,
      };
    }`,
  });
  return described?.result?.value ?? {};
}

/**
 * Attach local files to a file input, two ways.
 *
 * With a `ref` (the button a person would click) the picker is intercepted: Chrome
 * reports which node the picker would have used, and the files go there. That is the
 * path to prefer, because it does not depend on the input having an id, on it existing
 * before the click, or on it staying the same node afterwards.
 *
 * Without a `ref`, the input is found by selector, which is what to reach for when the
 * page has no visible control (a drag-and-drop only uploader does - see page_drop_files).
 */
async function pageUpload({ tabId, ref, selector = 'input[type="file"]', index = 0, paths } = {}) {
  const started = Date.now();
  files.assertUploadable(paths);
  if (typeof selector !== 'string' || selector.length === 0) {
    throw new ShellError(ERR.BAD_ARGS, 'page_upload needs a non-empty selector.');
  }

  const { id } = await action('page_upload', { tabId });
  await holdLease('page_upload');

  if (ref) {
    return uploadThroughChooser({ id, ref, paths, started });
  }
  return uploadThroughSelector({ id, selector, index, paths, started });
}

/** Click the control a person would click, and put the files where the picker would. */
async function uploadThroughChooser({ id, ref, paths, started }) {
  const resolved = await refs.resolve(id, ref);
  await confirmSubmitClick(id, { target: resolved, tool: 'page_upload' });

  await showAt(id, {
    x: resolved.center.x,
    y: resolved.center.y,
    mode: 'glide',
    state: 'running',
    action: `Choose ${paths.length} file${paths.length === 1 ? '' : 's'}`,
  });

  const opened = files.armChooser(id, dbg.sendCommand);
  try {
    await input.click(id, { x: resolved.center.x, y: resolved.center.y });
    let event;
    try {
      event = await Promise.race([
        opened,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new ShellError(ERR.BAD_ARGS, 'That control did not open a file chooser in 5s.', { ref })),
            5000,
          ),
        ),
      ]);
    } catch (err) {
      // A control that opens nothing is a wrong control, not a failed upload: say so and
      // let the caller pick another, rather than retrying the same one.
      throw err instanceof ShellError
        ? err
        : new ShellError(ERR.BAD_ARGS, `That control did not open a file chooser (${String(err?.message ?? err)}).`, { ref });
    }

    const node = await dbg.sendCommand(id, 'DOM.resolveNode', { backendNodeId: event.backendNodeId });
    const objectId = node?.object?.objectId;
    if (!objectId) {
      throw new ShellError(ERR.BAD_ARGS, 'The file chooser opened on a node that could not be resolved.', { ref });
    }

    const meta = await describeFileInput(id, objectId);
    if (String(meta.type ?? '').toLowerCase() !== 'file') {
      throw new ShellError(
        ERR.BAD_ARGS,
        `The picker opened on a <${meta.tag ?? 'element'}> with type ${JSON.stringify(meta.type ?? null)}, not a file input.`,
        { ref },
      );
    }
    if (paths.length > 1 && !meta.multiple) {
      throw new ShellError(ERR.BAD_ARGS, `That input takes one file; send one path.`, { ref });
    }

    await armUploadListener(id, objectId);
    await dbg.sendCommand(id, 'DOM.setFileInputFiles', { files: paths, backendNodeId: event.backendNodeId });
    const evidence = await readUploadEvidence(id, objectId, paths.length);

    if (!evidence.delivered) {
      throw new ShellError(
        ERR.BAD_ARGS,
        `The chooser was intercepted and the files were accepted, but neither a change event nor ` +
          `the input itself shows them (${evidence.files.length} of ${paths.length}). Mode was ${event.mode ?? 'unknown'}.`,
        { ref, mode: event.mode ?? null },
      );
    }

    await logOk('page_upload', { tabId: id, ref }, started, { files: paths.length, via: 'chooser' });
    return {
      ok: true,
      tabId: id,
      via: 'chooser',
      ref,
      count: paths.length,
      files: evidence.files.length ? evidence.files : null,
      consumedByPage: evidence.files.length < paths.length,
      changeEvent: evidence.change,
      multiple: Boolean(meta.multiple),
      accept: meta.accept ?? null,
    };
  } finally {
    await files.disarmChooser(id, dbg.sendCommand).catch(() => {});
  }
}

/** Find the input by selector. Kept for pages with no visible control, and for tests. */
async function uploadThroughSelector({ id, selector, index, paths, started }) {
  /**
   * Resolve the input by objectId, then keep that handle for everything that follows.
   *
   * nodeId looked simpler and failed on the first real site (GitHub's settings page):
   * Chrome accepted the files, the DOM node was replaced under it, and the input read
   * back empty. An objectId is a reference the page cannot invalidate by re-rendering.
   */
  const handle = await dbg.sendCommand(id, 'Runtime.evaluate', {
    expression: `(() => {
      const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
      return all[${Number(index) || 0}] ?? null;
    })()`,
    returnByValue: false,
    objectGroup: 'page_upload',
  });
  if (handle.exceptionDetails) {
    throw new ShellError(ERR.BAD_ARGS, `Selector ${JSON.stringify(selector)} is not valid CSS.`, { selector });
  }
  const objectId = handle?.result?.objectId;
  if (!objectId) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `No element in the top document matches ${selector}. If the page only accepts a drop, use page_drop_files.`,
      { selector },
    );
  }

  try {
    const meta = await describeFileInput(id, objectId);
    if (String(meta.type ?? '').toLowerCase() !== 'file') {
      throw new ShellError(
        ERR.BAD_ARGS,
        `${selector} is <${meta.tag ?? 'element'}> with type ${JSON.stringify(meta.type ?? null)}, not a file input.`,
        { selector, type: meta.type ?? null },
      );
    }
    if (paths.length > 1 && !meta.multiple) {
      throw new ShellError(ERR.BAD_ARGS, `${selector} does not accept multiple files; send one path.`, { selector });
    }

    const matched = await dbg.sendCommand(id, 'Runtime.evaluate', {
      expression: `document.querySelectorAll(${JSON.stringify(selector)}).length`,
      returnByValue: true,
    }).then((r) => r?.result?.value ?? null).catch(() => null);

    await armUploadListener(id, objectId);
    await dbg.sendCommand(id, 'DOM.setFileInputFiles', { files: paths, objectId });
    const evidence = await readUploadEvidence(id, objectId, paths.length);

    if (!evidence.delivered) {
      const listing = await dbg.sendCommand(id, 'Runtime.evaluate', {
        expression: `[...document.querySelectorAll(${JSON.stringify(selector)})].slice(0, 5).map((el, i) => ({
          index: i,
          id: el.id || null,
          name: el.getAttribute('name'),
          accept: el.getAttribute('accept'),
          disabled: el.disabled === true,
          rendered: Boolean(el.offsetParent),
          files: el.files ? el.files.length : null,
        }))`,
        returnByValue: true,
      }).catch(() => null);
      const inputs = listing?.result?.value ?? [];
      throw new ShellError(
        ERR.BAD_ARGS,
        `The input did not take the files: no change event, and it holds ${evidence.files.length} of ` +
          `${paths.length}. Matches (${matched ?? '?'}): ${JSON.stringify(inputs)}. ` +
          'Pick one by index, pass the control that opens the picker as `ref`, or use page_drop_files.',
        { selector, index, matched, inputs },
      );
    }

    await logOk('page_upload', { tabId: id }, started, { files: paths.length, selector });
    return {
      ok: true,
      tabId: id,
      via: 'selector',
      selector,
      matched,
      count: paths.length,
      files: evidence.files.length ? evidence.files : null,
      consumedByPage: evidence.files.length < paths.length,
      changeEvent: evidence.change,
      multiple: Boolean(meta.multiple),
      accept: meta.accept ?? null,
    };
  } finally {
    await dbg.sendCommand(id, 'Runtime.releaseObjectGroup', { objectGroup: 'page_upload' }).catch(() => {});
  }
}

/**
 * Drop files on an element that accepts a drop but has no file input.
 *
 * Measured on Chrome for Testing: Input.dispatchDragEvent with DragData.files produces a
 * real drag - the page sees dataTransfer.types containing "Files" on dragenter and
 * dragover, and the files themselves on drop, which is exactly what a person's drag
 * looks like. So this is trusted input, not a synthesised DataTransfer.
 *
 * Evidence that it landed: a capture-phase drop listener on the document, armed before
 * the dispatch, records the file count the page's own handler is about to see.
 */
async function pageDropFiles({ tabId, ref, x, y, paths } = {}) {
  const started = Date.now();
  files.assertUploadable(paths);
  if (!ref && !(Number.isFinite(x) && Number.isFinite(y))) {
    throw new ShellError(ERR.BAD_ARGS, 'page_drop_files needs a ref or an {x, y} point.');
  }

  const { id } = await action('page_drop_files', { tabId });
  await holdLease('page_drop_files');

  let point;
  if (ref) {
    const resolved = await refs.resolve(id, ref);
    point = { x: Math.round(resolved.center.x), y: Math.round(resolved.center.y) };
  } else {
    point = { x: Math.round(x), y: Math.round(y) };
  }

  await showAt(id, { ...point, mode: 'glide', state: 'running', action: `Drop ${paths.length} file(s)` });

  // The listener that confirms the drop runs in the extension's isolated world, in
  // every frame. It ran in the page's world, where the page could overwrite
  // window.__casDrop and fake a successful drop, and it missed a drop zone inside a
  // same-origin iframe. The target is read from composedPath, so a drop zone inside a
  // shadow root is named, not its host.
  const inFrames = (func) =>
    chrome.scripting
      .executeScript({ target: { tabId: id, allFrames: true }, world: 'ISOLATED', func })
      .catch(() => []);
  await inFrames(() => {
    if (!globalThis.__casDropWatch) {
      globalThis.__casDropWatch = { seen: null };
      document.addEventListener(
        'drop',
        (e) => {
          const target = e.composedPath?.()[0] ?? e.target;
          globalThis.__casDropWatch.seen = {
            files: e.dataTransfer?.files?.length ?? 0,
            types: [...(e.dataTransfer?.types ?? [])],
            target: target?.tagName ?? null,
            frame: location.href,
          };
        },
        { capture: true },
      );
    }
    globalThis.__casDropWatch.seen = null;
    return true;
  });

  const data = { items: [], files: paths, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await dbg.sendCommand(id, 'Input.dispatchDragEvent', { type, x: point.x, y: point.y, data });
  }

  let seen = null;
  for (let attempt = 0; attempt < 20 && !seen; attempt += 1) {
    const results = await inFrames(() => globalThis.__casDropWatch?.seen ?? null);
    seen = results.map((r) => r?.result).find(Boolean) ?? null;
    if (!seen) await new Promise((resolve) => setTimeout(resolve, 50));
  }

  if (!seen || seen.files < paths.length) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `The drop did not reach a handler: ${seen ? `${seen.files} of ${paths.length} file(s)` : 'no drop event'} at ` +
        `(${point.x}, ${point.y}). Nothing on the page at that point accepts a file drop.`,
      { ref: ref ?? null, point, seen },
    );
  }

  await logOk('page_drop_files', { tabId: id }, started, { files: paths.length });
  return {
    ok: true,
    tabId: id,
    point,
    count: seen.files,
    types: seen.types,
    target: seen.target,
    frame: seen.frame,
  };
}

/**
 * Click a download control, and report whether a file actually came down.
 *
 * Measured (phase 18 spike): the agent cannot choose where a download goes.
 * Browser.setDownloadBehavior is not available on a session attached to a tab, and
 * Page.setDownloadBehavior is refused as a browser-level command. What does arrive is
 * Page.downloadWillBegin (with suggestedFilename) and Page.downloadProgress (with
 * receivedBytes, totalBytes and state), so the tool reports Chrome's own statement about
 * the transfer rather than a guess.
 *
 * The file lands in the browser's download folder, which is the person's, not ours. This
 * tool never claims a path it could not verify - that is the difference between "the
 * download finished" and "I clicked something".
 */
async function pageDownload({ tabId, ref, x, y, timeoutMs = 20000 } = {}) {
  const started = Date.now();
  if (!ref && !(Number.isFinite(x) && Number.isFinite(y))) {
    throw new ShellError(ERR.BAD_ARGS, 'page_download needs a ref or an {x, y} point.');
  }
  const timeout = Math.max(1000, Math.min(120000, Number(timeoutMs) || 20000));

  const { id } = await action('page_download', { tabId });
  await holdLease('page_download');

  let point;
  let resolved = null;
  if (ref) {
    resolved = await refs.resolve(id, ref);
    point = { x: resolved.center.x, y: resolved.center.y };
  } else {
    point = { x, y };
  }
  // The click that starts a download can be a submit (an "Export and send" button):
  // the same confirmation as page_click.
  await confirmSubmitClick(id, { target: resolved, point: resolved ? null : point, tool: 'page_download' });

  await showAt(id, { ...point, mode: 'glide', state: 'running', action: 'Download' });

  const watched = downloads.watch(id, timeout);
  try {
    await input.click(id, { x: point.x, y: point.y });
    const done = await watched;
    const seen = downloads.summary(id);
    const name = seen?.first?.suggestedFilename ?? null;

    if (done.state === 'canceled') {
      // Measured: a connection dropped mid-transfer arrives as `canceled`, not as a
      // `completed` with fewer bytes. Both mean a partial file, so both are failures, and
      // the numbers are included because "canceled" alone does not say how much arrived.
      const partial =
        Number.isFinite(done.totalBytes) && done.totalBytes > 0
          ? `${done.receivedBytes} of ${done.totalBytes} bytes`
          : `${done.receivedBytes} bytes`;
      throw new ShellError(
        ERR.BAD_ARGS,
        `The download was canceled after ${partial}${name ? ` (${name})` : ''}; that is a partial file.`,
        { tabId: id, state: done.state, receivedBytes: done.receivedBytes, totalBytes: done.totalBytes },
      );
    }

    // A total that disagrees with what arrived is a truncated file, whatever state says.
    const truncated = Number.isFinite(done.totalBytes) && done.totalBytes > 0 && done.receivedBytes < done.totalBytes;
    if (truncated) {
      throw new ShellError(
        ERR.BAD_ARGS,
        `The download ended at ${done.receivedBytes} of ${done.totalBytes} bytes${name ? ` (${name})` : ''}; that is a partial file.`,
        { tabId: id, receivedBytes: done.receivedBytes, totalBytes: done.totalBytes },
      );
    }

    await logOk('page_download', { tabId: id }, started, { bytes: done.receivedBytes });
    return {
      ok: true,
      tabId: id,
      filename: name,
      url: seen?.first?.url ?? null,
      bytes: done.receivedBytes,
      totalBytes: done.totalBytes,
      state: done.state,
      ms: Date.now() - started,
      // The truth about the path: not chosen by this code, not verified by it.
      location: 'browser-default',
      note:
        'Saved by the browser to its own download folder. Chrome exposes no way for an extension to read or choose that path, so this result names the file and its size rather than a path it cannot verify.',
      others: seen?.others ?? 0,
    };
  } finally {
    downloads.unwatch(id);
  }
}

/**
 * Wait for a condition, instead of sleeping for a fixed time.
 *
 * The wait runs in one Runtime.evaluate with awaitPromise, so the round trips are one
 * whatever the duration. A timeout is returned as an answer (ok:false, timedOut:true) with
 * the state at that moment - turning "not yet" into an exception would make every caller
 * write a try/catch around something that is not an error.
 *
 * The lease is checked after the wait: a person who takes the tab away during a thirty
 * second wait must not have the result of that wait handed back as if nothing happened.
 */
async function pageWaitFor({
  tabId,
  kind,
  selector,
  text,
  state = 'visible',
  quietMs = 500,
  timeoutMs = 10000,
  sinceDocumentId,
} = {}) {
  const started = Date.now();
  wait.assertWaitArgs({ kind, timeoutMs });
  if (kind === 'selector' && (typeof selector !== 'string' || selector.length === 0)) {
    throw new ShellError(ERR.BAD_ARGS, 'page_wait_for with kind "selector" needs a selector.');
  }
  if (kind === 'selector' && !['visible', 'hidden', 'attached', 'detached'].includes(state)) {
    throw new ShellError(ERR.BAD_ARGS, `state must be visible, hidden, attached or detached; got ${JSON.stringify(state)}.`);
  }
  if (kind === 'text' && (typeof text !== 'string' || text.length === 0)) {
    throw new ShellError(ERR.BAD_ARGS, 'page_wait_for with kind "text" needs text.');
  }

  const { id } = await action('page_wait_for', { tabId, needsAttach: false });

  // Navigation is measured against the document that exists when the wait starts, so a
  // wait that begins after the navigation already happened does not report the old page.
  const beforeDoc = kind === 'navigation' ? await refs.currentDocumentId(id).catch(() => null) : null;

  // Navigation is decided by the browser here, not by the page.
  //
  // Measured on Wikipedia: clicking an in-page anchor link, then waiting for "navigation",
  // returned ok with changed:false and an unchanged url - because the page-side wait only
  // checks readyState, and a page that never navigated is already "complete". That is a
  // success claim for something that did not happen, which is the one failure shape this
  // project keeps finding and refusing.
  //
  // A new documentId is the evidence. sinceDocumentId lets a caller pass the one it saw
  // before clicking, which is unambiguous; without it the wait starts now, and a navigation
  // that already finished before the call is reported as already-done rather than waited for.
  if (kind === 'navigation') {
    const since = typeof sinceDocumentId === 'string' && sinceDocumentId.length > 0
      ? sinceDocumentId
      : beforeDoc;
    const waited = await waitForNewDocument(id, since, timeoutMs);
    const where = await refs.inject(id, wait.readDocument, []).catch(() => null);
    if (!waited.changed) {
      return {
        tabId: id,
        kind,
        ok: false,
        timedOut: true,
        waitedMs: waited.waitedMs,
        url: where?.url ?? null,
        title: where?.title ?? null,
        documentId: waited.documentId,
        changed: false,
        matched: { since, documentId: waited.documentId, url: where?.url ?? null },
        note:
          'No new document appeared. An in-page link or a same-document route change does not ' +
          'create one; if the page really did navigate, pass the documentId a snapshot reported ' +
          'before the click as sinceDocumentId.',
      };
    }
    await logOk('page_wait_for', { tabId: id }, started, { kind, navigated: true });
    return {
      tabId: id,
      kind,
      ok: true,
      timedOut: false,
      waitedMs: waited.waitedMs,
      url: where?.url ?? null,
      title: where?.title ?? null,
      documentId: waited.documentId,
      changed: true,
      matched: { since, documentId: waited.documentId },
    };
  }

  // The network side is only visible from here: the page cannot see requests the browser
  // makes on its own behalf. It runs alongside the DOM wait, not before it, so the whole
  // wait is bounded by timeoutMs rather than twice that.
  const networkWait =
    kind === 'idle' ? waitForNetworkQuiet(id, Math.min(timeoutMs, 30000), quietMs).catch(() => null) : null;

  const [result, networkQuiet] = await Promise.all([
    refs.inject(id, wait.waitInPage, [{ kind, selector, text, state, quietMs, timeoutMs, startDocumentId: beforeDoc }]),
    networkWait,
  ]);

  let payload = { ...result };

  if (kind === 'idle' && networkQuiet) {
    // Both halves have to agree: the DOM settled and the network settled.
    payload.ok = Boolean(payload.ok && networkQuiet.ok);
    payload.waitedMs = Math.max(payload.waitedMs ?? 0, networkQuiet.waitedMs ?? 0);
    payload.matched = { ...(payload.matched ?? {}), network: networkQuiet.matched };
    if (!payload.ok) payload.timedOut = true;
  }

  // A person moving during the wait means the result describes a page they now own.
  if (lease.isPaused()) {
    throw new ShellError(ERR.PAUSED, 'The agent was paused while waiting; the wait result is stale.');
  }

  await logOk('page_wait_for', { tabId: id }, started, { kind, ok: payload.ok });
  return {
    tabId: id,
    kind,
    ...payload,
    timedOut: Boolean(payload.timedOut),
  };
}

/**
 * Wait until the tab's top-frame document id is different from `since`.
 *
 * Polled from the worker rather than from the page, because the page cannot see its own
 * document identity change: the old document is gone by the time the new one could answer.
 * chrome.webNavigation is the browser's own record, so it survives the transition.
 */
async function waitForNewDocument(tabId, since, timeoutMs) {
  const started = Date.now();
  let current = await refs.currentDocumentId(tabId).catch(() => null);
  // If there was no document id to compare against, the wait cannot distinguish "already
  // navigated" from "never navigated", so it says so instead of guessing.
  if (!since) {
    return { changed: false, waitedMs: 0, documentId: current, reason: 'no-baseline' };
  }
  if (current && current !== since) {
    return { changed: true, waitedMs: 0, documentId: current };
  }
  while (Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    current = await refs.currentDocumentId(tabId).catch(() => null);
    if (current && current !== since) {
      return { changed: true, waitedMs: Date.now() - started, documentId: current };
    }
  }
  return { changed: false, waitedMs: Date.now() - started, documentId: current };
}

/**
 * Wait until no request is in flight for `quietMs`.
 *
 * Network is enabled only for the duration: leaving it on would record every request the
 * person's own browsing makes, which is not this tool's business.
 */
// A request open longer than this is a stream (SSE, long-poll), not page loading: a
// realtime app keeps one open forever, and counting it would make "idle" unreachable.
const LONG_LIVED_REQUEST_MS = 10_000;

async function waitForNetworkQuiet(tabId, timeoutMs, quietMs) {
  const started = Date.now();
  const open = new Map(); // requestId -> { at, stream }
  let lastChange = Date.now();
  const listener = (source, method, params) => {
    if (source?.tabId !== tabId) return;
    if (method === 'Network.requestWillBeSent') {
      open.set(params?.requestId, { at: Date.now(), stream: params?.type === 'EventSource' });
      lastChange = Date.now();
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      if (open.delete(params?.requestId)) lastChange = Date.now();
    }
  };
  const counts = () => {
    let busy = 0;
    let longLived = 0;
    const now = Date.now();
    for (const r of open.values()) {
      if (r.stream || now - r.at > LONG_LIVED_REQUEST_MS) longLived += 1;
      else busy += 1;
    }
    return { busy, longLived };
  };
  await dbg.sendCommand(tabId, 'Network.enable').catch(() => {});
  chrome.debugger.onEvent.addListener(listener);
  try {
    while (Date.now() - started < timeoutMs) {
      const quietFor = Date.now() - lastChange;
      const { busy, longLived } = counts();
      if (busy === 0 && quietFor >= quietMs) {
        return { ok: true, waitedMs: Date.now() - started, matched: { inFlight: 0, quietMs, ignoredLongLived: longLived } };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const { busy, longLived } = counts();
    return {
      ok: false,
      waitedMs: Date.now() - started,
      matched: { inFlight: busy, quietMs, ignoredLongLived: longLived, timedOut: true },
    };
  } finally {
    chrome.debugger.onEvent.removeListener(listener);
    await dbg.sendCommand(tabId, 'Network.disable').catch(() => {});
  }
}

/**
 * Answer an HTTP basic-auth challenge while navigating.
 *
 * Measured (phase 20 spike): Fetch.enable with handleAuthRequests: true is the switch that
 * matters - without it the challenge is never reported and the page just sits behind a 401.
 * With it, Fetch.authRequired arrives with the scheme and realm, and continueWithAuth
 * completes the load.
 *
 * The credentials are not logged and not echoed: audit keeps only argsHash (it never stores
 * args), and the log line records the length of the username, not the username.
 */
async function pageAuth({ tabId, url, username, password, timeoutMs = 15000 } = {}) {
  const started = Date.now();
  if (typeof url !== 'string' || !/^https?:/i.test(url)) {
    throw new ShellError(ERR.BAD_ARGS, 'page_auth needs an http(s) url.');
  }
  if (typeof username !== 'string' || typeof password !== 'string') {
    throw new ShellError(ERR.BAD_ARGS, 'page_auth needs username and password as strings.');
  }
  const { id } = await action('page_auth', { tabId, args: { url } });

  // Arm first, then navigate: Fetch.enable is awaited, so the interceptor is live before
  // the request that carries the challenge exists.
  const armed = await auth.armAuth(id, { username, password, origin: new URL(url).origin, timeoutMs }, dbg.sendCommand);
  try {
    await pageNavigate({ tabId: id, url }).catch(() => null);
    const outcome = await armed.outcome;
    return await finishAuth({ id, url, username, timeoutMs, outcome, started });
  } finally {
    await armed.disarm();
  }
}

/** Turn whatever the auth run saw into the tool's answer. Never claims more than measured. */
async function finishAuth({ id, url, username, timeoutMs, outcome, started }) {
  if (outcome.state === 'other-origin') {
    const seen = outcome.run?.refused ?? {};
    throw new ShellError(
      ERR.BAD_ARGS,
      seen.source === 'Proxy'
        ? 'A proxy asked for credentials; page_auth answers only the site, so nothing was sent.'
        : `The credentials are for ${new URL(url).origin}, but ${seen.origin ?? 'another origin'} asked for them ` +
          '(a redirect?). Nothing was sent; call page_auth with that url if it is the right site.',
      { tabId: id, url, challengedBy: seen.origin ?? null, source: seen.source ?? null },
    );
  }
  if (outcome.state === 'CancelAuth' || outcome.state === 'rejected') {
    throw new ShellError(ERR.BAD_ARGS, `The server rejected those credentials (${outcome.run?.challenged?.realm ?? 'no realm'}).`, {
      tabId: id,
      realm: outcome.run?.challenged?.realm ?? null,
    });
  }
  if (outcome.timedOut) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `No auth challenge arrived for ${url} within ${timeoutMs} ms. The page may not need credentials, ` +
        'or it uses a form instead of HTTP auth. ' +
        `Fetch events seen: ${JSON.stringify([...new Set(outcome.run?.seen ?? [])])}.`,
      { tabId: id, url, seen: [...new Set(outcome.run?.seen ?? [])] },
    );
  }
  if (!outcome.run?.answered) {
    throw new ShellError(ERR.BAD_ARGS, 'The load finished without an auth challenge; nothing was authenticated.', { tabId: id, url });
  }

  const where = await refs.inject(id, () => ({ url: location.href, title: document.title }), []).catch(() => null);
  await logOk('page_auth', { tabId: id, url }, started, {
    // Never the username itself: it can be an email, and the log is readable.
    usernameLength: username.length,
    realm: outcome.run?.challenged?.realm ?? null,
  });
  return {
    ok: true,
    tabId: id,
    url: where?.url ?? url,
    title: where?.title ?? null,
    realm: outcome.run?.challenged?.realm ?? null,
    scheme: outcome.run?.challenged?.scheme ?? null,
    answered: outcome.run?.answered ?? 0,
  };
}

/**
 * Say, honestly, that a site permission cannot be granted from here.
 *
 * Not a stub that silently succeeds: Browser.grantPermissions is browser-level and this
 * session does not have that domain, so the answer is UNSUPPORTED with the reason and what
 * to do instead.
 */
async function pagePermission({ tabId, permission } = {}) {
  const started = Date.now();
  const refusal = auth.permissionRefusal(permission);
  const { id } = await action('page_permission', { tabId, args: { permission } });
  await logOk('page_permission', { tabId: id, permission }, started, { unsupported: true });
  return { ...refusal, tabId: id };
}

async function pageSnapshot({ tabId, budgetMs, maxDepth, maxNodes } = {}) {
  const started = Date.now();
  const { id } = await action('page_snapshot', { tabId, args: { budgetMs, maxDepth, maxNodes }, needsAttach: false });
  const snap = await refs.snapshot(id, { budgetMs, maxDepth, maxNodes });
  await logOk('page_snapshot', { tabId: id }, started, { elements: snap.outline.length });
  return snap;
}

async function pageScreenshot({ tabId, ref, scale = 1, fullPage = false, format = 'jpeg', quality = 80, maxWidth = 1600 } = {}) {
  const started = Date.now();
  const { id } = await action('page_screenshot', { tabId, args: { ref, fullPage } });

  if (fullPage && ref) {
    // A clipped element and "the whole page" are different pictures; asking for both is a
    // question with no answer, so it is refused rather than silently resolved one way.
    throw new ShellError(ERR.BAD_ARGS, 'page_screenshot takes either ref or fullPage, not both.');
  }

  if (fullPage) {
    const shot = await captureFullPage(id, { scale, format, quality, maxWidth });
    await logOk('page_screenshot', { tabId: id, ref: null }, started, { fullPage: true, height: shot.contentHeight });
    return shot;
  }

  let clip;
  if (ref) {
    const resolved = await refs.resolve(id, ref);
    clip = { x: resolved.box.x, y: resolved.box.y, width: resolved.box.w, height: resolved.box.h };
  }
  const shot = await capture(id, { clip, scale, format, quality, maxWidth });
  await logOk('page_screenshot', { tabId: id, ref }, started);
  return shot;
}

/**
 * Print the page to PDF.
 *
 * Chrome's print preview is a WebUI, so no click reaches it (phase 20 records that as a
 * non-goal). Page.printToPDF is the same rendering without the UI, which is the only honest
 * way to offer "print this page".
 *
 * The bytes are returned, not written anywhere: writing a file is the person's decision, and
 * this tool has no download path it could trust (measured in phase 18: a tab session cannot
 * choose one).
 */
async function pagePdf({ tabId, paperFormat = 'A4', landscape = false, printBackground = true, scale = 1 } = {}) {
  const started = Date.now();
  const { id } = await action('page_pdf', { tabId });
  const pdf = await capturePdf(id, { paperFormat, landscape, printBackground, scale });
  // Size only: a PDF of someone's page can contain anything, and the log is readable.
  await logOk('page_pdf', { tabId: id, paperFormat }, started, { bytes: pdf.bytes });
  return { ok: true, tabId: id, ...pdf };
}

/**
 * Read or write the page's clipboard.
 *
 * Through the page, not the panel: what the person pastes elsewhere has to be what the page
 * saw. Reads come back wrapped as untrusted data - a clipboard can carry instructions as
 * easily as a reset code, and the agent must treat both as data.
 */
async function pageClipboard({ tabId, action: mode, text } = {}) {
  const started = Date.now();
  if (mode !== 'read' && mode !== 'write') {
    throw new ShellError(ERR.BAD_ARGS, 'page_clipboard needs action to be "read" or "write".');
  }
  if (mode === 'write' && typeof text !== 'string') {
    throw new ShellError(ERR.BAD_ARGS, 'page_clipboard with action "write" needs text.');
  }

  // `mode`, not `action`: the parameter would shadow the module's action() wrapper, and
  // that is how this failed the first time it ran.
  const { id } = await action('page_clipboard', { tabId, args: { action: mode } });
  await holdLease('page_clipboard');
  const result =
    mode === 'read'
      ? await clipboard.readClipboard(dbg.sendCommand, id)
      : await clipboard.writeClipboard(dbg.sendCommand, id, text);

  // Length only. Clipboard contents are the person's, and this log is readable.
  await logOk('page_clipboard', { tabId: id, action: mode }, started, { chars: result.chars });
  return { ...result, tabId: id, action: mode };
}

function isSubmitTarget(resolved) {
  if (!resolved) return false;
  const form = resolved.form ?? {};
  const tag = resolved.tag;
  if (tag === 'button' && resolved.role === 'button') {
    return /submit|send|pay|buy|delete|confirm/i.test(resolved.name ?? '');
  }
  return form.type === 'submit' || form.type === 'image';
}

async function pageClick({ tabId, ref, x, y, button = 'left', clickCount = 1, modifiers = [], confirm } = {}) {
  const started = Date.now();
  const hasRef = typeof ref === 'string' && ref.length > 0;
  const hasPoint = Number.isFinite(x) && Number.isFinite(y);
  if (hasRef === hasPoint) {
    throw new ShellError(ERR.BAD_ARGS, 'page_click takes either a ref or {x, y} - exactly one.');
  }
  const { id } = await action('page_click', { tabId, args: { ref, x, y } });
  await holdLease('page_click');

  let point = { x, y };
  let resolved = null;
  if (hasRef) {
    resolved = await refs.resolve(id, ref);
    point = resolved.center;
    // `resolve` scrolls the element into view; if it still is not there, refuse
    // rather than dispatch a click into empty space and report success.
    if (resolved.inViewport === false) {
      throw new ShellError(
        ERR.BAD_ARGS,
        `Ref ${ref} is still outside the viewport after scrolling; nothing was clicked.`,
        { tabId: id, ref },
      );
    }

    // Is the thing being clicked actually on top at that point?
    //
    // Measured: a click dispatched at a link's centre reported that link, but another element
    // drawn over it received the click - the coordinate was right and the report was wrong.
    // A sticky bar, a cookie banner or two stacked links all produce that, and the agent has no
    // way to tell from "clicked <name>" that a different thing happened.
    const hitCheck = await refs.inject(id, hitTarget, [{ ref, documentId: null }]).catch(() => null);
    // A point that reaches the target is used instead of the raw centre: on a real page the
    // centre was under a sticky header while the rest of the link was clickable.
    if (hitCheck?.ok && hitCheck.reaches && Number.isFinite(hitCheck.x)) {
      point = { x: hitCheck.x, y: hitCheck.y };
    }
    if (hitCheck?.ok && hitCheck.reaches === false) {
      const covering = hitCheck.hit;
      await push({
        step: 'action',
        tool: 'page_click',
        outcome: 'refused',
        code: 'COVERED',
        message: `ref ${ref} is covered by <${covering?.tag ?? 'element'}>`,
      });
      throw new ShellError(
        ERR.BAD_ARGS,
        `Ref ${ref} ("${hitCheck.target?.name ?? resolved.name ?? resolved.tag}") is covered at its centre by ` +
          `<${covering?.tag ?? 'an element'}>${covering?.name ? ` "${covering.name}"` : ''}` +
          `${covering?.id ? ` (#${covering.id})` : ''}; clicking would hit that instead. ` +
          'Scroll it clear, dismiss the overlay, or click the covering element deliberately by coordinate.',
        { tabId: id, ref, covered: covering },
      );
    }
  }

  // A click by coordinates is classified by what is under the point, so it cannot
  // be used to press a submit button without the confirmation a ref click gets.
  let classified = resolved;
  if (!hasRef) {
    const under = await refs.inject(id, hitTest, [{ x, y }]).catch(() => null);
    if (under?.control) {
      classified = { tag: under.control.tag, role: under.control.role, name: under.control.name, form: { type: under.control.type } };
    }
  }

  // Submit-shaped clicks wait for the person when their policy asks for it.
  let confirmed = null;
  if (confirm !== false && isSubmitTarget(classified)) {
    const answer = await requestConfirm({
      tabId: id,
      kind: 'submit-click',
      summary: `Click "${classified.name || classified.tag}" - this looks like it submits something.`,
    });
    if (!answer.allowed) {
      await push({ step: 'action', tool: 'page_click', outcome: 'refused', code: ERR.NEEDS_CONFIRM, message: answer.reason });
      throw new ShellError(ERR.NEEDS_CONFIRM, `Not confirmed (${answer.reason}); nothing was clicked.`);
    }
    confirmed = confirmedFrom(answer);
  } else if (confirm === false && isSubmitTarget(classified)) {
    confirmed = 'approved-earlier';
  }

  // Measured before the glide, to compare with the viewport just before dispatch.
  const geometry = () => refs.inject(id, () => ({ w: window.innerWidth, h: window.innerHeight }), []).catch(() => null);
  const atResolve = await geometry();

  // Cursor glides to the target, then holds 120 ms so the user sees where the
  // click is going before it happens.
  const actionLabel = `${button === 'left' ? 'Click' : `${button[0].toUpperCase()}${button.slice(1)} click`}` +
    `${clickCount > 1 ? ` ×${clickCount}` : ''}${resolved?.name ? ` "${clip(resolved.name, 28)}"` : ''}`;
  await showAt(id, { x: point.x, y: point.y, mode: 'glide', state: 'running', pressed: false, action: actionLabel });
  await sleep(120);
  // Announce the press before dispatching, and mark the button as held: the
  // overlay then recognises the pointerdown/up that follow as the agent's own even
  // if IPC pushes them past the 80 ms dispatch window. Without `holding`, a click
  // whose events arrive late was classified as the person taking over, and the
  // *next* click was refused with LEASE_LOST. Measured as a flaky first-click on
  // Chrome 159 when the gate ran under load.
  await showAt(id, { x: point.x, y: point.y, mode: 'immediate', pressed: true, holding: true });
  await agentWindow(id);

  // Guard against a viewport that changes between resolving the ref and
  // dispatching the click. Measured on a real page: the side panel opened, the
  // window narrowed by ~250 px, and the click went to the old coordinate - landing
  // on empty space while the tool reported success. A resize before dispatch
  // re-resolves first, so the one click goes to the right place.
  //
  // A resize after the click is not retried: the click itself is the usual cause (a
  // button that goes full screen or opens a panel), and clicking again pressed it a
  // second time. It is reported instead.
  const clickOnce = () => withAction(id, () => input.click(id, { x: point.x, y: point.y, button, clickCount, modifiers }));
  const differs = (a, b) => a && b && (a.w !== b.w || a.h !== b.h);

  let result;
  let movedBeforeClick = false;
  try {
    const before = await geometry();
    if (differs(atResolve, before) && hasRef) {
      const fresh = await refs.resolve(id, ref);
      point = fresh.center;
      movedBeforeClick = true;
      await showAt(id, { x: point.x, y: point.y, mode: 'immediate', pressed: true, holding: true });
      await push({ step: 'click-re-resolved', tabId: id, reason: 'viewport-resized', from: atResolve, to: before });
    }
    result = await clickOnce();
    const after = await geometry();
    if (movedBeforeClick) result.reResolvedAfterResize = true;
    if (differs(before, after)) result.viewportChanged = true;
  } finally {
    await cursor(id, { pressed: false, holding: false }).catch(() => {});
  }
  await logOk('page_click', { tabId: id, ref }, started, { x: point.x, y: point.y });
  return {
    ...result,
    ref: ref ?? null,
    target: resolved ? { tag: resolved.tag, name: resolved.name } : null,
    ...(confirmed ? { confirmed } : {}),
  };
}

async function pageType({ tabId, ref, text, submit = false, perKey = false, replace = false, confirm } = {}) {
  const started = Date.now();
  if (!ref) throw new ShellError(ERR.BAD_ARGS, 'page_type needs a ref');
  if (typeof text !== 'string') throw new ShellError(ERR.BAD_ARGS, 'page_type needs text');
  const { id } = await action('page_type', { tabId, args: { ref, length: text.length } });
  await holdLease('page_type');

  const resolved = await refs.resolve(id, ref);
  const verdict = assertTypeable(resolved.form ?? {});
  if (!verdict.ok) {
    await push({
      step: 'action',
      tool: 'page_type',
      outcome: 'refused',
      code: ERR.SENSITIVE,
      message: verdict.message,
      reasons: verdict.reasons,
    });
    throw new ShellError(ERR.SENSITIVE, verdict.message, { reasons: verdict.reasons, ref });
  }

  // The field has to be reachable at the point the click will land on.
  //
  // Measured: typing into an input covered by an overlay reported ok:true, the click landed on
  // the overlay, and nothing was typed. The old result named the input because that is what was
  // resolved, not because that is what received the click.
  const hitCheck = await refs.inject(id, hitTarget, [{ ref, documentId: null }]).catch(() => null);
  if (hitCheck?.ok && hitCheck.reaches === false) {
    const covering = hitCheck.hit;
    await push({
      step: 'action',
      tool: 'page_type',
      outcome: 'refused',
      code: 'COVERED',
      message: `ref ${ref} is covered by <${covering?.tag ?? 'element'}>`,
    });
    throw new ShellError(
      ERR.BAD_ARGS,
      `Ref ${ref} is covered by <${covering?.tag ?? 'an element'}>` +
        `${covering?.name ? ` "${covering.name}"` : ''}; nothing was typed, because the click ` +
        'would land on that element instead. Dismiss the overlay or scroll the field clear.',
      { tabId: id, ref, covered: covering },
    );
  }

  // date, time, month, week, datetime-local, color and range ignore typed input: the
  // platform sanitises the value and page_type used to report ok with the field still
  // empty. Those types take the value path, which reads back what the field kept.
  const valuePath = await setValueInput(id, { ref, form: resolved.form ?? {}, text });
  if (valuePath) {
    await logOk('page_type', { tabId: id, ref, length: text.length }, started, { valueType: valuePath.type });
    return { ...valuePath, submitted: false };
  }

  let confirmed = null;
  if (submit && confirm !== false) {
    const answer = await requestConfirm({
      tabId: id,
      kind: 'type-submit',
      summary: `Type ${text.length} characters and submit.`,
    });
    if (!answer.allowed) {
      await push({ step: 'action', tool: 'page_type', outcome: 'refused', code: ERR.NEEDS_CONFIRM, message: answer.reason });
      throw new ShellError(ERR.NEEDS_CONFIRM, `Not confirmed (${answer.reason}); nothing was typed.`);
    }
    confirmed = confirmedFrom(answer);
  } else if (submit) {
    confirmed = 'approved-earlier';
  }

  // Click where the hit test found the field reachable (it may have scrolled it clear of
  // a sticky header), not at the centre resolved before that.
  const point =
    hitCheck?.ok && hitCheck.reaches && Number.isFinite(hitCheck.x)
      ? { x: hitCheck.x, y: hitCheck.y }
      : { x: resolved.center.x, y: resolved.center.y };
  await showAt(id, {
    x: point.x,
    y: point.y,
    mode: 'glide',
    state: 'running',
    action: `Type ${text.length} char${text.length === 1 ? '' : 's'}${submit ? ' and submit' : ''}`,
  });
  await sleep(120);
  await agentWindow(id);
  await showAt(id, { x: point.x, y: point.y, mode: 'immediate', pressed: true, holding: true });
  let result;
  try {
    result = await withAction(id, async () => {
      await input.click(id, point);
      await assertFocusIsTarget(id, ref);
      // `replace` selects what is already in the field before typing.
      //
      // Without it, insertText lands at the caret and the old value stays. Measured
      // on Wikipedia's search box: typing "Chrome DevTools Protocol" into a field that
      // already held text produced "ProtocoChrome Chrome DevTools Protocol", because
      // each attempt inserted at wherever the click had put the caret. A person would
      // select all first; the agent had no way to ask for that.
      if (replace) {
        // The field is focused by the click above, so a modifier+A reaches it without
        // needing another element lookup.
        // Report what has focus (so a wrong element is named, not silently mangled),
        // then clear it through the same CDP session that will type. See
        // input.clearField for the two routes that were measured and did not work.
        const focused = await refs.inject(id, selectAllInFocus, []).catch(() => null);
        if (!focused?.ok) {
          throw new ShellError(
            ERR.BAD_ARGS,
            `replace needs an editable field; found ${focused?.tag ?? focused?.reason ?? 'nothing focused'}`,
            { tabId: id, ref },
          );
        }
        await input.clearField(id, focused.length);
        await sleep(30);
      }
      return input.type(id, text, { perKey });
    });
  } finally {
    await cursor(id, { pressed: false, holding: false }).catch(() => {});
  }
  await cursor(id, { pressed: false });
  // Read back, so "typed" means the field holds the text, not that keys were sent.
  const after = await refs.inject(id, focusedField, [{ ref, expectText: text, replace }]).catch(() => null);
  let submitOutcome = null;
  if (submit) submitOutcome = await pressEnterAndObserve(id);
  await logOk('page_type', { tabId: id, ref, length: text.length }, started, { submit, submitted: submitOutcome?.submitted });
  return {
    ...result,
    valueMatches: after?.ok ? after.valueMatches : null,
    submitted: submitOutcome ? submitOutcome.submitted : false,
    ...(confirmed ? { confirmed } : {}),
    ...(submitOutcome ? { submitEvidence: submitOutcome.evidence, ...(submitOutcome.note ? { reason: 'no-effect', note: submitOutcome.note } : {}) } : {}),
    target: { tag: resolved.tag, name: resolved.name },
  };
}

/**
 * Refuse to type unless focus landed on the field the agent named, and that field is
 * not sensitive. The resolved element was checked before the click; this checks the
 * element that will actually receive the keystrokes (a label, a wrapper or a page script
 * can move focus somewhere else).
 */
async function assertFocusIsTarget(tabId, ref) {
  const focus = await refs.inject(tabId, focusedField, [{ ref }]).catch(() => null);
  if (!focus?.ok) {
    throw new ShellError(
      ERR.FOCUS_MISMATCH,
      `Nothing took focus after clicking ref ${ref}, so nothing was typed. Use the ref of the input itself.`,
      { tabId, ref },
    );
  }
  const verdict = assertTypeable(focus.facts);
  if (!verdict.ok) {
    await push({ step: 'action', tool: 'page_type', outcome: 'refused', code: ERR.SENSITIVE, message: verdict.message, reasons: verdict.reasons });
    throw new ShellError(ERR.SENSITIVE, `${verdict.message} Focus moved to it from ref ${ref}.`, { reasons: verdict.reasons, ref });
  }
  if (!focus.related || !focus.editable) {
    const where = `<${focus.focused.tag}>${focus.focused.name ? ` "${focus.focused.name}"` : ''}`;
    throw new ShellError(
      ERR.FOCUS_MISMATCH,
      focus.related
        ? `Ref ${ref} took focus but is not editable (${where}), so nothing was typed. Use the ref of the text field.`
        : `Clicking ref ${ref} put focus on ${where}, which is a different element, so nothing was typed.`,
      { tabId, ref, focused: focus.focused },
    );
  }
}

/**
 * Press Enter and report what it did, not that it was pressed.
 *
 * Evidence is a submit event, a new document, or a URL change within a second. A page
 * that handles Enter in script without any of those may still have acted, so the
 * absence of evidence is reported as such rather than as a failure.
 */
async function pressEnterAndObserve(tabId) {
  const beforeDoc = await refs.currentDocumentId(tabId).catch(() => null);
  const beforeUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url ?? null;
  await refs
    .inject(tabId, () => {
      globalThis.__casSubmitSeen = false;
      document.addEventListener('submit', () => { globalThis.__casSubmitSeen = true; }, { capture: true, once: true });
      return true;
    }, [])
    .catch(() => null);
  await input.key(tabId, { key: 'Enter' });
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    await sleep(100);
    const doc = await refs.currentDocumentId(tabId).catch(() => null);
    if (doc && beforeDoc && doc !== beforeDoc) return { submitted: true, evidence: 'navigation' };
    const url = (await chrome.tabs.get(tabId).catch(() => null))?.url ?? null;
    if (url && beforeUrl && url !== beforeUrl) return { submitted: true, evidence: 'url-change' };
    const seen = await refs.inject(tabId, () => globalThis.__casSubmitSeen === true, []).catch(() => false);
    if (seen) return { submitted: true, evidence: 'submit-event' };
  }
  return {
    submitted: false,
    evidence: 'none',
    note: 'Enter was pressed, but no form submit, navigation or URL change followed within 1 s. ' +
      'A page that handles Enter in script may still have acted: check the page.',
  };
}

/**
 * Input types whose value cannot be typed, and the shape each one wants.
 *
 * Measured: page_type into input[type=date] returned ok and left value at "". The
 * platform sanitises those values itself, so a plain insertText is silently dropped.
 * Each entry is a validator plus a hint, so a bad value is refused with the shape it
 * should have been, not with "invalid input".
 */
const VALUE_INPUT_TYPES = {
  date: {
    pattern: /^\d{4}-\d{2}-\d{2}$/,
    hint: 'yyyy-mm-dd, e.g. 2026-12-25',
  },
  time: {
    pattern: /^\d{2}:\d{2}(:\d{2})?$/,
    hint: 'HH:mm or HH:mm:ss, e.g. 09:30',
  },
  month: {
    pattern: /^\d{4}-\d{2}$/,
    hint: 'yyyy-mm, e.g. 2026-12',
  },
  week: {
    pattern: /^\d{4}-W\d{2}$/,
    hint: 'yyyy-Www, e.g. 2026-W51',
  },
  'datetime-local': {
    pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/,
    hint: 'yyyy-mm-ddTHH:mm, e.g. 2026-12-25T09:30',
  },
  color: {
    pattern: /^#[0-9a-fA-F]{6}$/,
    hint: '#rrggbb, e.g. #2e7db2',
  },
};

/**
 * Set a value on an input whose value cannot be typed, then check what it kept.
 *
 * The read-back is the whole point: the platform quietly discards a value out of range,
 * so "I set it" and "it is set" are different claims and only the second one is true.
 */
async function setValueInput(id, { ref, form, text }) {
  const type = String(form?.type ?? '').toLowerCase();
  const rule = VALUE_INPUT_TYPES[type];
  const isRange = type === 'range';

  if (!rule && !isRange) return null;

  let wanted = text;

  if (isRange) {
    if (!Number.isFinite(Number(text))) {
      throw new ShellError(ERR.BAD_ARGS, `page_type needs a number for a range input; got ${JSON.stringify(text)}.`, { ref });
    }
  } else if (!rule.pattern.test(text.trim())) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `input[type=${type}] needs ${rule.hint}; got ${JSON.stringify(text)}. Typing cannot set this field, so the value must be exact.`,
      { ref, type },
    );
  } else {
    wanted = text.trim();
  }

  const outcome = await refs.inject(id, setFormValue, [{ ref, documentId: null, value: wanted, clamp: isRange }]);
  if (!outcome?.ok) {
    throw new ShellError(ERR.STALE_REF, `Could not set the value (${outcome?.reason ?? 'unknown'}).`, { ref, reason: outcome?.reason });
  }

  // A date outside min/max is kept by the input but marked invalid - measured: the value
  // stays and validity.valid goes false. Keeping it and saying ok would be the same
  // silent success this path exists to remove, so an invalid value is a refusal.
  if (!isRange && outcome.valid === false) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `input[type=${type}] rejected ${JSON.stringify(wanted)} as invalid` +
        `${outcome.min ? `; min ${outcome.min}` : ''}${outcome.max ? `, max ${outcome.max}` : ''}` +
        `${outcome.step ? `, step ${outcome.step}` : ''}.`,
      { ref, type, min: outcome.min, max: outcome.max, step: outcome.step },
    );
  }

  // What the field kept, not what was sent. A range snaps to its step grid, which the
  // page reported as `wanted`, so that is what the comparison uses.
  const expected = isRange ? String(outcome.wanted) : String(wanted);
  if (String(outcome.value) !== expected) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `input[type=${type}] refused ${JSON.stringify(wanted)} and now holds ${JSON.stringify(outcome.value)}` +
        `${outcome.min ? `; min ${outcome.min}` : ''}${outcome.max ? `, max ${outcome.max}` : ''}` +
        `${outcome.valid === false ? ' (validity.valid is false)' : ''}.`,
      { ref, type, min: outcome.min, max: outcome.max, valid: outcome.valid },
    );
  }

  return {
    ok: true,
    ref,
    type,
    value: outcome.value,
    previous: outcome.before,
    clamped: Boolean(outcome.clamped),
    target: { tag: 'input', name: `input[type=${type}]` },
  };
}

/**
 * Choose an option in a <select>.
 *
 * The popup a person sees is drawn by the browser, not the DOM, so clicking an option
 * is impossible: measured, an option ref is null, and focus + ArrowDown + Enter leaves
 * the value where it was. This sets the selection and fires input + change, then
 * reports the selection the page ended up with.
 */
async function pageSelect({ tabId, ref, value, label, values, index, replace = true } = {}) {
  const started = Date.now();
  if (!ref) throw new ShellError(ERR.BAD_ARGS, 'page_select needs a ref');
  const given = [value, label, index, values].filter((v) => v !== undefined && v !== null);
  if (given.length === 0) {
    throw new ShellError(ERR.BAD_ARGS, 'page_select needs one of value, label, values or index.');
  }
  if (given.length > 1) {
    throw new ShellError(ERR.BAD_ARGS, 'page_select takes exactly one of value, label, values or index.');
  }

  const { id } = await action('page_select', { tabId, args: { ref } });
  await holdLease('page_select');
  const resolved = await refs.resolve(id, ref);
  // An expiry month or a card type is payment data like the number itself.
  const verdict = assertTypeable(resolved.form ?? {});
  if (!verdict.ok) {
    await push({ step: 'action', tool: 'page_select', outcome: 'refused', code: ERR.SENSITIVE, message: verdict.message });
    throw new ShellError(ERR.SENSITIVE, verdict.message.replace('Type it yourself', 'Choose it yourself'), { ref, reasons: verdict.reasons });
  }

  await showAt(id, {
    x: resolved.center.x,
    y: resolved.center.y,
    mode: 'glide',
    state: 'running',
    action: 'Select an option',
  });

  const by = values !== undefined ? 'values' : label !== undefined ? 'label' : index !== undefined ? 'index' : 'value';
  let outcome;

  if (by === 'values') {
    if (!Array.isArray(values) || values.length === 0) {
      throw new ShellError(ERR.BAD_ARGS, 'page_select needs a non-empty values array.');
    }
    // One call, all values checked before any is selected.
    outcome = await refs.inject(id, selectOption, [{ ref, documentId: null, by: 'values', wanted: values, replace }]);
  } else {
    outcome = await refs.inject(id, selectOption, [{ ref, documentId: null, by: by === 'index' ? 'index' : by, wanted: by === 'index' ? index : by === 'label' ? label : value, replace }]);
  }

  if (!outcome?.ok) {
    // An agent reads this message; a 250-option picker turned it into 1470 characters of
    // option names, measured. Twelve with a count says what is there without eating the
    // context the agent needs to decide anything else.
    const all = outcome?.offered ?? [];
    const shown = all.slice(0, 12).map((o) => `${JSON.stringify(o.value)}=${JSON.stringify(o.label)}`);
    const offered = all.length > shown.length
      ? `${shown.join(', ')}, and ${all.length - shown.length} more`
      : shown.join(', ');
    const reasons = {
      'no-such-option': 'no option matches',
      'no-such-index': 'there is no option at that index',
      'option-disabled': 'that option is disabled',
      'ambiguous-label': 'more than one option has that label; use value or index',
      'not-multiple': 'this select takes one value, not several',
      'not-a-select': 'that element is not a select',
      'select-disabled': 'the select is disabled',
      'stale-ref': 'the ref is stale; take a new snapshot',
      'detached': 'the element left the document',
    };
    const asked = by === 'index' ? `index ${index}` : by === 'values' ? values.join(', ') : String(by === 'label' ? label : value);
    throw new ShellError(
      ERR.BAD_ARGS,
      `page_select: ${reasons[outcome?.reason] ?? outcome?.reason ?? 'failed'} for ${JSON.stringify(asked)}` +
        `${offered ? `. Options: ${offered}` : ''}`,
      { ref, reason: outcome?.reason ?? null, offered: outcome?.offered ?? [], asked },
    );
  }

  await logOk('page_select', { tabId: id, ref }, started, { values: outcome.values?.length ?? 1 });
  return {
    ok: true,
    tabId: id,
    ref,
    multiple: Boolean(outcome.multiple),
    values: outcome.values,
    labels: outcome.labels,
    indexes: outcome.index,
    // Kept so a caller with one value does not have to index into arrays.
    value: outcome.values?.[0] ?? null,
    label: outcome.labels?.[0] ?? null,
  };
}

async function pageKey({ tabId, key, code, modifiers = [] } = {}) {
  const started = Date.now();
  const { id } = await action('page_key', { tabId, args: { key, modifiers } });
  await holdLease('page_key');
  await agentWindow(id);
  const keyLabel = `Press ${modifiers.length ? `${modifiers.join('+')}+` : ''}${key}`;
  const target = await tabs.getTarget().catch(() => null);
  if (target?.tabId) {
    await tell(id, { type: 'agent-cursor', action: keyLabel }).catch(() => {});
  }
  const result = await withAction(id, () => input.key(id, { key, code, modifiers }));
  await logOk('page_key', { tabId: id, key }, started);
  return result;
}

async function pageDrag({ tabId, points, stepDelayMs = 9 } = {}) {
  const started = Date.now();
  if (!Array.isArray(points) || !points.length) throw new ShellError(ERR.BAD_ARGS, 'page_drag needs points');
  const { id } = await action('page_drag', { tabId, args: { points: points.length } });
  await holdLease('page_drag');

  // A press on a draggable element starts an HTML5 drag, which needs the drag path.
  // One CDP evaluation, not a script injection: the check runs before the press, and
  // a drag that starts late is a drag a person can mistake for idle.
  const probe = await dbg
    .sendCommand(id, 'Runtime.evaluate', {
      expression: `(() => {
        let el = document.elementFromPoint(${Number(points[0].x)}, ${Number(points[0].y)});
        while (el && el.shadowRoot) {
          const inner = el.shadowRoot.elementFromPoint(${Number(points[0].x)}, ${Number(points[0].y)});
          if (!inner || inner === el) break;
          el = inner;
        }
        for (; el && el.nodeType === 1; el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null) {
          if (el.getAttribute('draggable') === 'true') return true;
        }
        return false;
      })()`,
      returnByValue: true,
    })
    .catch(() => null);
  const startsHtml5 = probe?.result?.value === true;

  const result = await withAction(id, () =>
    input.drag(id, points, {
      stepDelayMs,
      html5: Boolean(startsHtml5),
      onPoint: async (p) => {
        await showAt(id, {
          x: p.x,
          y: p.y,
          mode: 'immediate',
          state: 'running',
          pressed: true,
          holding: true,
          action: 'Drag',
        });
      },
    }),
  );

  if (result.aborted) {
    await cursor(id, { pressed: false, holding: false }).catch(() => {});
    await overlayState(id, { state: 'paused', label: LABELS.PAUSED_BY_USER });
    await push({ step: 'action', tool: 'page_drag', outcome: 'aborted', code: ERR.LEASE_LOST, at: result.at });
  } else {
    await cursor(id, { pressed: false, holding: false });
    await logOk('page_drag', { tabId: id, points: points.length }, started);
  }
  return result;
}

async function pageScroll({ tabId, x, y, deltaX = 0, deltaY = 600, ref } = {}) {
  const started = Date.now();
  const { id } = await action('page_scroll', { tabId, args: { x, y, deltaY, ref } });
  await holdLease('page_scroll');
  let point = { x, y };
  if (ref) {
    const resolved = await refs.resolve(id, ref);
    point = resolved.center;
  }
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new ShellError(ERR.BAD_ARGS, 'page_scroll needs x and y (or a ref)');
  }
  // The tooltip is honest about direction, and the result is honest about whether
  // anything moved. An icon claiming "Scroll down" over a page that did not scroll
  // is the same bug one layer up.
  const scrollLabel =
    `Scroll ${deltaY < 0 ? 'up' : deltaY > 0 ? 'down' : ''}` +
    `${deltaX ? `${deltaY ? ' ' : ''}${deltaX < 0 ? 'left' : 'right'}` : ''} ${Math.abs(deltaY || deltaX)}px`.replace(/\s+/g, ' ');
  await showAt(id, { x: point.x, y: point.y, mode: 'glide', state: 'running', action: scrollLabel });
  await agentWindow(id);

  // Dispatch the wheel through CDP first (it is what a real wheel does and it makes
  // the page's own handlers run), then verify with a page-side scroll that can
  // reach nested scrollers and measure the result.
  const result = await withAction(id, async () => {
    // Capture before dispatching the wheel, then compare after it. Two injections,
    // because one cannot tell the wheel's effect from the fallback's.
    const before = await refs.inject(id, scrollSnapshot, []).catch(() => null);
    await input.scroll(id, { x: point.x, y: point.y, deltaX, deltaY }).catch(() => null);
    const verdict = await refs.inject(id, scrollApply, [{ before, x: point.x, y: point.y, deltaX, deltaY }]);
    return verdict ?? { scrolled: false, reason: 'verification-unavailable' };
  });

  if (!result.scrolled) {
    // Not an error the agent should retry blindly: it is information.
    await cursor(id, { action: 'No movement' }).catch(() => {});
    await logOk('page_scroll', { tabId: id, deltaY }, started, { scrolled: false });
    return { ok: true, ...result, tabId: id };
  }
  await logOk('page_scroll', { tabId: id, deltaY }, started, { scrolled: true, where: result.where });
  return { ok: true, tabId: id, ...result };
}

async function pageNavigate({ tabId, url, back = false, forward = false, reload = false } = {}) {
  const started = Date.now();
  const id = await tabs.resolveTargetTab(tabId);
  const tab = await chrome.tabs.get(id).catch(() => null);
  if (!tab) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.');
  if (url) {
    const privileged = privilegedUrlReason(url);
    if (privileged) throw new ShellError(ERR.PRIVILEGED_PAGE, privileged, { url });
    await grant.requireGrant(grant.originOf(url));
  } else {
    // Back, forward and reload act on the page that is there now: its origin has to
    // be one the agent may drive, like any other action on it.
    await grant.requireGrant(grant.originOf(tab.url));
  }
  await holdLease('page_navigate');
  if (back) await chrome.tabs.goBack(id);
  else if (forward) await chrome.tabs.goForward(id);
  else if (reload) await chrome.tabs.reload(id);
  else await chrome.tabs.update(id, { url });
  // Best effort, and bounded: a page held by a dialog never answers an injection.
  await Promise.race([refs.invalidate(id), sleep(2000)]);
  // A page with unsaved work asks "Leave site?". Unarmed, that is answered "stay",
  // so the navigation did not happen and saying ok would be false.
  if (!reload) await sleep(150);
  const leave = dialog.answeredSince(id, started).find((e) => e.kind === 'beforeunload');
  if (leave && leave.answer !== 'accepted') {
    throw new ShellError(
      ERR.NAV_CANCELLED,
      'The page asked before leaving, usually because it has unsaved changes, and stayed. ' +
        'Save first, or to leave anyway call page_dialog {action:"arm", kind:"beforeunload", accept:true} ' +
        'and navigate again.',
      { tabId: id },
    );
  }
  // History can land anywhere. Say so when it landed on an origin the agent may not
  // drive, so the next action's refusal is not a surprise.
  let landed = null;
  if (back || forward) {
    const after = await chrome.tabs.get(id).catch(() => null);
    const origin = grant.originOf(after?.pendingUrl || after?.url);
    const granted = origin ? Boolean((await grant.listGrants())[origin]) : false;
    landed = { origin, granted };
  }
  await logOk('page_navigate', { tabId: id, url }, started);
  return { ok: true, tabId: id, url: url ?? tab.url, ...(landed ? { landed } : {}) };
}

/** Find elements by name or role, without a full snapshot. */
async function pageFind({ tabId, query, role, limit = 20, includeHidden = false } = {}) {
  const started = Date.now();
  if (typeof query === 'string') query = query.trim() || undefined;
  if (!query && !role) {
    throw new ShellError(ERR.BAD_ARGS, 'page_find needs a query (not just spaces) or a role');
  }
  const { id } = await action('page_find', { tabId, args: { query, role } });
  const doc = await refs.currentDocumentId(id);
  const result = await refs.inject(id, findElements, [
    { query, role, limit, includeHidden, documentId: doc },
  ]);
  if (result?.error) {
    throw new ShellError(ERR.STALE_REF, `find failed: ${result.error}`, { tabId: id, reason: result.error });
  }
  // Register the document so a ref from `find` resolves with `page_click` even
  // when no snapshot was taken first.
  refs.noteSnapshot(id, { documentId: doc });
  await logOk('page_find', { tabId: id, query, role }, started, {
    matchedBy: result.matchedBy,
    total: result.total,
  });
  // Same predicate as the snapshot, so a field find returns is flagged the same way.
  const results = (result.results ?? []).map(({ form, ...r }) =>
    form && inspectSensitivity(form).sensitive ? { ...r, sensitive: true } : r,
  );
  return { tabId: id, documentId: doc, ...result, results };
}

/** Readable page text; never reads field values. */
async function pageGetText({ tabId, maxChars = 20000, offset = 0, scope = 'main', expectHash } = {}) {
  const started = Date.now();
  const { id } = await action('page_get_text', { tabId, args: { maxChars, offset, scope } });
  // Read before the text so a navigation between two paged calls shows up as a
  // changed documentId rather than as text that silently stops making sense.
  const documentId = await refs.currentDocumentId(id);
  const result = await refs.inject(id, readPageText, [{ maxChars, offset, scope, expectHash: expectHash ?? null }]);
  await logOk('page_get_text', { tabId: id, offset, scope }, started, {
    chars: result.text.length,
    truncated: result.truncated,
    truncatedReason: result.truncatedReason,
  });
  return { tabId: id, documentId, ...result };
}

async function pageConsole({ tabId, limit = 50, level } = {}) {
  const started = Date.now();
  const { id } = await action('page_console', { tabId, args: { limit, level } });
  const result = consoleCapture.read(id, { limit, level });
  await logOk('page_console', { tabId: id }, started, { total: result.total });
  return { tabId: id, ...result };
}

async function pageFrames({ tabId } = {}) {
  const id = await tabs.resolveTargetTab(tabId);
  const frames = await chrome.webNavigation.getAllFrames({ tabId: id }).catch(() => []);
  const grants = await grant.listGrants();
  const topOrigin = (frames ?? []).find((f) => f.frameId === 0)?.url;
  const top = grant.originOf(topOrigin);
  return {
    frames: await Promise.all(
      (frames ?? []).map(async (f) => {
        const origin = grant.originOf(f.url);
        return {
          frameId: f.frameId,
          parentFrameId: f.parentFrameId,
          url: f.url,
          origin,
          // A real answer, not a placeholder: an iframe does not inherit the
          // parent frame's grant (docs/security-model.md), so this is the flag the
          // agent has to check before acting inside one.
          granted: origin ? Boolean(grants[origin]) : false,
          sameOriginAsTop: origin !== null && origin === top,
        };
      }),
    ),
  };
}

async function groupUpdate({ tabId, title, color, collapsed } = {}) {
  const started = Date.now();
  const id = await tabs.resolveTargetTab(tabId);
  const tab = await chrome.tabs.get(id);
  const grouped = tab.groupId >= 0
    ? { groupId: tab.groupId }
    : await groups.groupForDomain(id, { title, color });
  if (title || color || collapsed !== undefined) {
    await chrome.tabGroups.update(grouped.groupId, {
      ...(title ? { title } : {}),
      ...(color ? { color } : {}),
      ...(collapsed !== undefined ? { collapsed } : {}),
    });
    // Keep our own record in step with what Chrome now shows.
    await groups.recordGroupMeta(grouped.groupId, { title, color }).catch(() => null);
  }
  await logOk('group_update', { tabId: id, title, color }, started);
  return { tabId: id, ...grouped };
}

/**
 * Read dialog state, or arm the intent for the next one.
 *
 * Why "arm" rather than "answer": Chrome gives the extension ~13 ms between
 * `Page.javascriptDialogOpening` and its own dismissal, so there is no time to
 * ask the user after the fact. The user is asked *before*, at arming time, which
 * is also the more honest order - they approve an intention, not a fait accompli.
 */
async function pageDialog({ tabId, action = 'status', accept, promptText, kind } = {}) {
  const started = Date.now();
  if (!['status', 'arm', 'disarm'].includes(action)) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `page_dialog action must be status, arm or disarm (got ${action}). ` +
        'Answering happens by arming before the action that opens the dialog.',
    );
  }
  const id = await tabs.resolveTargetTab(tabId);

  if (action === 'status') {
    const state = dialog.pending(id);
    await logOk('page_dialog', { tabId: id, action }, started);
    return { tabId: id, ...state };
  }

  if (action === 'disarm') {
    const result = await dialog.arm(id, null);
    await logOk('page_dialog', { tabId: id, action }, started);
    return { tabId: id, ...result };
  }

  if (typeof accept !== 'boolean') {
    throw new ShellError(ERR.BAD_ARGS, 'page_dialog arm needs accept: true or false');
  }
  if (kind !== undefined && !['alert', 'confirm', 'prompt', 'beforeunload'].includes(kind)) {
    throw new ShellError(ERR.BAD_ARGS, `page_dialog kind must be alert, confirm, prompt or beforeunload; got ${JSON.stringify(kind)}.`);
  }

  // Accepting a page's confirmation is submit-shaped: it is how a page deletes,
  // sends, or leaves with unsaved work.
  if (accept) {
    const answer = await requestConfirm({
      tabId: id,
      kind: 'dialog-arm-accept',
      summary:
        kind === 'beforeunload'
          ? 'Leave this page even if it warns about unsaved changes'
          : `Accept the next ${kind ?? (typeof promptText === 'string' ? 'prompt' : 'confirm')} dialog this page shows`,
    });
    if (!answer.allowed) {
      await push({
        step: 'action',
        tool: 'page_dialog',
        outcome: 'refused',
        code: ERR.NEEDS_CONFIRM,
        message: answer.reason,
      });
      throw new ShellError(ERR.NEEDS_CONFIRM, `Not confirmed (${answer.reason}); nothing was armed.`);
    }
  }

  const result = await dialog.arm(id, { accept, promptText, kind });
  await logOk('page_dialog', { tabId: id, action }, started);
  return { tabId: id, ...result };
}

// ── plan, window, zoom ──────────────────────────────────────────────────────

/**
 * Show the agent's plan in the panel.
 *
 * Display only: it changes nothing about what the agent is allowed to do. That is
 * the whole point - the person should be able to see intent before the actions,
 * and the log afterwards.
 */
async function updatePlan({ steps } = {}) {
  if (!Array.isArray(steps)) throw new ShellError(ERR.BAD_ARGS, 'update_plan needs steps');
  const clean = steps.slice(0, 50).map((step, index) => ({
    index,
    title: clip(step?.title ?? '', 120),
    status: ['pending', 'active', 'done', 'skipped'].includes(step?.status) ? step.status : 'pending',
  }));
  await updateSession({ plan: { steps: clean, at: Date.now() } });
  await push({ step: 'plan', steps: clean.length });
  await push({ step: 'action', tool: 'update_plan', outcome: 'ok', ms: 0 });
  return { ok: true, steps: clean };
}

/** Resize the window that holds the target tab - size only, position untouched. */
async function resizeWindow({ tabId, width, height } = {}) {
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    throw new ShellError(ERR.BAD_ARGS, 'resize_window needs numeric width and height');
  }
  const w = Math.max(320, Math.min(4000, Math.round(width)));
  const h = Math.max(240, Math.min(4000, Math.round(height)));
  const started = Date.now();
  const id = await tabs.resolveTargetTab(tabId);
  const tab = await chrome.tabs.get(id);
  // A window is the person's when any tab in it is theirs: resizing it would resize
  // their browser. The agent opens its own window for that.
  const inWindow = await chrome.tabs.query({ windowId: tab.windowId });
  const theirs = [];
  for (const t of inWindow) if (!(await tabs.isOwned(t.id))) theirs.push(t.id);
  if (theirs.length) {
    throw new ShellError(
      ERR.NOT_OWNED,
      `This window also holds ${theirs.length} tab(s) the person opened, so resizing it would resize their browser. ` +
        'Open a page in a new window the agent owns instead.',
      { tabId: id, windowId: tab.windowId, personTabs: theirs.length },
    );
  }
  const before = await chrome.windows.get(tab.windowId);
  // A maximised or full-screen window ignores width and height.
  if (before.state && before.state !== 'normal') {
    await chrome.windows.update(tab.windowId, { state: 'normal' }).catch(() => {});
  }
  await chrome.windows.update(tab.windowId, { width: w, height: h });
  const after = await chrome.windows.get(tab.windowId);
  const matched = after.width === w && after.height === h;
  await logOk('resize_window', { tabId: id }, started, { width: after.width, height: after.height, matched });
  return {
    tabId: id,
    requested: { width, height },
    applied: { width: w, height: h },
    width: after.width,
    height: after.height,
    matched,
    // The position must not move: moving a person's window is not part of resizing.
    positionUnchanged: before.left === after.left && before.top === after.top,
  };
}

async function zoomPage({ tabId, level } = {}) {
  const started = Date.now();
  if (!Number.isFinite(level)) throw new ShellError(ERR.BAD_ARGS, 'zoom needs a numeric level');
  const clamped = Math.max(0.25, Math.min(5, level));
  const id = await tabs.resolveTargetTab(tabId);
  // Chrome zooms per origin by default, so zooming the agent's tab zoomed every tab
  // the person had open on the same site. Per-tab scope keeps it to this tab.
  await chrome.tabs.setZoomSettings(id, { scope: 'per-tab' }).catch(() => {});
  await chrome.tabs.setZoom(id, clamped);
  const applied = await chrome.tabs.getZoom(id);
  await logOk('zoom', { tabId: id }, started, { level: applied });
  return { tabId: id, level: applied, requested: level, clamped: applied !== level, scope: 'per-tab' };
}

// ── raw pointer + batch ─────────────────────────────────────────────────────

/**
 * A press that has not been released yet, per tab.
 *
 * A held button is the one piece of state an agent can leave behind that breaks
 * the page for the person: every later click becomes a drag. So it is tracked, and
 * any tool that is not a release auto-releases it and says so in the log.
 */
const heldPress = new Map();

async function releaseOrphan(tabId, reason) {
  const held = heldPress.get(tabId);
  if (!held) return false;
  heldPress.delete(tabId);
  await input.mouseUp(tabId, { x: held.x, y: held.y, button: held.button }).catch(() => {});
  await cursor(tabId, { pressed: false, holding: false }).catch(() => {});
  await push({ step: 'orphan-press', tabId, reason, at: { x: held.x, y: held.y } });
  return true;
}

async function resolvePoint(id, { ref, x, y }) {
  const hasRef = typeof ref === 'string' && ref.length > 0;
  const hasPoint = Number.isFinite(x) && Number.isFinite(y);
  if (hasRef === hasPoint) {
    throw new ShellError(ERR.BAD_ARGS, 'pass exactly one of ref or {x, y}');
  }
  if (!hasRef) return { point: { x, y }, resolved: null };
  const resolved = await refs.resolve(id, ref);
  if (resolved.inViewport === false) {
    throw new ShellError(ERR.BAD_ARGS, `Ref ${ref} is outside the viewport; nothing was dispatched.`);
  }
  return { point: resolved.center, resolved };
}

async function pageMouseDown({ tabId, ref, x, y, button = 'left', modifiers = [] } = {}) {
  const started = Date.now();
  const { id } = await action('page_mouse_down', { tabId, args: { ref, x, y, button } });
  await holdLease('page_mouse_down');
  await releaseOrphan(id, 'superseded');
  const { point } = await resolvePoint(id, { ref, x, y });
  await showAt(id, { x: point.x, y: point.y, mode: 'glide', state: 'running', action: 'Press' });
  await agentWindow(id);
  const result = await withAction(id, () => input.mouseDown(id, { x: point.x, y: point.y, button, modifiers }));
  heldPress.set(id, { x: point.x, y: point.y, button, at: Date.now() });
  await cursor(id, { pressed: true, holding: true });
  await logOk('page_mouse_down', { tabId: id }, started);
  return { ...result, held: true };
}

async function pageMouseUp({ tabId, ref, x, y, button = 'left', modifiers = [] } = {}) {
  const started = Date.now();
  const { id } = await action('page_mouse_up', { tabId, args: { ref, x, y, button } });
  const held = heldPress.get(id);
  const { point } = await resolvePoint(id, {
    ref,
    x: x ?? held?.x,
    y: y ?? held?.y,
  });
  await agentWindow(id);
  const result = await withAction(id, () => input.mouseUp(id, { x: point.x, y: point.y, button, modifiers }));
  heldPress.delete(id);
  await cursor(id, { pressed: false, holding: false });
  await logOk('page_mouse_up', { tabId: id }, started);
  return { ...result, held: false };
}

async function pageMouseMove({ tabId, ref, x, y, steps = 12, durationMs = 140, modifiers = [] } = {}) {
  const started = Date.now();
  const { id } = await action('page_mouse_move', { tabId, args: { ref, x, y, steps } });
  await holdLease('page_mouse_move');
  const { point } = await resolvePoint(id, { ref, x, y });
  const held = heldPress.get(id);
  await showAt(id, { x: point.x, y: point.y, mode: 'glide', state: 'running', action: held ? 'Drag' : 'Move', ...(held ? { pressed: true, holding: true } : {}) });
  await agentWindow(id);
  const result = await withAction(id, () =>
    input.mouseMove(id, { x: point.x, y: point.y, steps, durationMs, modifiers }),
  );
  // A held press moves with the pointer, so a later mouse_up releases where it now is.
  if (held) heldPress.set(id, { ...held, x: point.x, y: point.y });
  await logOk('page_mouse_move', { tabId: id }, started);
  return result;
}

async function pageHoldKey({ tabId, key, ref, x, y, durationMs = 300, modifiers = [] } = {}) {
  const started = Date.now();
  const { id } = await action('page_hold_key', { tabId, args: { key, durationMs } });
  await holdLease('page_hold_key');
  if (ref || (Number.isFinite(x) && Number.isFinite(y))) {
    const { point } = await resolvePoint(id, { ref, x, y });
    await showAt(id, { x: point.x, y: point.y, mode: 'glide', action: `Hold ${key}` });
  }
  await agentWindow(id);
  const result = await withAction(id, () => input.holdKey(id, { key, durationMs, modifiers }));
  await logOk('page_hold_key', { tabId: id, key }, started);
  return result;
}

/** Where the agent cursor is right now - so it does not have to guess. */
async function pageCursorPosition({ tabId } = {}) {
  const id = await tabs.resolveTargetTab(tabId);
  const probe = await tell(id, { type: 'agent-probe' }).catch(() => null);
  if (!probe) {
    throw new ShellError('OVERLAY_UNAVAILABLE', 'The overlay is not running on this page, so there is no cursor position.');
  }
  // `target` is where the cursor was told to go; `position` is where it actually
  // is right now (mid-glide they differ). Both are reported, and so is what the
  // page says is under the point - the thing the previous version could not answer.
  const under = await refs
    .inject(id, hitTest, [{ x: probe.position.x, y: probe.position.y }])
    .catch(() => null);
  return {
    tabId: id,
    x: probe.position.x,
    y: probe.position.y,
    target: probe.target,
    mode: probe.mode,
    under: under?.hit ? under : { hit: false, reason: under?.reason ?? 'unverified' },
  };
}

const BATCH_TOOLS = new Set([
  'page_click',
  'page_type',
  'page_key',
  'page_drag',
  'page_scroll',
  'page_mouse_down',
  'page_mouse_up',
  'page_mouse_move',
  'page_hold_key',
]);

/**
 * Several actions in one call.
 *
 * Rules that exist because the alternative is dangerous rather than merely slow:
 *   * only action tools - a snapshot inside a batch would return a payload nobody
 *     parses while the actions keep running;
 *   * the lease is checked between steps, so a person touching the page stops the
 *     batch at the next boundary;
 *   * a submit-shaped step asks for confirmation ONCE, up front, naming the step;
 *   * hard caps on count and time, and the batch reports where it stopped.
 */
async function pageBatch({ tabId, actions, stopOnError = true, maxActions = 50 } = {}) {
  const started = Date.now();
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new ShellError(ERR.BAD_ARGS, 'page_batch needs at least one action');
  }
  if (actions.length > 50) {
    throw new ShellError(ERR.BAD_ARGS, `page_batch accepts at most 50 actions (got ${actions.length})`);
  }
  const declared = actions.map((a, index) => {
    if (!a || typeof a !== 'object') throw new ShellError(ERR.BAD_ARGS, `action ${index} is not an object`);
    if (!BATCH_TOOLS.has(a.tool)) {
      throw new ShellError(
        ERR.BAD_ARGS,
        `action ${index} uses "${a.tool}", which is not an action tool. Batch runs actions only.`,
      );
    }
    // A step runs in the batch's tab and under the batch's confirmation: a tabId or
    // a confirm flag inside a step is dropped, so a step cannot reach another tab or
    // skip the confirmation the policy asks for.
    const { tabId: _tab, confirm: _confirm, ...args } = a.args ?? {};
    return { index, tool: a.tool, args };
  });

  const id = await tabs.resolveTargetTab(tabId);

  // Submit-shaped steps are surfaced before anything runs, which means resolving
  // the clicked ref to its name here rather than guessing from the arguments: a
  // batch step carries a ref, not a label, so reading `args.name` found nothing
  // and the confirmation leaked into the middle of the batch instead of coming
  // first.
  const SUBMIT_RE = /submit|send|pay|buy|delete|confirm|erase|remove|publish/i;
  const submitSteps = [];
  let batchConfirmed = null;
  for (const step of declared) {
    if (step.tool === 'page_type' && step.args.submit === true) {
      submitSteps.push(step);
      continue;
    }
    if (step.tool !== 'page_click' || !step.args.ref) continue;
    try {
      const resolved = await refs.resolve(id, step.args.ref);
      if (resolved && (SUBMIT_RE.test(resolved.name ?? '') || resolved.form?.type === 'submit')) {
        submitSteps.push({ ...step, label: resolved.name });
      }
    } catch {
      // A ref that does not resolve will fail at its own step; do not mask that
      // by failing the whole batch here.
    }
  }
  if (submitSteps.length) {
    const answer = await requestConfirm({
      tabId: id,
      kind: 'batch-submit',
      summary: `This batch includes ${submitSteps.length} submit-shaped step(s) (index ${submitSteps
        .map((s) => s.index)
        .join(', ')}).`,
    });
    if (!answer.allowed) {
      throw new ShellError(ERR.NEEDS_CONFIRM, `Not confirmed (${answer.reason}); the batch did not run.`);
    }
    batchConfirmed = confirmedFrom(answer);
  }

  const toolFns = {
    page_click: pageClick,
    page_type: pageType,
    page_key: pageKey,
    page_drag: pageDrag,
    page_scroll: pageScroll,
    page_mouse_down: pageMouseDown,
    page_mouse_up: pageMouseUp,
    page_mouse_move: pageMouseMove,
    page_hold_key: pageHoldKey,
  };

  const results = [];
  let aborted = false;
  let abortedAt = null;
  const deadline = started + Math.min(30_000, 3000 + actions.length * 2500);

  for (const step of declared) {
    const got = await lease.acquire({ reason: 'page_batch' });
    if (!got.ok) {
      aborted = true;
      abortedAt = step.index;
      results.push({ index: step.index, ok: false, code: 'LEASE_LOST' });
      break;
    }
    if (Date.now() > deadline) {
      aborted = true;
      abortedAt = step.index;
      results.push({ index: step.index, ok: false, code: 'BATCH_TIMEOUT' });
      break;
    }
    await tell(id, {
      type: 'agent-cursor',
      action: `Batch ${step.index + 1}/${declared.length}`,
    }).catch(() => {});
    try {
      // Once the batch's submit steps were approved, the steps do not ask again.
      const out = await toolFns[step.tool]({ ...step.args, tabId: id, ...(batchConfirmed ? { confirm: false } : {}) });
      // Each step's own evidence (scrolled:false, inserted, submitted...) is kept: a
      // bare ok:true would hide a step that ran but did nothing.
      const { tabId: _tab, ...evidence } = out && typeof out === 'object' ? out : {};
      results.push({ index: step.index, tool: step.tool, ok: true, result: evidence });
    } catch (err) {
      results.push({ index: step.index, ok: false, code: err?.code ?? 'ERROR', message: String(err?.message ?? err) });
      if (stopOnError) {
        aborted = true;
        abortedAt = step.index;
        break;
      }
    }
  }

  await logOk('page_batch', { tabId: id, count: actions.length }, started, {
    ran: results.length,
    aborted,
  });
  return {
    ok: results.every((r) => r.ok),
    results,
    aborted,
    abortedAt,
    ms: Date.now() - started,
  };
}

// ── control (pause / resume / lease) ────────────────────────────────────────

async function pause({ reason = 'pause-button' } = {}) {
  const state = await lease.setPaused(true, { reason });
  // Defence in depth: the daemon refuses action tools too, so Pause holds even if
  // this worker is wedged. Best-effort - the extension's refusal is already in
  // force either way.
  const remote = await bridge.setPaused(true).catch(() => null);
  const target = await tabs.getTarget();
  // A button the agent left pressed would turn the person's next click into a drag.
  for (const tabId of [...heldPress.keys()]) await releaseOrphan(tabId, 'paused').catch(() => {});
  if (target?.tabId) await overlayState(target.tabId, { state: 'paused', label: LABELS.PAUSED });
  await push({ step: 'pause', reason, daemonPaused: remote?.ok ?? false });
  return state;
}

async function resume() {
  const state = await lease.setPaused(false);
  const remote = await bridge.setPaused(false).catch(() => null);
  const target = await tabs.getTarget();
  if (target?.tabId) {
    await overlayState(target.tabId, { state: 'running', label: LABELS.RUNNING }).catch(() => {});
  }
  await push({ step: 'resume', daemonResumed: remote?.ok ?? false });
  return state;
}

/**
 * Stop: pause, drop the target, release the debugger, and clear the screen.
 *
 * All four, because "stopped" has to be true of the browser and not only of the
 * lease: a badge still claiming control, or an infobar still saying this extension
 * is debugging the browser, contradicts what the person just pressed.
 */
async function stop() {
  const state = await pause({ reason: 'stop-button' });
  const target = await tabs.getTarget();
  if (target?.tabId) {
    await overlayState(target.tabId, { state: 'disconnected', label: LABELS.DISCONNECTED, active: false, visible: false }).catch(() => {});
  }
  await tabs.clearTarget().catch(() => null);
  await dbg.detachAllExcept(null).catch(() => {});
  await push({ step: 'stop' });
  return state;
}

/**
 * Point the agent at a tab, and move every visual with it.
 *
 * Selecting a target is the moment ownership changes, so it is the moment the old
 * tab must go back to looking like an ordinary tab.
 */
async function selectTarget(tabId) {
  const previous = await tabs.getTarget().catch(() => null);
  // An approval given for one tab is not an approval for the next one.
  if (previous?.tabId && previous.tabId !== tabId) policy.forgetApprovals(previous.tabId);

  // A tab the agent cannot drive must not become the target. Browser-internal
  // pages cannot be scripted or overlaid, so adopting one produced a target with no
  // overlay, no cursor and no error until the first action failed. "Use current tab"
  // made that easy to hit: it takes whatever is in front, including this extension's
  // own panel.
  const candidate = await chrome.tabs.get(tabId).catch(() => null);
  if (!candidate) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId });
  if (!/^https?:|^file:/.test(candidate.url ?? '')) {
    throw new ShellError(
      ERR.BAD_ARGS,
      `This tab cannot be driven: ${candidate.url || 'unknown URL'}. Pick a normal web page.`,
      { tabId, url: candidate.url },
    );
  }

  const target = await tabs.setTarget(tabId);
  if (previous?.tabId && previous.tabId !== target.tabId) {
    await overlayState(previous.tabId, {
      state: 'disconnected',
      label: LABELS.DISCONNECTED,
      active: false,
      visible: false,
    }).catch(() => {});
    await dbg.detach(previous.tabId).catch(() => {});
  }
  await ensureOverlay(target.tabId).catch(() => null);
  return target;
}

/**
 * Let go of the tab, without stopping or pausing the agent.
 *
 * Selecting a target had no inverse: "Use current tab" pointed the agent at a tab
 * and the only way back was Stop, which also paused the session and detached
 * everything. So a person who mis-clicked was stuck with an agent overlay on a tab
 * they never meant to hand over, and their only exit cost them the whole session.
 *
 * Stop remains "end this and pause". This is "not that tab".
 */
async function releaseTarget({ reason = 'release-target' } = {}) {
  const target = await tabs.getTarget().catch(() => null);
  if (target?.tabId) {
    await overlayState(target.tabId, {
      state: 'disconnected',
      label: LABELS.DISCONNECTED,
      active: false,
      visible: false,
    }).catch(() => {});
    await dbg.detach(target.tabId).catch(() => {});
  }
  await tabs.clearTarget().catch(() => null);
  await push({ step: 'target-released', tabId: target?.tabId ?? null, reason });
  return { released: target?.tabId ?? null, target: null };
}

/** Overlay feedback for whichever tab has a dialog open. Called by the alarm. */
async function reflectDialogs() {
  const pendingDialogs = dialog.anyOpen();
  for (const entry of pendingDialogs) {
    const target = await tabs.getTarget().catch(() => null);
    if (target?.tabId !== entry.tabId) continue;
    const label = LABELS.DIALOG(entry.kind);
    await overlayState(entry.tabId, { state: 'confirm', label }).catch(() => {});
  }
  return pendingDialogs;
}

async function status() {
  const target = await tabs.getTarget();
  return {
    ...lease.snapshot(),
    target,
    pendingConfirms: pendingConfirmList(),
    dialogs: dialog.anyOpen(),
    grants: await grant.listGrants(),
    policy: await policy.read(),
    // Whether the agent can reach this browser at all. The panel needs this to
    // tell "the extension is installed and waiting" apart from "the extension is
    // installed and there is nothing on this machine to drive it".
    bridge: bridge.status(),
  };
}

// ── human input from the content script ─────────────────────────────────────

async function handleHumanInput(message, sender) {
  const tabId = sender?.tab?.id ?? null;
  const result = await lease.observeHuman(message.kind, {
    tabId,
    x: message.x ?? null,
    y: message.y ?? null,
    buttons: message.buttons ?? null,
    why: message.why ?? null,
  });
  if (result.transitioned) {
    if (tabId) {
      await overlayState(tabId, { state: 'paused', label: LABELS.PAUSED_BY_USER }).catch(() => {});
    }
    await push({ step: 'lease-yielded-to-user', tabId, kind: message.kind });
    // Keep the YIELDING state until the in-flight action releases; finishYield is
    // called by input.drag after it lets go of the button.
    if (message.kind !== 'pointermove') await lease.finishYield();
  }
  return { ok: true, state: result.state };
}

// ── lifecycle ───────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'human-input') {
    handleHumanInput(message, sender).then(reply, (err) => reply({ ok: false, error: String(err?.message ?? err) }));
    return true;
  }
  if (message.type === 'overlay-ready') {
    // Every tab loads the content script, and almost none of them belong to the
    // agent. So the default answer is "stay invisible" - the frame is drawn only
    // for the tab the agent actually has.
    //
    // Watching for human input stays off either way: nothing is in flight yet, so
    // every ordinary mouse move would be read as a takeover.
    const tabId = sender?.tab?.id;
    if (tabId) {
      isAgentTab(tabId).then((mine) => {
        tell(tabId, {
          type: 'overlay-state',
          active: false,
          state: mine ? 'running' : 'disconnected',
          label: mine ? LABELS.RUNNING : LABELS.DISCONNECTED,
          visible: mine,
        }).catch(() => {});
      });
    }
    reply({ ok: true });
    return true;
  }

  // Panel → worker
  const panelCalls = {
    pause: () => pause({ reason: message.reason ?? 'pause-button' }),
    stop: () => stop(),
    resume: () => resume(),
    status: () => status(),
    confirm: () => answerConfirm(message.id, message.allow),
    grant: () => grant.grant(message.origin, { scope: message.scope }),
    forget: () => grant.forget(message.origin),
    grants: () => grant.listGrants(),
    policy: () => policy.read(),
    'set-policy': () => policy.write(message.patch ?? {}),
    'select-target': () => selectTarget(message.tabId),
    'release-target': () => releaseTarget({ reason: message.reason ?? 'panel' }),
    // "Check again" in the panel. Re-asks the native host for the current port and
    // secret, so the person does not have to reload the extension after installing
    // the daemon.
    'bridge-recheck': async () => {
      const configured = await bridge.configureFromHost().catch((err) => ({
        hostError: { message: String(err?.message ?? err) },
      }));
      await bridge.ensureRunning().catch(() => null);
      return { ...bridge.status(), configured: Boolean(configured?.hasSecret) };
    },
    // "Use the tab I am looking at" - the explicit version of the boot default.
    'adopt-active': async () => {
      // Skip over this extension's own pages and other browsers' UI: they cannot be
      // driven, so the most recent ordinary tab is the honest answer to "the tab I
      // am looking at".
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active && /^https?:|^file:/.test(active.url ?? '')) return selectTarget(active.id);
      const candidates = await chrome.tabs.query({ lastFocusedWindow: true });
      const usable = candidates.filter((tab) => /^https?:|^file:/.test(tab.url ?? ''));
      const best = usable.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
      if (!best) throw new ShellError(ERR.NO_TARGET, 'No drivable tab in this window.');
      return selectTarget(best.id);
    },
    tabs: () => tabs.listTabs(),
  };
  if (panelCalls[message.type]) {
    // Panel commands grant, resume, confirm and pick targets: only this extension's
    // own pages may send them. A content script runs inside a web page and also
    // carries this extension's id, so the test is the sending document's URL: an
    // extension page (the side panel, or panel.html opened as a tab) has this
    // extension's origin, a content script has the web page's.
    const ownPage = String(sender?.url ?? '').startsWith(chrome.runtime.getURL(''));
    if (sender?.id !== chrome.runtime.id || !ownPage) {
      reply({ ok: false, code: 'FORBIDDEN', message: 'Panel commands are accepted only from the extension panel.' });
      return false;
    }
    panelCalls[message.type]().then(
      (result) => reply({ ok: true, result }),
      (err) => reply({ ok: false, code: err.code ?? 'ERROR', message: String(err?.message ?? err) }),
    );
    return true;
  }
});

// Approvals ("allow submits on this tab for the session") are for the site they were
// given on: a tab that moves to another origin starts asking again.
const committedOrigin = new Map();
chrome.webNavigation?.onCommitted?.addListener((details) => {
  if (details.frameId !== 0) return;
  const origin = grant.originOf(details.url);
  const before = committedOrigin.get(details.tabId);
  committedOrigin.set(details.tabId, origin);
  if (before !== undefined && before !== origin) policy.forgetApprovals(details.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  committedOrigin.delete(tabId);
  policy.forgetApprovals(tabId);
});

// Keep the target the panel shows in step with the tab.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.groupId === undefined && change.url === undefined && change.title === undefined) return;
  tabs.refreshTarget(tabId).catch(() => {});
});
chrome.tabGroups?.onUpdated?.addListener((group) => {
  tabs.getTarget().then((target) => {
    if (target?.groupId === group.id) tabs.refreshTarget(target.tabId).catch(() => {});
  }).catch(() => {});
});
// Groups the agent created are recorded after chrome.tabs.group returns, which is
// after the tab's groupId change fired; refresh once more when that record lands.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes[STORAGE.SESSION]) return;
  const before = changes[STORAGE.SESSION].oldValue?.groups;
  const after = changes[STORAGE.SESSION].newValue?.groups;
  if (JSON.stringify(before ?? {}) !== JSON.stringify(after ?? {})) tabs.refreshTarget().catch(() => {});
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  await push({ step: 'debugger-detached-by-chrome', tabId: source.tabId, reason });
  if (reason === 'target_closed') return;
  const target = await tabs.getTarget().catch(() => null);
  if (target?.tabId === source.tabId) {
    await overlayState(source.tabId, { state: 'disconnected', label: LABELS.DISCONNECTED }).catch(() => {});
  }
});

const RECONCILE_ALARM = 'cas-reconcile';
const SWEEP_ALARM = 'cas-sweep';
const BRIDGE_REVIVE_ALARM = 'cas-bridge-revive';

async function installAlarms() {
  await chrome.alarms.create(RECONCILE_ALARM, { periodInMinutes: 0.5 }).catch(() => {});
  await chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: 15 }).catch(() => {});
  await chrome.alarms.create(BRIDGE_REVIVE_ALARM, { periodInMinutes: 0.5 }).catch(() => {});
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === RECONCILE_ALARM) {
    await reflectDialogs().catch(() => {});
    const target = await tabs.getTarget().catch(() => null);
    if (target?.tabId) await dbg.reconcile(target.tabId).catch(() => {});
    await dbg.sweepGoneTabs().catch(() => {});
    // Nothing should still be attached unless it is the tab being driven. This is
    // what takes the "started debugging this browser" infobar away when the agent
    // is idle, including after a worker restart that left an attachment orphaned.
    if (!lease.snapshot().dispatching) {
      await dbg.detachAllExcept(target?.tabId ?? null).catch(() => {});
    }
  }
  if (alarm.name === SWEEP_ALARM) {
    await groups.sweepIdle({ maxIdleMinutes: 30 }).catch(() => {});
  }
  if (alarm.name === BRIDGE_REVIVE_ALARM) {
    // A terminated worker drops the long-poll; this brings it back without
    // waiting for a user action.
    await bridge.ensureRunning().catch(() => {});
  }
});

async function boot(reasonName) {
  await push({ step: reasonName, version: chrome.runtime.getManifest().version });
  await lease.restore();
  await installAlarms();
  // No target is picked at boot: the tab the person happens to be looking at is not
  // a tab they chose for the agent. The panel's "Use current tab" picks it, and
  // tabs_create makes the agent's own tab the target.
  const target = await tabs.getTarget().catch(() => null);
  if (target?.tabId) await dbg.ensureAttached(target.tabId).catch(() => {});
  // The bridge only runs when a daemon has provisioned a secret; without one the
  // extension is a normal local tool and opens no connection.
  await bridge.ensureRunning().catch(() => {});

  // Pause is two independent switches, so a wedged extension cannot be bypassed: the
  // extension refuses, and the daemon refuses. They have to agree, and at boot they
  // did not. `lease.restore()` brings back the flag the person left, but nothing told
  // the daemon, so a freshly started daemon (which is now every boot, since the native
  // host starts one on demand) accepted actions while the panel said Paused.
  //
  // Synced both ways, because the drift is a safety problem in the other direction
  // too: a paused extension with a running daemon means the agent can act while the
  // panel says it cannot. The extension is the authority, since it is the only thing
  // that ever calls the daemon's control endpoint.
  await bridge.setPaused(lease.snapshot().paused).catch(() => null);
}

chrome.runtime.onInstalled.addListener(() => boot('installed'));
chrome.runtime.onStartup.addListener(() => boot('startup'));

/**
 * A tab the agent's own click opened belongs to the agent.
 *
 * `tabs_create` is not the only way the agent makes a tab: clicking a link, or a
 * button that calls window.open, opens one too - and that is how every "new
 * project" flow works. Those tabs were not owned, so the agent could not group
 * them, could not close them, and (reported from use) left a pile of them behind
 * after a test.
 *
 * The evidence is narrow on purpose: a new tab whose opener is the target tab,
 * created within a moment of the agent dispatching input. A tab the person opens
 * from the same page while the agent happens to be working is the one false
 * positive, and it is bounded by that time window rather than by a guess.
 */
const OPENED_BY_CLICK_WINDOW_MS = 5000;
chrome.tabs.onCreated.addListener(async (tab) => {
  const target = await tabs.getTarget().catch(() => null);
  if (!target?.tabId) return;
  if (tab.openerTabId !== target.tabId) return;
  if (Date.now() - lastAgentInputAt > OPENED_BY_CLICK_WINDOW_MS) return;
  // Never re-claim a tab that already exists in the person's own history.
  if (tab.id === undefined) return;
  await tabs.markOwned(tab.id).catch(() => {});
  if (/^https?:/.test(tab.url ?? tab.pendingUrl ?? '')) {
    await groups.groupForDomain(tab.id).catch(() => null);
  }
  await push({ step: 'tab-adopted', tabId: tab.id, reason: 'opened by an agent click', opener: tab.openerTabId });
});

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

// ── test / daemon bridge ────────────────────────────────────────────────────
// This is the same surface the daemon drives. Nothing here is test-only except
// the deliberately small helpers at the end.

/**
 * Wrap an action entry point so that two things can never be forgotten:
 *   1. a failure does not leave the lease held;
 *   2. every failure is logged with its tool name and outcome - the panel has to
 *      show refusals and aborts, not just successes.
 */
// Tools that legitimately keep a press alive or release it themselves. Everything
// else that *dispatches input* must let go of an orphaned press first - but read
// tools must not: asking where the cursor is should not cancel a hold.
// page_mouse_move is here so a press can be carried: down, move, up is a drag.
const RELEASE_TOOLS = new Set(['page_mouse_up', 'page_drag', 'page_batch', 'page_mouse_down', 'page_mouse_move']);
const ACTION_TOOLS = new Set([
  'page_click',
  'page_type',
  'page_key',
  'page_drag',
  'page_scroll',
  'page_mouse_move',
  'page_hold_key',
  'page_batch',
  'page_mouse_up',
  'page_upload',
  'page_select',
  'page_drop_files',
  'page_download',
]);
// page_wait_for is deliberately not an action: it dispatches nothing, so it must not
// release a held press (mouse_down, wait for the drop zone, mouse_up) or mark a tab the
// person opens during the wait as the agent's.

/**
 * When the agent last dispatched input. Used only to decide whether a newly
 * created tab was opened *by* the agent's click.
 *
 * A window rather than a flag, because there is no event that says "the click
 * finished opening its tab": the tab appears whenever Chrome gets to it.
 */
let lastAgentInputAt = 0;
function noteAgentInput() {
  lastAgentInputAt = Date.now();
}

/**
 * Apply the guard table before a handler runs: pause and ownership here, grant and
 * attach in action() where the tab is resolved. A tool with no row is refused.
 */
async function applyGuards(name, args) {
  const guards = guardsFor(name);
  if (!guards) throw new ShellError(ERR.BAD_ARGS, `No guards declared for ${name}; refusing to run it.`);
  if (guards.pause && lease.isPaused()) {
    throw new ShellError(ERR.PAUSED, 'Paused. The agent does not act while paused.');
  }
  if (guards.ownership === 'none') return;
  const explicit = Number.isFinite(args?.tabId) ? args.tabId : null;
  const id = await tabs.resolveTargetTab(explicit);
  if (guards.ownership === 'owned' || guards.ownership === 'owned-or-target') {
    if (await tabs.isOwned(id)) return;
    if (guards.ownership === 'owned-or-target' && (await tabs.getTarget())?.tabId === id) return;
    throw new ShellError(
      ERR.NOT_OWNED,
      guards.ownership === 'owned'
        ? `${name} only works on tabs the agent opened. Ask the person, or open one with tabs_create.`
        : `${name} only works on a tab the agent opened or the tab the person chose for it.`,
      { tabId: id },
    );
  }
  if (guards.ownership === 'agent-group') {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab) throw new ShellError(ERR.TAB_GONE, 'The tab no longer exists.', { tabId: id });
    const own = await tabs.isOwned(id);
    const agentGroups = (await readSession()).groups ?? {};
    // A tab in a group the person made, or a tab the agent did not open, is theirs.
    const groupOk = tab.groupId < 0 ? own : Boolean(agentGroups[String(tab.groupId)]);
    if (!groupOk) {
      throw new ShellError(
        ERR.NOT_OWNED,
        `${name} only changes groups the agent created; this tab is in a group the person made or is not the agent's.`,
        { tabId: id, groupId: tab.groupId >= 0 ? tab.groupId : null },
      );
    }
  }
}

function leasedTool(name, fn) {
  return async (...args) => {
    const started = Date.now();
    try {
      await applyGuards(name, args[0]);
      if (ACTION_TOOLS.has(name)) noteAgentInput();
      if (ACTION_TOOLS.has(name) && !RELEASE_TOOLS.has(name)) {
        const target = await tabs.getTarget().catch(() => null);
        if (target?.tabId) await releaseOrphan(target.tabId, `before ${name}`);
      }
      const result = await fn(...args);
      // Keep the agent group this tab sits in from being swept as idle.
      const used = Number.isFinite(result?.tabId) ? result.tabId : (await tabs.getTarget().catch(() => null))?.tabId;
      if (used && ACTION_TOOLS.has(name)) groups.touchTab(used).catch(() => {});
      return result;
    } catch (err) {
      await push({
        step: 'action',
        tool: name,
        outcome: outcomeOf(err),
        code: err?.code ?? null,
        message: String(err?.message ?? err).slice(0, 300),
        ms: Date.now() - started,
      }).catch(() => {});
      throw err;
    } finally {
      // The lease is held for one action, not for the session. Leaving it HELD
      // between calls made the next stray pointer movement over the page look like
      // a takeover, and the following call was refused with LEASE_LOST - measured
      // at click 1 of a 100-click run, with the pointer 700+ px away and no action
      // in flight. A failed action is covered too: this runs on the error path.
      await lease.release().catch(() => {});
    }
  };
}

/**
 * Run the dispatching part of an action inside a declared session.
 *
 * The overlay classifies input by "is an action in flight" rather than by a
 * timing window, because a pointerdown can cross service-worker → content-script
 * IPC later than any window short enough to be honest. Opening the session here  -
 * where the tab id is known and immediately before the input goes out - keeps the
 * declaration in one place per action instead of scattering it through the
 * detector.
 */
async function withAction(tabId, fn) {
  await actionSession(tabId, 'begin').catch(() => {});
  try {
    return await fn();
  } finally {
    await actionSession(tabId, 'end').catch(() => {});
  }
}

globalThis.__agentShell = {
  // read / inspect
  tabsList: leasedTool('tabs_list', tabsList),
  releaseTarget,
  pageFrames: leasedTool('page_frames', pageFrames),
  status,
  log: readLog,
  clearLog,
  pendingConfirmList,
  dialogStatus: (tabId) => tabs.resolveTargetTab(tabId).then((id) => dialog.pending(id)),
  // act
  tabsSelect,
  pageClick: leasedTool('page_click', pageClick),
  pageType: leasedTool('page_type', pageType),
  pageKey: leasedTool('page_key', pageKey),
  pageDrag: leasedTool('page_drag', pageDrag),
  pageScroll: leasedTool('page_scroll', pageScroll),
  pageDialog: leasedTool('page_dialog', pageDialog),
  pageFind: leasedTool('page_find', pageFind),
  pageUpload: leasedTool('page_upload', pageUpload),
  pageSelect: leasedTool('page_select', pageSelect),
  pageDropFiles: leasedTool('page_drop_files', pageDropFiles),
  pageDownload: leasedTool('page_download', pageDownload),
  pageWaitFor: leasedTool('page_wait_for', pageWaitFor),
  pageAuth: leasedTool('page_auth', pageAuth),
  pagePermission: leasedTool('page_permission', pagePermission),
  pageGetText: leasedTool('page_get_text', pageGetText),
  pageConsole: leasedTool('page_console', pageConsole),
  pageMouseDown: leasedTool('page_mouse_down', pageMouseDown),
  pageMouseUp: leasedTool('page_mouse_up', pageMouseUp),
  pageMouseMove: leasedTool('page_mouse_move', pageMouseMove),
  pageHoldKey: leasedTool('page_hold_key', pageHoldKey),
  pageCursorPosition: leasedTool('page_cursor_position', pageCursorPosition),
  pageBatch: leasedTool('page_batch', pageBatch),
  updatePlan: leasedTool('update_plan', updatePlan),
  resizeWindow: leasedTool('resize_window', resizeWindow),
  zoomPage: leasedTool('zoom', zoomPage),
  pageNavigate: leasedTool('page_navigate', pageNavigate),
  tabsClose: leasedTool('tabs_close', tabsClose),
  tabsFocus: leasedTool('tabs_focus', tabsFocus),
  tabsCreate: leasedTool('tabs_create', tabsCreate),
  pageSnapshot: leasedTool('page_snapshot', pageSnapshot),
  pageScreenshot: leasedTool('page_screenshot', pageScreenshot),
  pagePdf: leasedTool('page_pdf', pagePdf),
  pageClipboard: leasedTool('page_clipboard', pageClipboard),
  groupUpdate: leasedTool('group_update', groupUpdate),
  // control
  pause,
  resume,
  stop,
  answerConfirm,
  grant: (origin, opts) => grant.grant(origin, opts),
  forget: (origin) => grant.forget(origin),
  listGrants: () => grant.listGrants(),
  policy: {
    read: () => policy.read(),
    write: (patch) => policy.write(patch),
    snapshot: () => policy.snapshot(),
  },
  // overlay / lease introspection
  overlay: {
    mount: async (tabId) => {
      const id = await tabs.resolveTargetTab(tabId);
      return ensureOverlay(id);
    },
    probe: async (tabId) => {
      const id = await tabs.resolveTargetTab(tabId);
      return tell(id, { type: 'agent-probe' });
    },
    move: async (
      tabId,
      { x, y, mode = 'immediate', state = 'running', label = LABELS.RUNNING, pressed, holding, action },
    ) => {
      const id = await tabs.resolveTargetTab(tabId);
      return cursor(id, {
        x,
        y,
        mode,
        state,
        label,
        ...(pressed === undefined ? {} : { pressed }),
        ...(holding === undefined ? {} : { holding }),
        ...(action === undefined ? {} : { action }),
      });
    },
    state: async (tabId, state, label) => {
      const id = await tabs.resolveTargetTab(tabId);
      return overlayState(id, { state, label });
    },
    sample: async (tabId, op) => {
      const id = await tabs.resolveTargetTab(tabId);
      return tell(id, { type: 'overlay-sample', op });
    },
    /**
     * Drive a path from inside the worker, the way a real action does.
     * Round-tripping each point through an external caller adds its own latency
     * and would make a lag measurement describe the test harness, not the
     * product.
     */
    path: async (tabId, { points, mode = 'glide', stepDelayMs = 9 }) => {
      const id = await tabs.resolveTargetTab(tabId);
      const started = Date.now();
      for (const p of points) {
        await cursor(id, { x: p.x, y: p.y, mode, state: 'running' });
        if (stepDelayMs) await sleep(stepDelayMs);
      }
      return { ok: true, points: points.length, ms: Date.now() - started, mode };
    },
  },
  lease: {
    state: () => lease.snapshot(),
    acquire: (reason) => lease.acquire({ reason }),
    yield: (reason) => lease.yieldToUser(reason),
    reset: () => lease.__testing.reset(),
  },
  debug: {
    attach: (tabId) => dbg.attach(tabId),
    detach: (tabId) => dbg.detach(tabId),
    ensure: (tabId) => dbg.ensureAttached(tabId),
    reconcile: (tabId) => dbg.reconcile(tabId),
    isAttached: (tabId) => dbg.isAttached(tabId),
    attachedTabIds: () => dbg.attachedTabIds(),
    send: (tabId, method, params) => dbg.sendCommand(tabId, method, params),
    // Run one tool as a given MCP client, the way a job from the daemon runs.
    asClient: (clientId, fn, args) => tabs.runAsClient(clientId, () => globalThis.__agentShell[fn](args)),
  },
  groups: {
    forDomain: (tabId, opts) => groups.groupForDomain(tabId, opts),
    sweep: (opts) => groups.sweepIdle(opts),
    list: () => groups.listGroups(),
  },
  refs: {
    invalidate: (tabId) => refs.invalidate(tabId),
    last: (tabId) => refs.lastSnapshotFor(tabId),
  },
  bridge: {
    configure: (opts) => bridge.configure(opts),
    start: () => bridge.start(),
    stop: () => bridge.stop(),
    status: () => bridge.status(),
    pollOnce: () => bridge.pollOnce(),
  },
  palette: PALETTE,
  labels: LABELS,
  storageKeys: STORAGE,
};

dialog.listen();

files.listen();
downloads.listen();
auth.listen(chrome, dbg.sendCommand);
consoleCapture.listen();

// ── panel presence, shortcuts, context menu, notifications ──────────────────
const panelPorts = new Set();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'cas-panel') return;
  panelPorts.add(port);
  port.onDisconnect.addListener(() => panelPorts.delete(port));
});
const panelIsOpen = () => panelPorts.size > 0;

commands.listen({
  stop: () => stop(),
  openPanel: async () => {
    const target = await tabs.getTarget().catch(() => null);
    const windowId = target?.windowId ?? (await chrome.windows.getLastFocused()).id;
    await chrome.sidePanel.open({ windowId }).catch(() => {});
  },
  logger: (line) => push({ step: 'command', line }),
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'cas-about-page', title: 'Ask agent about this page', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'cas-about-selection', title: 'Ask agent about selection', contexts: ['selection'] });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  // Record the request and open the panel. Deliberately no tool call: a context
  // menu that silently acts would let the agent do something because the person
  // right-clicked, without them having asked for it.
  await push({ step: 'context-menu', menuId: info.menuId, tabId: tab?.id ?? null, hasSelection: Boolean(info.selectionText) });
});

boot('worker-started');
