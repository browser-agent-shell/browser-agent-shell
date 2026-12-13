// Session file: how the daemon hands its port and secret to the extension.
//
// Why a file and not a command-line argument: the native messaging host is started
// by Chrome, not by the person, so it cannot receive flags. It reads this file and
// answers the extension's "where is the daemon?" question over the native
// messaging channel. That is the whole handoff — no secret is ever typed by a
// human, and none travels through a shell history.
//
// Permissions matter here: the file holds the HMAC secret, so it is written 0600
// inside a 0700 directory. Anything that can read it can talk to the daemon.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function stateDir(home = os.homedir()) {
  return path.join(home, '.browser-agent-shell');
}

export function sessionPath(home = os.homedir()) {
  return path.join(stateDir(home), 'session.json');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by umask on some systems; set it explicitly.
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort: a shared dir is still better than no dir */
  }
}

/** Write the session file atomically, so a reader never sees half a document. */
export function writeSession({ port, secret, pid = process.pid, version = null }, home = os.homedir()) {
  const dir = stateDir(home);
  ensureDir(dir);
  const target = sessionPath(home);
  const temporary = `${target}.${process.pid}.tmp`;
  const payload = {
    port,
    secret,
    pid,
    version,
    host: '127.0.0.1',
    startedAt: Date.now(),
  };
  fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    /* ignore */
  }
  return target;
}

/** Read the session file, or null when the daemon has not started. */
export function readSession(home = os.homedir()) {
  try {
    const raw = fs.readFileSync(sessionPath(home), 'utf8');
    const parsed = JSON.parse(raw);
    if (!Number.isInteger(parsed?.port) || typeof parsed?.secret !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Remove the session file. Called on a clean shutdown. */
export function clearSession(home = os.homedir()) {
  try {
    fs.unlinkSync(sessionPath(home));
    return true;
  } catch {
    return false;
  }
}

/** True when the recorded pid is one that still exists. */
export function isAlive(session) {
  if (!session?.pid) return false;
  try {
    process.kill(session.pid, 0);
    return true;
  } catch {
    return false;
  }
}
