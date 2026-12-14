// Side panel: the place the user watches and stops the agent.
//
// It is not a chat. It shows one source of truth: chrome.storage.session for
// state, and chrome.storage.local for the action log, so the panel and the
// overlay can never disagree about what the agent is doing.

import { STORAGE } from './const.js';

const $ = (id) => document.getElementById(id);
const els = {
  dot: $('dot'),
  status: $('status'),
  pause: $('pause'),
  stop: $('stop'),
  target: $('target'),
  useCurrent: $('use-current'),
  release: $('release'),
  group: $('group'),
  confirm: $('confirm'),
  confirmText: $('confirm-text'),
  confirmAllow: $('confirm-allow'),
  confirmDeny: $('confirm-deny'),
  actions: $('actions').querySelector('tbody'),
  actionsEmpty: $('actions-empty'),
  optSubmit: $('opt-submit'),
  optOrigin: $('opt-origin'),
  policyNote: $('policy-note'),
  sites: $('sites'),
  sitesEmpty: $('sites-empty'),
  setup: $('setup'),
  setupLede: $('setup-lede'),
  setupDetail: $('setup-detail'),
  setupCopy: $('setup-copy'),
  setupCmd: $('setup-cmd'),
  setupStep1Title: $('setup-step1-title'),
  setupStep1Note: $('setup-step1-note'),
  setupRecheck: $('setup-recheck'),
};

// Tell the worker the panel is open. It uses this to decide whether a queued
// confirmation needs a desktop notification, because the panel itself is the better
// place to ask, and notifying when the person is already looking is noise.
const panelPort = chrome.runtime.connect({ name: 'cas-panel' });
panelPort.onDisconnect.addListener(() => {});

let plan = [];
let status = { state: 'IDLE', paused: false, target: null, grants: {}, pendingConfirms: [] };
let log = [];
let pendingGrant = null;
let confirmId = null;

async function call(message) {
  return chrome.runtime.sendMessage(message).catch((err) => ({ ok: false, message: String(err?.message ?? err) }));
}

/**
 * Every mark is drawn here, as SVG, and never as a character.
 *
 * An emoji or a dingbat is rendered by whatever font the platform picks, at a size
 * the CSS cannot control, in a colour that ignores currentColor. In a log that is
 * scanned rather than read, that variability is the difference between a row that
 * says "refused" at a glance and one that does not.
 */
const ICONS = {
  ok: '<path d="M3.2 8.4l3 3 6.6-6.8"/>',
  refused: '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>',
  aborted: '<path d="M6 3.6v8.8M10 3.6v8.8"/>',
  error: '<path d="M8 4.4v4.4"/><circle cx="8" cy="11.6" r="0.9" fill="currentColor" stroke="none"/>',
  pending: '<circle cx="8" cy="8" r="5.2"/>',
  active: '<path d="M5.4 3.6l6.4 4.4-6.4 4.4z" fill="currentColor" stroke="none"/>',
  done: '<path d="M3.2 8.4l3 3 6.6-6.8"/>',
  skipped: '<path d="M4.4 8h7.2"/>',
  pause: '<path d="M6 3.5v9M10 3.5v9"/>',
  resume: '<path d="M5.4 3.6l6.4 4.4-6.4 4.4z" fill="currentColor" stroke="none"/>',
};

/** A 16x16 inline SVG that inherits font size and colour. */
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICONS[name] ?? ICONS.pending;
  return svg;
}

const OUTCOME_WORD = { ok: '', refused: 'refused', aborted: 'aborted', error: 'error' };

function describeAction(entry) {
  const tool = entry.tool ?? entry.step ?? 'action';
  if (entry.step === 'lease-yielded-to-user' || entry.step === 'human-input') {
    return { text: 'paused by you', detail: entry.kind ?? '' };
  }
  const detail =
    entry.x !== undefined && entry.y !== undefined
      ? `(${Math.round(entry.x)}, ${Math.round(entry.y)})`
      : entry.ref
        ? entry.ref
        : entry.key
          ? entry.key
          : '';
  return { text: tool.replace(/_/g, ' '), detail };
}

