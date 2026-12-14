// Audit log: one JSONL line per tool call, and deliberately nothing else.
//
// What must never appear here: typed text, field values, page text, screenshot
// data, the bridge secret. The log answers "what did the agent do, when, and how
// did it end" — not "what did the user type". Args are therefore reduced to a
// sha256 over a canonical (sorted-key) JSON string, truncated to 16 hex chars:
// enough to correlate two calls with identical arguments, not enough to recover
// them.
//
// Path: CAS_AUDIT_PATH, else ~/.browser-agent-shell/audit.jsonl.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const OUTCOMES = Object.freeze(['ok', 'refused', 'aborted', 'error', 'timeout']);

/** Codes that mean "the product refused on purpose", mapped like sw.js outcomeOf. */
const REFUSAL_CODES = new Set([
  'PAUSED',
  'SENSITIVE_FIELD',
  'ORIGIN_NOT_GRANTED',
  'NEEDS_CONFIRM',
  'TAB_NOT_OWNED',
  'STALE_REF',
  'BAD_ARGS',
  'OVERLAY_UNAVAILABLE',
  'PRIVILEGED_PAGE',
  'UNKNOWN_TOOL',
]);

export function auditPath() {
  const fromEnv = process.env.CAS_AUDIT_PATH;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return path.join(os.homedir(), '.browser-agent-shell', 'audit.jsonl');
}

/** JSON with object keys sorted at every depth, so equal args hash equally. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/** sha256(canonical args), first 16 hex chars. */
export function argsHash(args) {
  return crypto.createHash('sha256').update(canonicalJson(args ?? {})).digest('hex').slice(0, 16);
}

/** Map an error/refusal code to one of OUTCOMES. */
export function outcomeForCode(code) {
  if (!code) return 'error';
  if (code === 'TIMEOUT' || code === 'RESULT_TIMEOUT' || code === 'NOT_DELIVERED') return 'timeout';
  if (code === 'LEASE_LOST' || code === 'ABORTED' || code === 'SHUTDOWN') return 'aborted';
  if (REFUSAL_CODES.has(code)) return 'refused';
  return 'error';
}

// Serialise appends so two concurrent calls cannot interleave inside a line.
let writing = Promise.resolve();

/**
 * Append one audit line. Only whitelisted fields are written; anything else in
 * `entry` is ignored, so a caller cannot accidentally leak page text.
 */
export function record({ tool, args, outcome, code, ms, at = Date.now() } = {}) {
  if (typeof tool !== 'string' || tool.length === 0) throw new TypeError('audit.record needs a tool name');
  if (!OUTCOMES.includes(outcome)) throw new TypeError(`audit.record outcome must be one of ${OUTCOMES.join(', ')}`);
  const entry = { at, tool, argsHash: argsHash(args), outcome, ms: Math.max(0, Math.round(Number(ms) || 0)) };
  if (code) entry.code = String(code);
  const line = `${JSON.stringify(entry)}\n`;
  const file = auditPath();
  writing = writing
    .catch(() => {})
    .then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
    });
  return writing.then(() => entry);
}

/** Read the audit log back (tests and diagnostics). */
export async function readAudit(file = auditPath()) {
  const text = await fs.readFile(file, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return '';
    throw err;
  });
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}
