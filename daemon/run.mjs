// Daemon entry point: one bridge (loopback HTTP) + one MCP server (stdio).
//
// `npm run daemon` runs daemon/mcp/server.mjs, which imports startDaemon from
// here, so both entry points wire the pieces the same way.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createBridge, defaultPort } from './bridge.mjs';
import { createAttachedBridge, readAttachableSession } from './attach.mjs';
import { auditPath } from './audit.mjs';
import * as pairings from './pairing.mjs';
import { clearSession, isAlive, sessionPath, stateDir, writeSession } from './session.mjs';
import { resolveExtensionId } from '../extension/src/install-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Chrome sends `Origin: chrome-extension://<id>` from an extension service
 * worker's fetch. The extension id is fixed by manifest.json, so trusting it is
 * narrower than trusting every `chrome-extension://` origin - and the request
 * still needs the HMAC secret. Falls back to no trusted origin (strict loopback)
 * when the manifest cannot be read.
 */
function extensionOrigins() {
  try {
    return [`chrome-extension://${resolveExtensionId(path.join(ROOT, 'extension'))}`];
  } catch {
    return [];
  }
}

let cachedStdio = null;
/**
 * daemon/mcp/server.mjs imports startDaemon for its own CLI entry point, so this
 * module must not import it back at module scope (that deadlocks the top-level
 * await). When server.mjs is the entry it passes its startStdioServer in; when
 * run.mjs is the entry, we load it lazily here.
 */
async function loadStdio() {
  if (!cachedStdio) cachedStdio = (await import('./mcp/server.mjs')).startStdioServer;
  return cachedStdio;
}

/**
 * Start the background daemon (`--serve`) and wait for its session file.
 *
 * An MCP client's process used to own the bridge whenever it started first. When
 * that client exited, the bridge went with it, and every other client attached to
 * it lost its calls mid-flight. The bridge now always lives in a daemon of its own;
 * a client process only attaches. Same launch the native host uses.
 */
