#!/usr/bin/env node
// Native messaging host - how the extension learns where the daemon is, without
// anyone typing a secret.
//
// Chrome starts this process when the extension calls
// `chrome.runtime.connectNative('com.browser_agent_shell')`. It reads the daemon's
// session file (written 0600 by `daemon/session.mjs`) and answers with the port and
// secret. The extension then talks to the daemon over loopback HTTP as usual.
//
// Wire format (Chrome's native messaging spec):
//   in  : [uint32 length, native byte order][UTF-8 JSON]
//   out : same
// Strictly one message per request; stdin closing means Chrome is done with us.
//
// Rules that this file must not break:
//   * nothing but framed messages on stdout - a stray console.log corrupts the
//     channel and Chrome kills the host;
//   * never print the secret to stderr either, because stderr ends up in Chrome's
//     own logs;
//   * refuse to answer when the daemon is not running, instead of handing back a
//     stale port that will fail confusingly later.

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

async function answer(request) {
  const type = request?.type ?? 'config';
  if (type === 'ping') return { ok: true, pong: true, session: sessionPath() };

  if (type !== 'config') {
    return { ok: false, code: 'UNKNOWN_REQUEST', message: `unknown request type: ${type}` };
  }

  const session = readSession();
  if (session && isAlive(session)) return describeSession(session);

  // No daemon, or a stale session file. Start one.
  //
  // This host is the only program Chrome can launch, so it is the only thing that
  // can start the daemon without the person opening a terminal. Without this, "brew
  // install" left them with an extension that said "no agent connected" and no clue
  // that a second program had to be run by hand - reported exactly that way.
  // Tests run this host with a temporary HOME and must not leave daemons behind on
  // the real machine, so they turn the auto-start off and check the refusal text.
  const autostart = process.env.CAS_NO_AUTOSTART !== '1';
  const started = autostart ? startDaemonProcess() : { ok: false, message: 'auto-start is off in this environment' };
  if (!started.ok) {
    return {
      ok: false,
      code: session ? 'DAEMON_STALE' : 'DAEMON_NOT_RUNNING',
      message:
        `${session ? 'The recorded daemon is no longer running' : 'No daemon is running'} and it ` +
        `could not be started (${started.message}). Expected ${sessionPath()}. ` +
        'Start it once by hand: browser-agent-shell',
    };
  }

  // The daemon writes the session file once the bridge is listening. Waiting here
  // rather than telling the extension to retry keeps the failure in one place: by
  // the time this host answers, either the daemon is usable or the reason is known.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const fresh = readSession();
    if (fresh && isAlive(fresh)) return { ...describeSession(fresh), started: true };
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return {
    ok: false,
    code: 'DAEMON_SLOW',
    message: 'The daemon was started but did not publish a session file within 8 seconds.',
  };
}

/**
 * Launch the daemon detached, in bridge-only mode.
 *
 * `--serve` and not the stdio mode: this process has no MCP client to read from, and
 * stdin here is Chrome's message pipe, which closes as soon as the host answers. In
 * stdio mode the daemon would exit the instant it started.
 *
 * The Node binary is `process.execPath`, which is the interpreter Chrome is already
 * running this file with, so there is no PATH guessing and no dependence on nvm.
 */
function startDaemonProcess() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const entry = path.join(here, 'mcp', 'server.mjs');
    if (!fs.existsSync(entry)) {
      return { ok: false, message: `the daemon entry point is missing at ${entry}` };
    }
    const child = spawn(process.execPath, [entry, '--serve'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CAS_DAEMON_DETACHED: '1' },
    });
    child.unref();
    return { ok: true, pid: child.pid };
  } catch (err) {
    return { ok: false, message: String(err?.message ?? err) };
  }
}


async function main() {
  const request = readMessage();
  // A host started by Chrome always gets a message; if not, answer the safest thing
  // rather than hanging (Chrome would show the host as failed with no reason).
  writeMessage(await answer(request ?? { type: 'config' }));
  process.exit(0);
}

main().catch((err) => {
  // Chrome shows only "native host has exited" when this process dies silently, so
  // the reason has to go out as a framed answer, not to stderr.
  try {
    writeMessage({ ok: false, code: 'HOST_ERROR', message: String(err?.message ?? err).slice(0, 300) });
  } catch {
    /* stdout already gone */
  }
  process.exit(1);
});
