// Console + exception capture.
//
// Why: when an agent's own action breaks a page, the symptom is usually an
// uncaught exception or a console.error - and without this the agent sees a
// visually unchanged page and guesses at the cause. `Runtime.exceptionThrown` is
// the more important of the two: a page can log nothing and still be broken.
//
// Everything captured here is page-controlled text. It is returned to the agent
// inside the untrusted envelope by the daemon, like any other page string.

const MAX_BUFFER = 200;

/** tabId -> { documentId, entries: [{ level, text, at, url, line }] } */
const buffers = new Map();
const installed = new Set();

const LEVELS = new Set(['log', 'info', 'warning', 'error', 'debug', 'assert', 'trace']);

export async function install(tabId, documentId = null) {
  if (!installed.has(tabId)) {
    installed.add(tabId);
    chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {}).catch(() => {});
  }
  const current = buffers.get(tabId);
  if (current && current.documentId !== documentId) {
    // New document: the previous page's console is not evidence about this one.
    buffers.set(tabId, { documentId, entries: [] });
  } else if (!current) {
    buffers.set(tabId, { documentId, entries: [] });
  }
  return { tabId, entries: buffers.get(tabId).entries.length };
}

export function forget(tabId) {
  installed.delete(tabId);
  buffers.delete(tabId);
}

function push(tabId, entry) {
  let buffer = buffers.get(tabId);
  if (!buffer) {
    buffer = { documentId: null, entries: [] };
    buffers.set(tabId, buffer);
  }
  buffer.entries.push(entry);
  if (buffer.entries.length > MAX_BUFFER) buffer.entries.splice(0, buffer.entries.length - MAX_BUFFER);
}

/** Trim a console argument to something readable without dragging in objects. */
function describe(arg) {
  if (!arg) return '';
  if (typeof arg.value === 'string') return arg.value;
  if (arg.value !== undefined) {
    try {
      return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value);
    } catch {
      return '[unserialisable]';
    }
  }
  if (arg.description) return arg.description;
  if (arg.preview?.properties) {
    return `{${arg.preview.properties.map((p) => `${p.name}: ${p.value}`).join(', ')}}`;
  }
  return arg.type ?? '';
}

export function noteConsole(tabId, params) {
  const rawLevel = String(params?.type ?? 'log').toLowerCase();
  const level = LEVELS.has(rawLevel) ? rawLevel : 'log';
  const text = (params?.args ?? []).map(describe).filter(Boolean).join(' ');
  if (!text) return;
  push(tabId, {
    level,
    text: text.slice(0, 2000),
    at: Date.now(),
    url: params?.url ?? null,
    line: params?.lineNumber ?? null,
  });
}

export function noteException(tabId, params) {
  const details = params?.exceptionDetails ?? {};
  const text =
    details.exception?.description ??
    details.text ??
    'Uncaught exception';
  push(tabId, {
    level: 'error',
    text: String(text).slice(0, 2000),
    at: Date.now(),
    url: details.url ?? null,
    line: details.lineNumber ?? null,
    uncaught: true,
  });
}

export function read(tabId, { limit = 50, level = null } = {}) {
  const buffer = buffers.get(tabId);
  if (!buffer) return { entries: [], total: 0 };
  const wanted = level ? buffer.entries.filter((e) => e.level === level) : buffer.entries;
  const slice = wanted.slice(-Math.max(1, Math.min(200, limit)));
  return { entries: slice, total: wanted.length };
}

export function listen(chromeApi = chrome) {
  chromeApi.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    if (method === 'Runtime.consoleAPICalled') noteConsole(tabId, params);
    else if (method === 'Runtime.exceptionThrown') noteException(tabId, params);
  });
  chromeApi.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === 'number') forget(source.tabId);
  });
}
