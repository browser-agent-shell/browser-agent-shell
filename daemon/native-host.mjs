#!/usr/bin/env node
// Native messaging host — how the extension learns where the daemon is, without
// anyone typing a secret.
//
// Chrome starts this process when the extension calls
// `chrome.runtime.connectNative('com.chrome_agent_shell')`. It reads the daemon's
// session file (written 0600 by `daemon/session.mjs`) and answers with the port and
// secret. The extension then talks to the daemon over loopback HTTP as usual.
//
// Wire format (Chrome's native messaging spec):
//   in  : [uint32 length, native byte order][UTF-8 JSON]
//   out : same
// Strictly one message per request; stdin closing means Chrome is done with us.
//
// Rules that this file must not break:
//   * nothing but framed messages on stdout — a stray console.log corrupts the
//     channel and Chrome kills the host;
//   * never print the secret to stderr either, because stderr ends up in Chrome's
//     own logs;
//   * refuse to answer when the daemon is not running, instead of handing back a
//     stale port that will fail confusingly later.

import fs from 'node:fs';
import { readSession, isAlive, sessionPath } from './session.mjs';

const MAX_MESSAGE_BYTES = 1024 * 1024;

/** Read one native message, or null at EOF. */
function readMessage() {
  const header = Buffer.alloc(4);
  let read = 0;
  while (read < 4) {
    // Read the length prefix synchronously: Chrome sends one message at a time and
    // the process is short-lived, so a blocking read keeps this simple and exact.
    const chunk = tryReadSync(4 - read);
    if (!chunk) return null;
    chunk.copy(header, read);
    read += chunk.length;
  }
  const length = header.readUInt32LE(0);
  if (length === 0 || length > MAX_MESSAGE_BYTES) return null;
  const body = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const chunk = tryReadSync(length - got);
    if (!chunk) return null;
    chunk.copy(body, got);
    got += chunk.length;
  }
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

function tryReadSync(byteCount) {
  const buffer = Buffer.alloc(byteCount);
  try {
    const n = fs.readSync(0, buffer, 0, byteCount, null);
    if (n === 0) return null;
    return buffer.subarray(0, n);
  } catch (err) {
    if (err?.code === 'EAGAIN') {
      // stdin is non-blocking; a tiny wait is cheaper than a busy loop.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      return tryReadSync(byteCount);
    }
    return null;
  }
}

function writeMessage(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

function describeSession(session) {
  return {
    ok: true,
    host: session.host ?? '127.0.0.1',
    port: session.port,
    secret: session.secret,
    daemonPid: session.pid ?? null,
    version: session.version ?? null,
    startedAt: session.startedAt ?? null,
  };
}

function answer(request) {
  const type = request?.type ?? 'config';
  if (type === 'ping') return { ok: true, pong: true, session: sessionPath() };

  if (type !== 'config') {
    return { ok: false, code: 'UNKNOWN_REQUEST', message: `unknown request type: ${type}` };
  }

  const session = readSession();
  if (!session) {
    return {
      ok: false,
      code: 'DAEMON_NOT_RUNNING',
      message:
        'No daemon session file. Start the daemon (npm run daemon) and try again; ' +
        `expected ${sessionPath()}.`,
    };
  }
  if (!isAlive(session)) {
    return {
      ok: false,
      code: 'DAEMON_STALE',
      message: 'The recorded daemon is no longer running. Restart it; the session file is left over.',
    };
  }
  return describeSession(session);
}

function main() {
  const request = readMessage();
  // A host started by Chrome always gets a message; if not, answer the safest thing
  // rather than hanging (Chrome would show the host as failed with no reason).
  writeMessage(answer(request ?? { type: 'config' }));
  process.exit(0);
}

main();