async function startServeDaemon({ logger, waitMs = 8000 } = {}) {
  const entry = path.join(ROOT, 'daemon', 'mcp', 'server.mjs');
  if (!fs.existsSync(entry)) return null;
  try {
    const child = spawn(process.execPath, [entry, '--serve'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CAS_DAEMON_DETACHED: '1' },
    });
    child.unref();
  } catch (err) {
    logger(`[cas-daemon] could not start the background daemon: ${err?.message ?? err}`);
    return null;
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    const session = readAttachableSession({ sessionPath: sessionPath(), isAlive });
    if (session) return session;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

/**
 * Start the daemon. Resolves once the bridge is listening and stdio is pumped.
 * All diagnostics go to stderr; stdout belongs to the MCP protocol.
 */
export async function startDaemon({
  startStdioServer,
  port = defaultPort(),
  host = '127.0.0.1',
  jobTimeoutMs,
  trustedExtensionOrigins = extensionOrigins(),
  input = process.stdin,
  output = process.stdout,
  /**
   * Serve the bridge only, with no MCP stdio pump.
   *
   * The stdio pump is right for an MCP client, which owns this process and closes
   * stdin when it is done. It is wrong for a background daemon: stdin is /dev/null
   * there, which ends immediately, and the process exits the instant it starts -
   * measured, repeatedly, while trying to run it detached. In serve mode the bridge
   * alone holds the process open, and the native host is the thing that starts it.
   */
  serveOnly = false,
  logger = (line) => process.stderr.write(`${line}\n`),
  exit = (code) => process.exit(code),
} = {}) {
  const startStdio = startStdioServer ?? (await loadStdio());
  // This process's id as an MCP client: tabs it opens are its own.
  const clientId = crypto.randomUUID();

  // Stable secret + session file: the native host answers the extension from the
  // file, so both sides must agree on a secret that survives a daemon restart.
  // Skipped entirely when CAS_BRIDGE_SECRET is set, and never called by tests.
  const adopted = pairings.adoptPersistentSecret();

  let bridge;
  let attached = false;

  // A real install (no port override): an MCP client attaches to the background
  // daemon, starting it when none runs, so the bridge outlives any one client.
  // Tests and second instances set AGENT_SHELL_PORT and keep the in-process bridge.
  // CAS_SHARED_DAEMON=1 turns it on for an overridden port too (tests of this path).
  const sharedDaemon =
    !serveOnly &&
    process.env.CAS_IN_PROCESS_BRIDGE !== '1' &&
    (process.env.AGENT_SHELL_PORT === undefined || process.env.CAS_SHARED_DAEMON === '1');
  if (sharedDaemon) {
    const session =
      readAttachableSession({ sessionPath: sessionPath(), isAlive }) ?? (await startServeDaemon({ logger }));
    if (session) {
      bridge = createAttachedBridge({
        port: session.port,
        host: session.host ?? host,
        secret: session.secret,
        version: session.version ?? null,
        clientId,
      });
      attached = true;
      logger(`[cas-daemon] attached to the background daemon at ${bridge.url} as client ${clientId.slice(0, 8)}`);
    } else {
      logger('[cas-daemon] no background daemon could be started; serving the bridge from this process');
    }
  }

  if (!bridge) try {
    bridge = await createBridge({
      port,
      host,
      jobTimeoutMs,
      trustedExtensionOrigins,
      logger,
    });
  } catch (err) {
    // The port is taken. Almost always that is not a mistake: the native host has
    // already started the daemon the extension polls, and this process is an MCP
    // client's stdio server asking for the same browser. Attaching to that daemon is
    // the only answer that keeps one queue and one idea of the target tab, and it is
    // what makes "run any MCP client" true rather than aspirational.
    //
    // Anything else (a bad port, a permission error) must still fail loudly.
    const inUse = err?.code === 'EADDRINUSE' || /EADDRINUSE|address already in use/i.test(String(err?.message ?? err));
    if (!inUse || serveOnly) throw err;

    const session = readAttachableSession({ sessionPath: sessionPath(), isAlive });
    if (!session) {
      // Refuse with the real reason. A bare EADDRINUSE leaves the person reading a
      // Node stack trace to work out that nothing is running to attach to.
      throw Object.assign(
        new Error(
          `Port ${port} is already in use, and no running daemon published a session file. ` +
            'Start the daemon once (browser-agent-shell) or free the port.',
        ),
        { code: 'PORT_IN_USE' },
      );
    }
    bridge = createAttachedBridge({
      port: session.port,
      host: session.host ?? host,
      secret: session.secret,
      version: session.version ?? null,
      clientId,
    });
    attached = true;
    logger(
      `[cas-daemon] port ${port} is taken by a running daemon; attached to it at ${bridge.url} ` +
        '(this process is an MCP client, not a second daemon)',
    );
  }

  // Decide this before `stop` exists: `stop` closes over it, and a const declared
  // after `stop` is in its temporal dead zone if the bridge fails to start and
  // stop() runs early.
  // Publish only when this is *the* daemon the extension should use.
  //
  // The first version of this check compared the bound port to defaultPort(), and
  // defaultPort() reads AGENT_SHELL_PORT - so a test that set a random port compared
  // equal to itself, published a session pointing at that random port, and deleted
  // the file on exit. Running the suite therefore killed the live daemon's bridge,
  // repeatedly. The rule is now explicit: no AGENT_SHELL_PORT override means this is
  // the real daemon; an override means it is a test or a second instance.
  // An attached process must never publish or clear the session file: it belongs to
  // the daemon that owns the bridge, and clearing it on exit would take the extension
  // offline while that daemon is still perfectly healthy.
  const publishesSession =
    !attached && (process.env.CAS_PUBLISH_SESSION === '1' || process.env.AGENT_SHELL_PORT === undefined);

  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    await bridge.close().catch(() => {});
    // A leftover session file would point the next extension at a dead port. Only
    // clear the one this daemon published.
    if (publishesSession) clearSession();
    exit(code);
  };

  const stdio = serveOnly
    ? { stop() {} }
    : startStdio({
        input,
        output,
        bridge,
        version: bridge.version,
        logger,
        clientId,
        onExit: (code) => {
          void stop(code ?? 0);
        },
      });

  process.once('SIGINT', () => void stop(0));
  process.once('SIGTERM', () => void stop(0));
  process.once('SIGHUP', () => void stop(0));

  // Publish the session file only for the daemon the extension should actually
  // talk to. A test or second daemon on an ephemeral port must not overwrite - and
  // then delete on exit - the real one's file. That happened: running the gate
  // suite wiped ~/.browser-agent-shell/session.json out from under a live daemon,
  // and the extension silently lost its bridge.
  const sessionFile = publishesSession
    ? writeSession({ port: bridge.port ?? port, secret: adopted.secret, version: bridge.version })
    : null;

  logger(
    `[cas-daemon] bridge ${bridge.url} (loopback only, HMAC pairing) | ` +
      `audit ${auditPath()} | secret ${
        adopted.source === 'env'
          ? 'from CAS_BRIDGE_SECRET'
          : `from ${adopted.created ? 'new' : 'existing'} ${path.join(stateDir(), 'secret')}`
      }`,
  );
  if (!attached) logger(
    sessionFile
      ? `[cas-daemon] session file ${sessionFile} (0600) - the native host hands this to the extension`
      : `[cas-daemon] not publishing a session file (port ${bridge.port ?? port} is not the default; ` +
          'set CAS_PUBLISH_SESSION=1 to publish anyway)',
  );
  logger(
    serveOnly
      ? `[cas-daemon] serving the bridge only (no stdio); jobs at ${bridge.url}/jobs?wait=20000`
      : '[cas-daemon] MCP over stdio; extension should long-poll ' + `${bridge.url}/jobs?wait=20000`,
  );

  return { bridge, stdio, stop, sessionFile };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  await startDaemon({ serveOnly: process.argv.includes('--serve') });
}
