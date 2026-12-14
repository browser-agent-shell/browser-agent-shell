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

/** tabId -> { since, entries: [{ level, text, at, url, line, documentId }] } */
const buffers = new Map();
const installed = new Set();
/**
 * tabId -> documentId of the top frame, from webNavigation.onCommitted.
 *
 * Each entry is tagged with the document it came from and reads keep only the current
 * document's. Clearing the buffer instead lost errors: the snapshot's documentId and
 * the null passed at selection disagreed, so taking a snapshot wiped the console, and
 * a page that threw while loading after a click showed nothing.
 */
const currentDocument = new Map();

const LEVELS = new Set(['log', 'info', 'warning', 'error', 'debug', 'assert', 'trace']);

export async function install(tabId, documentId = null) {
  if (!installed.has(tabId)) {
    installed.add(tabId);
    chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {}).catch(() => {});
  }
  if (!buffers.has(tabId)) buffers.set(tabId, { since: Date.now(), entries: [] });
  if (!currentDocument.has(tabId)) {
    // The document the tab shows now, so entries are tagged from the first one.
    const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId: 0 }).catch(() => null);
    const id = frame?.documentId ?? documentId;
    if (id) currentDocument.set(tabId, id);
  }
  return { tabId, entries: buffers.get(tabId).entries.length };
}

/** The top frame committed a new document: later entries belong to it. */
export function noteDocument(tabId, documentId) {
  if (documentId) currentDocument.set(tabId, documentId);
}

export function forget(tabId) {
  installed.delete(tabId);
  buffers.delete(tabId);
  currentDocument.delete(tabId);
}

function push(tabId, entry) {
  let buffer = buffers.get(tabId);
  if (!buffer) {
    buffer = { since: Date.now(), entries: [] };
    buffers.set(tabId, buffer);
  }
  buffer.entries.push({ ...entry, documentId: currentDocument.get(tabId) ?? null });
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
  // The preview first: for an object, `description` is just "Object" or "Array(3)".
  if (arg.preview?.properties) {
    const body = arg.preview.properties.map((p) => (arg.preview.subtype === 'array' ? p.value : `${p.name}: ${p.value}`)).join(', ');
    const more = arg.preview.overflow ? ', …' : '';
    return arg.preview.subtype === 'array' ? `[${body}${more}]` : `{${body}${more}}`;
  }
  if (arg.description) return arg.description;
  return arg.type ?? '';
}

/** Apply console format specifiers (%s %d %i %f %o %O %c) the way DevTools shows them. */
function formatArgs(args) {
  if (!args.length || args[0]?.type !== 'string' || !/%[sdifoOc]/.test(args[0].value)) {
    return args.map(describe).filter(Boolean).join(' ');
  }
  const rest = args.slice(1);
  let i = 0;
  const head = args[0].value.replace(/%([sdifoOc])/g, (match, spec) => {
    if (i >= rest.length) return match;
    const arg = rest[i++];
    if (spec === 'c') return ''; // CSS styling: no text
    if (spec === 'd' || spec === 'i') return String(Math.trunc(Number(arg?.value ?? arg?.description)));
    if (spec === 'f') return String(Number(arg?.value ?? arg?.description));
    return describe(arg);
  });
  return [head, ...rest.slice(i).map(describe)].filter(Boolean).join(' ');
}

export function noteConsole(tabId, params) {
  const rawLevel = String(params?.type ?? 'log').toLowerCase();
  const level = LEVELS.has(rawLevel) ? rawLevel : 'log';
  const text = formatArgs(params?.args ?? []);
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
  const documentId = currentDocument.get(tabId) ?? null;
  if (!buffer) return { entries: [], total: 0, documentId, capturingSince: null };
  // Only the current document: the previous page's console is not evidence about this one.
  const ofDocument = buffer.entries.filter((e) => !documentId || !e.documentId || e.documentId === documentId);
  const wanted = level ? ofDocument.filter((e) => e.level === level) : ofDocument;
  const slice = wanted
    .slice(-Math.max(1, Math.min(200, limit)))
    .map(({ documentId: _doc, ...entry }) => entry);
  return {
    entries: slice,
    total: wanted.length,
    documentId,
    // Lines logged before this moment were never seen: absence before it is not evidence.
    capturingSince: new Date(buffer.since).toISOString(),
  };
}

export function listen(chromeApi = chrome) {
  chromeApi.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    if (method === 'Runtime.consoleAPICalled') noteConsole(tabId, params);
    else if (method === 'Runtime.exceptionThrown') noteException(tabId, params);
  });
  chromeApi.webNavigation?.onCommitted?.addListener((details) => {
    if (details.frameId === 0) noteDocument(details.tabId, details.documentId);
  });
  chromeApi.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === 'number') forget(source.tabId);
  });
}
