'use strict';

const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createLineParser, PROTOCOL_VERSION } = require('./pty-host');

/**
 * Hangar's end of the pipe to `pty-host.js`.
 *
 * It hands `sessions.js` objects that look exactly like node-pty's — onData,
 * onExit, write, resize, pause, resume, kill — so the registry neither knows
 * nor cares that the pty is in another process. The one difference is that the
 * pid arrives a moment late, since the host has to answer first; `onPid` is
 * how the registry hears it.
 */

/**
 * Where the host listens. One per Hangar profile, so a test instance started
 * with its own `--user-data-dir` gets its own host and never touches the real
 * one's terminals.
 */
function hostAddress(userDataDir) {
  const hash = crypto.createHash('sha1').update(path.resolve(userDataDir).toLowerCase()).digest('hex').slice(0, 12);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\hangar-pty-${hash}`
    : path.join(os.tmpdir(), `hangar-pty-${hash}.sock`);
}

function createHostClient({
  address,
  launch,                 // starts a host process; called when nothing answers
  log = () => {},
  connectTimeoutMs = 8000,
}) {
  let socket = null;
  let connecting = null;
  let queue = [];
  const procs = new Map();
  let onAdopt = () => {};
  let onLost = () => {};

  function rawSend(message) {
    socket.write(`${JSON.stringify(message)}\n`);
  }

  function send(message) {
    if (socket && !socket.destroyed) rawSend(message);
    else {
      queue.push(message);
      ensure().catch((err) => log(`reconnect failed: ${err.message}`));
    }
  }

  function tryConnect() {
    return new Promise((resolve, reject) => {
      const s = net.connect(address);
      const fail = (err) => { s.destroy(); reject(err); };
      s.once('error', fail);
      s.setEncoding('utf8');

      // The hello is the first line, and it is acted on right here rather than
      // after the promise settles: output from an adopted terminal can share a
      // chunk with it, and would be dropped if its proc did not exist yet.
      let greeted = false;
      s.on('data', createLineParser((message) => {
        if (!greeted) {
          if (message.t !== 'hello') return;
          greeted = true;
          s.off('error', fail);
          greet(s, message);
          resolve();
          return;
        }
        handle(message);
      }));
    });
  }

  function greet(s, hello) {
    if (hello.version !== PROTOCOL_VERSION) {
      log(`host speaks protocol ${hello.version}, expected ${PROTOCOL_VERSION}`);
    }
    socket = s;
    s.on('close', lost);
    s.on('error', () => {});

    // Terminals that were running before this Hangar existed.
    for (const p of hello.ptys) {
      if (procs.has(p.id)) continue;
      const proc = makeProc(p.id, p.pid);
      log(`adopting ${p.id} (pid ${p.pid}, ${p.seq} chars printed)`);
      onAdopt({ ...p, proc });
    }

    const pending = queue;
    queue = [];
    for (const message of pending) rawSend(message);
  }

  async function open() {
    const deadline = Date.now() + connectTimeoutMs;
    let launched = false;
    for (;;) {
      try {
        return await tryConnect();
      } catch (err) {
        if (!launched) {
          launched = true;
          log(`no host answering (${err.code || err.message}); starting one`);
          launch();
        }
        if (Date.now() > deadline) throw new Error(`The terminal host did not start: ${err.message}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  /** Connect, starting a host if there is none. Resolves once adopted. */
  function ensure() {
    if (socket && !socket.destroyed) return Promise.resolve();
    if (connecting) return connecting;

    connecting = open().then(() => {
      connecting = null;
    }, (err) => {
      connecting = null;
      // Everything waiting on this host is never going to start.
      const pending = queue;
      queue = [];
      for (const message of pending) {
        if (message.t === 'spawn') handle({ t: 'spawnError', id: message.id, message: err.message });
      }
      throw err;
    });
    return connecting;
  }

  function lost() {
    if (!socket) return;
    socket = null;
    log(`lost the terminal host with ${procs.size} terminal(s)`);
    onLost();
    for (const [id, proc] of [...procs]) {
      procs.delete(id);
      proc.emitData('\r\n\x1b[31m[Hangar lost its connection to this terminal]\x1b[0m\r\n');
      proc.emitExit(null);
    }
  }

  function handle(message) {
    const proc = procs.get(message.id);
    if (!proc) return;
    switch (message.t) {
      case 'data': proc.emitData(message.data); return;
      case 'spawned': proc.setPid(message.pid); return;
      case 'spawnError':
        procs.delete(message.id);
        proc.emitData(`\r\n\x1b[31mCould not start the terminal: ${message.message}\x1b[0m\r\n`);
        proc.emitExit(-1);
        return;
      case 'exit':
        procs.delete(message.id);
        proc.emitExit(message.exitCode);
        return;
      default:
    }
  }

  function makeProc(id, pid = null) {
    const listeners = { data: [], exit: [], pid: [] };
    const proc = {
      pid,
      onData: (cb) => { listeners.data.push(cb); },
      onExit: (cb) => { listeners.exit.push(cb); },
      onPid: (cb) => { listeners.pid.push(cb); },
      write: (data) => send({ t: 'write', id, data }),
      resize: (cols, rows) => send({ t: 'resize', id, cols, rows }),
      pause: () => send({ t: 'pause', id }),
      resume: () => send({ t: 'resume', id }),
      kill: () => send({ t: 'kill', id }),
      emitData: (data) => { for (const cb of listeners.data) cb(data); },
      emitExit: (exitCode) => { for (const cb of listeners.exit) cb({ exitCode }); },
      setPid: (value) => { proc.pid = value; for (const cb of listeners.pid) cb(value); },
    };
    procs.set(id, proc);
    return proc;
  }

  return {
    ensure,
    connected: () => Boolean(socket && !socket.destroyed),
    /** Start a pty in the host. Returns at once; the pid follows via onPid. */
    spawn(id, file, args, opts) {
      const proc = makeProc(id);
      send({ t: 'spawn', id, file, args, opts });
      return proc;
    },
    setMeta: (id, meta) => { if (procs.has(id)) send({ t: 'meta', id, meta }); },
    onAdopt: (cb) => { onAdopt = cb; },
    onLost: (cb) => { onLost = cb; },
    /**
     * Let go of the host, leaving its terminals running. Whatever was already
     * written (kills, last summaries) is flushed to the pipe first, so it is
     * delivered even if this process exits straight after `done`.
     */
    close: (done = () => {}) => {
      if (!socket) { done(); return; }
      const s = socket;
      socket = null;        // so `lost` does not end every terminal on the way out
      s.end(() => { s.destroy(); done(); });
    },
  };
}

module.exports = { createHostClient, hostAddress };