/** The button is one control with two states, so its icon and label change together. */
function setPauseButton(which) {
  els.pause.textContent = '';
  els.pause.append(icon(which));
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = which === 'resume' ? 'Resume' : 'Pause';
  els.pause.append(label);
  els.pause.dataset.action = which;
}

/**
 * What the bridge says, in the terms the panel needs: connected or not, and if
 * not, which of the setup steps is missing.
 *
 * The daemon may be absent, present but not listening, or listening and refusing
 * our signature. Those are three different things to do something about, so they
 * are three different sentences.
 */
const BRIDGE_COPY = {
  'no-host': {
    lede: 'The extension is installed. It needs a small program on this computer to relay to your agent, and that program is not registered yet.',
    detail: 'The native messaging host is missing, which is what the installer writes.',
  },
  'no-secret': {
    lede: 'The relay is installed but did not hand over a pairing secret, so the extension cannot sign its requests yet.',
    detail: 'Re-run the installer. If it keeps failing, the host manifest may point at a missing file.',
  },
  unreachable: {
    lede: 'The relay is installed, but nothing is listening on its port. The daemon is not running.',
    detail: 'Start it with the command below and this panel updates on its own.',
  },
  'host-error': {
    lede: 'The relay is installed but did not answer when the extension asked it where the daemon is.',
    detail: 'Run browser-agent-shell-setup --dry-run to check the paths it wrote, then restart Chrome.',
  },
  unauthorized: {
    lede: 'The daemon answered and refused this extension. The pairing secret on the two sides does not match.',
    detail: 'Re-run the installer so both sides are given the same secret.',
  },
  unknown: {
    lede: 'This extension is the hands. The agent is a program on your computer, and the two are not talking yet.',
    detail: '',
  },
};

function bridgeHealth() {
  const bridge = status.bridge ?? {};
  const health = bridge.health ?? {};
  if (health.state === 'ok') return { ok: true, state: 'ok', detail: null };
  // A stored secret with a stopped loop has not been tried yet; treat that as
  // unknown rather than as a failure, so a fresh install does not flash an error.
  return { ok: false, state: health.state ?? 'unknown', detail: health.detail ?? null };
}

function renderSetup() {
  const bridge = status.bridge ?? {};
  const health = bridgeHealth();
  els.setup.hidden = health.ok;

  if (health.ok) return;

  const copy = BRIDGE_COPY[health.state] ?? BRIDGE_COPY.unknown;
  els.setupLede.textContent = copy.lede;
  els.setupDetail.textContent = health.detail ? `${copy.detail} (${health.detail})`.trim() : copy.detail;

  // Step one already happened if a secret exists: the relay is on this machine.
  const relayInstalled = Boolean(bridge.hasSecret);
  const steps = els.setup.querySelectorAll('.steps li');
  if (steps[0]) steps[0].dataset.done = relayInstalled ? '1' : '0';
  if (steps[2]) steps[2].dataset.done = '0';

  // The command shown is the one this machine actually needs next, and the step is
  // named for that command rather than for the whole setup.
  //
  // The relay being installed is not the same as the daemon running: brew install
  // puts the programs in place and the setup command registers the host, but nothing
  // is serving until the daemon starts. The native host now starts one on demand, so
  // the honest instruction at this point is "open the panel again", not "run a
  // command and keep the terminal open".
  const platform = detectPlatform();

  if (relayInstalled) {
    els.setupStep1Title.textContent = 'Start the daemon';
    els.setupStep1Note.textContent =
      'The native host starts it for you; press Check again. To run it yourself, use the command below.';
    els.setupCmd.textContent =
      platform === 'macos' ? 'browser-agent-shell' : 'node daemon/mcp/server.mjs --serve';
  } else {
    els.setupStep1Title.textContent = 'Install the daemon';
    els.setupStep1Note.textContent = {
      macos: 'In a terminal. Homebrew brings its own Node, so nothing else is needed.',
      windows: 'In PowerShell. Needs Node 22 or newer: winget install OpenJS.NodeJS.LTS',
      linux: 'In a terminal. Requires Node 22 or newer.',
    }[platform];
    els.setupCmd.textContent = {
      macos: [
        'brew tap browser-agent-shell/browser-agent-shell',
        'brew trust browser-agent-shell/browser-agent-shell',
        'brew install browser-agent-shell',
        'browser-agent-shell-setup',
      ].join('\n'),
      // Windows has no Homebrew, and no NativeMessagingHosts folder: the script
      // writes a launcher, writes the manifest, and registers it in the registry.
      windows: [
        'git clone https://github.com/browser-agent-shell/browser-agent-shell',
        'cd browser-agent-shell',
        'powershell -ExecutionPolicy Bypass -File scripts\\install-windows.ps1',
      ].join('\n'),
      linux: 'git clone https://github.com/browser-agent-shell/browser-agent-shell\ncd browser-agent-shell\nsh install.sh',
    }[platform];
  }
}

