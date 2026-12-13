// Session file + native messaging host, tested without touching the real home
// directory or a real browser.
//
// The host is the one place a secret crosses a process boundary, so the tests are
// about three things: the framing is exactly Chrome's, the file permissions are
// 0600, and a missing/stale daemon produces a refusal rather than a stale port.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { clearSession, isAlive, readSession, sessionPath, stateDir, writeSession } from '../../daemon/session.mjs';
import { adoptPersistentSecret, getSecret, isEnvSecret } from '../../daemon/pairing.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOST = path.join(ROOT, 'daemon/native-host.mjs');

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cas-home-'));
}

/** Speak the native messaging protocol to the host, exactly as Chrome does. */
function askHost(hostPath, message, { home, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hostPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      // CAS_NO_AUTOSTART keeps a unit test from leaving real daemons on the machine:
      // the host starts one when the session file is missing, which is right in
      // production and wrong in a test that uses a throwaway HOME.
      env: { ...process.env, CAS_NO_AUTOSTART: '1', HOME: home ?? os.homedir(), ...env },
    });
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    child.stdin.end(Buffer.concat([header, body]));

    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    const stderr = [];
    child.stderr.on('data', (d) => stderr.push(d.toString()));
    child.on('exit', (code) => {
      const out = Buffer.concat(chunks);
      if (out.length < 4) {
        reject(new Error(`host wrote ${out.length} bytes (exit ${code}); stderr: ${stderr.join('')}`));
        return;
      }
      const length = out.readUInt32LE(0);
      try {
        resolve(JSON.parse(out.subarray(4, 4 + length).toString('utf8')));
      } catch (err) {
        reject(new Error(`host output was not JSON: ${err.message}`));
      }
    });
  });
}

test('session: written 0600 in a 0700 directory, readable back', () => {
  const home = tempHome();
  const file = writeSession({ port: 9001, secret: 'a'.repeat(64), pid: process.pid }, home);

  assert.equal(file, sessionPath(home));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the secret file must be owner-only');
  assert.equal(fs.statSync(stateDir(home)).mode & 0o777, 0o700);

  const read = readSession(home);
  assert.equal(read.port, 9001);
  assert.equal(read.secret, 'a'.repeat(64));
  assert.equal(read.pid, process.pid);
  assert.equal(isAlive(read), true, 'our own pid is alive');

  assert.equal(clearSession(home), true);
  assert.equal(readSession(home), null);
  assert.equal(clearSession(home), false, 'clearing twice is not an error');
});

test('session: a corrupt or partial file reads as "no session"', () => {
  const home = tempHome();
  fs.mkdirSync(stateDir(home), { recursive: true });
  fs.writeFileSync(sessionPath(home), '{"port": "not a number"');
  assert.equal(readSession(home), null);
  fs.writeFileSync(sessionPath(home), JSON.stringify({ port: 'not a number', secret: 1 }));
  assert.equal(readSession(home), null);
});

test('session: a dead pid is reported as not alive', () => {
  // PID 999999 is above the practical max on Linux/macOS, so kill(pid, 0) fails.
  assert.equal(isAlive({ pid: 999999 }), false);
  assert.equal(isAlive({}), false);
});

test('pairing: the persistent secret is created once and reused', () => {
  const home = tempHome();
  const before = isEnvSecret();
  if (before) {
    // The environment overrides the file by design; nothing to test here.
    assert.equal(adoptPersistentSecret({ home }).source, 'env');
    return;
  }
  const first = adoptPersistentSecret({ home });
  assert.equal(first.created, true);
  assert.ok(first.secret.length >= 32);
  assert.equal(fs.statSync(path.join(stateDir(home), 'secret')).mode & 0o777, 0o600);

  const second = adoptPersistentSecret({ home });
  assert.equal(second.created, false);
  assert.equal(second.secret, first.secret, 'a restart must not invalidate the extension');
  assert.equal(getSecret(), first.secret);
});

test('host: answers with the session record, framed as Chrome expects', async () => {
  const home = tempHome();
  writeSession({ port: 9010, secret: 'b'.repeat(64), pid: process.pid, version: '0.0.1' }, home);

  const answer = await askHost(HOST, { type: 'config' }, { home });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.port, 9010);
  assert.equal(answer.secret, 'b'.repeat(64));
  assert.equal(answer.host, '127.0.0.1');
  assert.equal(answer.daemonPid, process.pid);
  assert.equal(answer.version, '0.0.1');
});