/**
 * Which install path to show.
 *
 * `navigator.platform` is deprecated and lies on some Chromium builds, but the
 * replacement, `userAgentData.platform`, is not available everywhere either. Reading
 * both and preferring the modern one covers the browsers this extension actually runs
 * in without guessing from the user agent string.
 */
function detectPlatform() {
  const raw = (navigator.userAgentData?.platform ?? navigator.platform ?? '').toLowerCase();
  if (/win/.test(raw)) return 'windows';
  if (/mac/.test(raw)) return 'macos';
  return 'linux';
}

/** macOS is the platform with a packaged install; everywhere else uses the clone. */
function isMac() {
  const platform = navigator.userAgentData?.platform ?? navigator.platform ?? '';
  return /mac/i.test(platform);
}

function renderStatus() {
  const paused = status.paused;
  const hasTarget = Boolean(status.target);
  const running = !paused && hasTarget && status.state === 'HELD';
  const connected = bridgeHealth().ok;

  // The dot has to match the words beside it.
  //
  // These were computed separately and drifted: no target set the dot to the red
  // "disconnected" state while the label still read "Agent is connected, idle", so
  // the panel showed a red alarm next to a reassurance. Both now come from one
  // decision, and red means one thing only: the agent is gone.
  const state = paused ? 'paused' : running ? 'running' : 'idle';
  els.dot.dataset.state = confirmId ? 'confirm' : state;

  if (paused) {
    els.status.textContent = 'Paused, agent still connected';
  } else if (running) {
    els.status.textContent = 'Agent is controlling this tab';
  } else if (!connected) {
    // "Connected" was a claim about the extension being alive, which is not what
    // the person needs to know. Say the thing that is missing instead.
    els.status.textContent = 'No agent connected';
  } else if (hasTarget) {
    els.status.textContent = 'Agent connected, idle';
  } else {
    els.status.textContent = 'Agent connected, no tab selected';
  }
  setPauseButton(paused ? 'resume' : 'pause');
  els.pause.dataset.action = paused ? 'resume' : 'pause';

  // The Target line names the tab, not just the domain: a panel that says
  // "Canva" while the user looks at another tab is the bug this avoids.
  // "Use current tab" stays available even while a tab is held: pointing the agent
  // at a different tab is a normal thing to want. Only "Release" is conditional,
  // because with nothing held it would suggest there is something to let go of.
  els.release.hidden = !status.target;

  if (status.target) {
    const title = status.target.title || status.target.url || `tab ${status.target.tabId}`;
    // The title is what a person recognises; the id is what the agent and the audit
    // log refer to. Both, with the id in monospace so it can be compared by eye.
    els.target.textContent = '';
    const titleEl = document.createElement('span');
    titleEl.textContent = title;
    const idEl = document.createElement('span');
    idEl.className = 'tab-id';
    idEl.textContent = `tab ${status.target.tabId}`;
    els.target.append(titleEl, document.createTextNode(' '), idEl);
    els.target.title = status.target.url ?? '';
    // The Group row states what is actually true rather than implying the agent
    // grouped something. Tabs the agent opens go into the Agent group; a tab the
    // person opened is deliberately left in whatever group they put it in. Saying
    // "not in Agent group" for their tab is honest; saying "group 12" for it would
    // look like the agent had taken it over.
    const opener = status.target.owned ? 'opened by agent' : 'opened by you';
    const grouped = status.target.groupId >= 0;
    const name = status.target.groupTitle ? `"${status.target.groupTitle}"` : 'unnamed group';
    if (!grouped) {
      els.group.textContent = `not in a group, ${opener}`;
    } else if (status.target.agentGroup) {
      els.group.textContent = `agent group ${name}, ${opener}`;
    } else {
      els.group.textContent = `your group ${name}, ${opener}`;
    }
  } else {
    // Nothing to describe: the row says why it is empty instead of a fact about no tab.
    els.target.textContent = 'No tab selected';
    els.group.textContent = 'None';
  }
}

function renderLog() {
  const rows = log
    .filter((e) => e.step === 'action' || e.step === 'lease-yielded-to-user' || e.step === 'human-input')
    .slice(-12)
    .reverse();
  els.actions.textContent = '';
  els.actionsEmpty.hidden = rows.length > 0;
  for (const entry of rows) {
    const tr = document.createElement('tr');
    const outcome = entry.outcome ?? 'aborted';
    tr.dataset.outcome = outcome;
    const { text, detail } = describeAction(entry);
    const mark = document.createElement('td');
    mark.className = 'mark';
    mark.append(icon(outcome in ICONS ? outcome : 'pending'));
    const what = document.createElement('td');
    what.className = 'what';
    what.textContent = `${text}${detail ? ` ${detail}` : ''}${OUTCOME_WORD[outcome] ? ` · ${OUTCOME_WORD[outcome]}` : ''}`;
    const when = document.createElement('td');
    when.className = 'when';
    when.textContent = new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    tr.append(mark, what, when);
    els.actions.append(tr);
  }
}

function renderSites() {
  const grants = Object.entries(status.grants ?? {});
  els.sites.textContent = '';
  els.sitesEmpty.hidden = grants.length > 0 || Boolean(pendingGrant);
  for (const [origin, info] of grants) {
    const li = document.createElement('li');
    const originEl = document.createElement('span');
    originEl.className = 'origin';
    originEl.textContent = origin;
    const scope = document.createElement('span');
    scope.className = 'scope';
    scope.textContent = info.scope === 'always' ? 'always' : 'this session';
    const forget = document.createElement('button');
    forget.className = 'forget';
    forget.type = 'button';
    forget.textContent = 'Forget';
    forget.dataset.origin = origin;
    forget.setAttribute('aria-label', `Forget ${origin}`);
    forget.addEventListener('click', async () => {
      await call({ type: 'forget', origin });
      await refresh();
    });
    li.append(originEl, scope, forget);
    els.sites.append(li);
  }

  if (pendingGrant) {
    const li = document.createElement('li');
    li.className = 'grant-request';
    const originEl = document.createElement('span');
    originEl.className = 'origin';
    originEl.textContent = pendingGrant.origin;
    const session = document.createElement('button');
    session.className = 'btn btn-allow';
    session.type = 'button';
    session.id = 'grant-session';
    session.textContent = 'Allow for this session';
    session.addEventListener('click', async () => {
      await call({ type: 'grant', origin: pendingGrant.origin, scope: 'session' });
      pendingGrant = null;
      await refresh();
    });
    // "Always allow" is a separate click, never a checkbox on the same row: a
    // mis-click must not become permanent access.
    const always = document.createElement('button');
    always.className = 'forget';
    always.type = 'button';
    always.id = 'grant-always';
    always.textContent = 'Always allow';
    always.addEventListener('click', async () => {
      await call({ type: 'grant', origin: pendingGrant.origin, scope: 'always' });
      pendingGrant = null;
      await refresh();
    });
    li.append(originEl, session, always);
    els.sites.append(li);
  }
}

function renderConfirm() {
  const pending = status.pendingConfirms?.[0];
  const id = pending?.id ?? confirmId;
  els.confirm.hidden = !id;
  if (id) {
    confirmId = id;
    els.confirmText.textContent = pending?.summary ?? 'Waiting for you to confirm.';
  } else {
    confirmId = null;
  }
}

function renderPolicy() {
  const p = status.policy ?? { originAutoAllow: true, submitConfirm: 'session' };
  // The checkbox reads "Ask before submit"; checked means ask every time.
  els.optSubmit.checked = p.submitConfirm === 'always';
  els.optOrigin.checked = p.originAutoAllow !== true;
  els.policyNote.textContent = p.submitConfirm === 'always'
    ? 'Asks on every submit, send, pay or delete.'
    : p.submitConfirm === 'session'
      ? 'Asks once per session, then stays quiet.'
      : 'Never asks. Submit-shaped actions run directly.';
}