test('host: refuses clearly when no daemon has run', async () => {
  const home = tempHome();
  const answer = await askHost(HOST, { type: 'config' }, { home });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'DAEMON_NOT_RUNNING');
  assert.match(answer.message, /could not be started/);
  assert.equal(answer.secret, undefined, 'a refusal must never carry a secret');
});

test('host: refuses a stale session instead of handing out a dead port', async () => {
  const home = tempHome();
  writeSession({ port: 9011, secret: 'c'.repeat(64), pid: 999999 }, home);
  const answer = await askHost(HOST, { type: 'config' }, { home });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'DAEMON_STALE');
  assert.equal(answer.secret, undefined);
});

test('host: unknown request types are refused, ping is answered', async () => {
  const home = tempHome();
  const unknown = await askHost(HOST, { type: 'steal-the-secret' }, { home });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_REQUEST');

  const ping = await askHost(HOST, { type: 'ping' }, { home });
  assert.equal(ping.ok, true);
  assert.equal(ping.pong, true);
});

test('host: stdout carries exactly one framed message and nothing else', async () => {
  const home = tempHome();
  writeSession({ port: 9012, secret: 'd'.repeat(64), pid: process.pid }, home);

  const raw = await new Promise((resolve) => {
    const child = spawn(process.execPath, [HOST], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
    const body = Buffer.from(JSON.stringify({ type: 'config' }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    child.stdin.end(Buffer.concat([header, body]));
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.on('exit', () => resolve(Buffer.concat(chunks)));
  });

  const declared = raw.readUInt32LE(0);
  assert.equal(declared, raw.length - 4, `framed length ${declared} vs ${raw.length - 4} bytes present`);
  const parsed = JSON.parse(raw.subarray(4).toString('utf8'));
  assert.equal(parsed.port, 9012);
  // Anything extra on stdout would be a protocol violation Chrome kills us for.
  assert.equal(raw.subarray(4).toString('utf8').trim().endsWith('}'), true);
});

test('installer: the manifest points at a shim, and the shim runs with a minimal PATH', async () => {
  // The bug this pins, measured on this machine: Chrome is a GUI app and launches
  // the host with the minimal PATH launchd gives it. With `#!/usr/bin/env node` and
  // node installed through nvm, the host died instantly and Chrome reported only
  // "Native host has exited" - no reason at all.
  const home = tempHome();
  const { execFileSync } = await import('node:child_process');

  execFileSync('sh', [path.join(ROOT, 'scripts/install-native-host.sh')], {
    env: { ...process.env, HOME: home },
    stdio: 'pipe',
  });

  const shim = path.join(home, '.browser-agent-shell/native-host.sh');
  assert.ok(fs.existsSync(shim), 'the installer writes a launcher shim');
  assert.ok(fs.statSync(shim).mode & 0o100, 'the shim is executable');

  const shimText = fs.readFileSync(shim, 'utf8');
  assert.match(shimText, /exec "\$NODE" "\$HOST"/, 'the shim execs node by absolute path');
  assert.doesNotMatch(shimText, /^#!\/usr\/bin\/env node/m, 'the shim must not rely on PATH to find node');

  // The manifest Chrome reads must point at the shim, not at the .mjs.
  const manifestPath = path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.browser_agent_shell.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.path, shim, 'the host path is the shim');

  // And it must actually answer under the hostile environment Chrome provides.
  writeSession({ port: 9013, secret: 'e'.repeat(64), pid: process.pid }, home);
  const body = Buffer.from(JSON.stringify({ type: 'config' }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);

  const output = execFileSync(shim, [], {
    input: Buffer.concat([header, body]),
    env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const length = output.readUInt32LE(0);
  const answer = JSON.parse(output.subarray(4, 4 + length).toString('utf8'));
  assert.equal(answer.ok, true, `the shim must answer with a minimal PATH: ${JSON.stringify(answer)}`);
  assert.equal(answer.port, 9013);
});

test('session publishing: only the real daemon writes the session file', async () => {
  // The bug this pins: the guard compared the bound port to defaultPort(), which
  // reads AGENT_SHELL_PORT - so a test with a random port compared equal to itself,
  // published, then deleted the live daemon's session file on exit. Running the
  // gate suite repeatedly knocked the real extension off its bridge.
  const home = tempHome();
  const { spawn } = await import('node:child_process');

  // Read the session file while the daemon is alive: a clean shutdown clears it on
  // purpose, so reading after exit would prove nothing either way.
  const run = async (env) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'daemon/run.mjs')], {
      env: { ...process.env, HOME: home, CAS_AUDIT_PATH: path.join(home, 'audit.jsonl'), ...env },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    await new Promise((r) => setTimeout(r, 1200));
    const session = readSession(home);
    child.stdin.end();
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    return { session, stderr };

    void stderr;
  };

  // A test-style port must not publish.
  const testRun = await run({ AGENT_SHELL_PORT: '0' });
  assert.equal(testRun.session, null, `a daemon on an ephemeral port must not write the session file (stderr: ${testRun.stderr.slice(-200)})`);

  // An explicit opt-in must publish.
  const optedIn = await run({ AGENT_SHELL_PORT: '0', CAS_PUBLISH_SESSION: '1' });
  assert.ok(optedIn.session, `CAS_PUBLISH_SESSION=1 publishes even on an ephemeral port (stderr: ${optedIn.stderr.slice(-200)})`);
  assert.equal(typeof optedIn.session.port, 'number');
  clearSession(home);
});

// The daemon used to exit the moment stdin closed, which made it impossible to run
// in the background: stdin is /dev/null there, /dev/null ends immediately, and the
// process was gone before it finished writing its session file. Measured while
// trying to run it detached, three times, each time believing the previous attempt
// had started something.
//
// `--serve` is the mode for that case. This test is about the property, not the
// flag: with stdin already at EOF, the bridge stays up and the session file appears.

test('serve mode: the daemon stays up with stdin closed, and publishes a session', async (t) => {
  const home = tempHome();
  const port = String(21000 + Math.floor(Math.random() * 2000));
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon/mcp/server.mjs'), '--serve'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // CAS_PUBLISH_SESSION because the daemon deliberately does not publish a session
    // file for a non-default port: that guard is what stops a test run from wiping
    // the real daemon's file. This test wants the file, so it opts in explicitly.
    env: { ...process.env, HOME: home, AGENT_SHELL_PORT: port, CAS_PUBLISH_SESSION: '1' },
  });
  const stderr = [];
  child.stderr.on('data', (d) => stderr.push(d.toString()));

  t.after(() => {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  });

  // Wait for the session file rather than for a fixed delay: the daemon publishes it
  // after the bridge is listening, so its appearance is the signal that matters.
  const file = path.join(home, '.browser-agent-shell', 'session.json');
  let session = null;
  for (let i = 0; i < 100 && !session; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (fs.existsSync(file)) session = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (child.exitCode !== null) break;
  }

  assert.equal(child.exitCode, null, `the daemon exited with stdin at EOF; stderr: ${stderr.join('')}`);
  assert.ok(session, `no session file appeared; stderr: ${stderr.join('')}`);
  assert.equal(String(session.port), port, 'the published port is the one it was told to use');

  // And it is answering on that port.
  const res = await fetch(`http://127.0.0.1:${port}/challenge`);
  assert.equal(res.status, 200, 'the bridge is not answering');
});

test('serve mode is not the stdio mode: the daemon does not eat the MCP channel', async () => {
  // A typo that made --serve also pump stdio would look fine until an MCP client
  // connected: two readers on one pipe. The flag is parsed in two files, so this
  // asserts both agree.
  const server = fs.readFileSync(path.join(ROOT, 'daemon/mcp/server.mjs'), 'utf8');
  const run = fs.readFileSync(path.join(ROOT, 'daemon/run.mjs'), 'utf8');
  assert.match(server, /--serve/, 'the MCP entry point does not read --serve');
  assert.match(server, /serveOnly/, 'the MCP entry point does not pass serveOnly');
  assert.match(run, /serveOnly/, 'run.mjs does not implement serveOnly');
  assert.match(run, /serveOnly\s*\n?\s*\?\s*\{ stop\(\) \{\} \}/, 'serveOnly must skip the stdio pump');
});