function renderPlan() {
  const list = document.getElementById('plan');
  const empty = document.getElementById('plan-empty');
  if (!list) return;
  list.textContent = '';
  if (empty) empty.hidden = plan.length > 0;
  for (const step of plan) {
    const li = document.createElement('li');
    li.dataset.status = step.status;
    const label = document.createElement('span');
    label.textContent = step.title;
    li.append(icon(step.status ?? 'pending'), label);
    list.append(li);
  }
}

async function togglePolicy(patch) {
  await call({ type: 'set-policy', patch });
  await refresh();
}

els.optSubmit.addEventListener('change', () =>
  togglePolicy({ submitConfirm: els.optSubmit.checked ? 'always' : 'never' }),
);
els.optOrigin.addEventListener('change', () =>
  togglePolicy({ originAutoAllow: !els.optOrigin.checked }),
);

els.setupCopy?.addEventListener('click', async () => {
  const text = els.setupCmd.textContent ?? '';
  try {
    await navigator.clipboard.writeText(text);
    els.setupCopy.textContent = 'Copied';
    setTimeout(() => {
      els.setupCopy.textContent = 'Copy';
    }, 1400);
  } catch {
    // Clipboard access can be refused in a panel; the command is selectable anyway.
    els.setupCopy.textContent = 'Select it';
  }
});

els.setupRecheck?.addEventListener('click', async () => {
  els.setupRecheck.disabled = true;
  els.setupRecheck.textContent = 'Checking';
  await call({ type: 'bridge-recheck' }).catch(() => null);
  await refresh();
  els.setupRecheck.disabled = false;
  els.setupRecheck.textContent = 'Check again';
});

function render() {
  renderStatus();
  renderSetup();
  renderPolicy();
  renderPlan();
  renderLog();
  renderSites();
  renderConfirm();
}

async function refresh() {
  const res = await call({ type: 'status' });
  if (res?.ok) status = res.result;
  const got = await chrome.storage.local.get(STORAGE.LOG);
  log = Array.isArray(got[STORAGE.LOG]) ? got[STORAGE.LOG] : [];
  const session = await chrome.storage.session.get([STORAGE.SESSION, 'cas.pendingGrant']);
  pendingGrant = session['cas.pendingGrant'] ?? null;
  const saved = session[STORAGE.SESSION];
  plan = saved?.plan?.steps ?? [];
  if (saved) {
    status.state = saved.lease?.state ?? status.state;
    status.paused = saved.paused ?? saved.lease?.paused ?? status.paused;
    status.target = saved.target ?? status.target;
    status.pendingConfirms = status.pendingConfirms ?? [];
  }
  render();
}

els.useCurrent?.addEventListener('click', async () => {
  await call({ type: 'adopt-active' });
  await refresh();
});

els.release?.addEventListener('click', async () => {
  await call({ type: 'release-target', reason: 'panel' });
  await refresh();
});

els.pause.addEventListener('click', async () => {
  const action = els.pause.dataset.action === 'resume' ? 'resume' : 'pause';
  await call({ type: action });
  await refresh();
});

els.stop.addEventListener('click', async () => {
  await call({ type: 'pause', reason: 'stop-button' });
  await refresh();
});

els.confirmAllow.addEventListener('click', async () => {
  if (!confirmId) return;
  await call({ type: 'confirm', id: confirmId, allow: true });
  confirmId = null;
  await refresh();
});

els.confirmDeny.addEventListener('click', async () => {
  if (!confirmId) return;
  await call({ type: 'confirm', id: confirmId, allow: false });
  confirmId = null;
  await refresh();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' || area === 'local') refresh();
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.type === 'confirm-pending' || message.type === 'confirm-resolved') refresh();
  if (message.type === 'grant-pending') refresh();
});

refresh();
setInterval(() => {
  // Light refresh only while a confirmation is on screen; otherwise storage
  // events drive rendering (no polling, so the worker can sleep).
  if (!els.confirm.hidden) refresh();
}, 1500);
