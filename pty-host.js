'use strict';

/**
 * The process the terminals actually live in.
 *
 * Hangar's main process used to own every pty, which meant restarting Hangar —
 * to pick up a change to Hangar itself, made from one of those terminals —
 * killed the very terminal doing the work. So the ptys live here instead, in a
 * small process Hangar starts detached and talks to over a local pipe. Hangar
 * can quit, crash or restart; this keeps running, keeps reading every terminal
 * into a ring buffer, and hands the lot to the next Hangar that connects.
 *
 * This file is deliberately dumb and deliberately small, because it is the one
 * part of Hangar that cannot be updated without ending the terminals: a change
 * here only takes effect once every terminal has closed and the host has gone.
 * Everything with an opinion — names, stages, who owns the width, what a phone
 * sees — stays in the main process (`sessions.js`), which can be restarted at
 * will. The host knows how to start a pty, feed it, and remember what it said.
 *
 * Protocol: newline-delimited JSON over the pipe, one client at a time.
 *
 *   client → host  spawn  { id, file, args, opts }
 *                  write  { id, data }      resize { id, cols, rows }
 *                  pause  { id }            resume { id }
 *                  kill   { id }            meta   { id, meta }
 *   host → client  hello  { version, ptys: [{ id, pid, meta, seq, buffer }] }
 *                  spawned { id, pid }      spawnError { id, message }
 *                  data   { id, data }      exit   { id, exitCode }
 *
 * `hello` is sent first and atomically, so nothing a pty prints can fall into
 * the gap between a client learning what exists and hearing what comes next.
 */

const net = require('net');
const fs = require('fs');

const PROTOCOL_VERSION = 1;

// Matches sessions.js: what a Hangar that reconnects can replay into a pane.
const RING_BYTES = 512 * 1024;

function createLineParser(onMessage) {
  let pending = '';
  return (chunk) => {
    pending += chunk;
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      onMessage(message);
    }
  };
}

function createHost({ pty, log = () => {}, ringBytes = RING_BYTES, onEmpty = () => {} }) {
  const ptys = new Map();
  let client = null;

  function send(message) {
    if (!client || client.destroyed) return;
    client.write(`${JSON.stringify(message)}\n`);
  }

  function checkEmpty() {
    if (!client && ptys.size === 0) onEmpty();
  }

  function spawn({ id, file, args, opts }) {
    if (ptys.has(id)) {
      send({ t: 'spawnError', id, message: `A terminal called ${id} already exists.` });
      return;
    }
    let proc;
    try {
      proc = pty.spawn(file, args || [], opts || {});
    } catch (err) {
      send({ t: 'spawnError', id, message: err && err.message ? err.message : String(err) });
      return;
    }

    const entry = { id, proc, pid: proc.pid, meta: null, seq: 0, bytes: 0, chunks: [], paused: false };
    ptys.set(id, entry);

    proc.onData((data) => {
      const text = String(data);
      entry.seq += text.length;
      entry.chunks.push(text);
      entry.bytes += text.length;
      while (entry.bytes > ringBytes && entry.chunks.length > 1) {
        entry.bytes -= entry.chunks.shift().length;
      }
      send({ t: 'data', id, data: text });
    });
    proc.onExit(({ exitCode }) => {
      ptys.delete(id);
      send({ t: 'exit', id, exitCode });
      checkEmpty();
    });

    send({ t: 'spawned', id, pid: proc.pid });
  }

  function handle(message) {
    const entry = message && ptys.get(message.id);
    switch (message && message.t) {
      case 'spawn': spawn(message); return;
      case 'write': if (entry) entry.proc.write(String(message.data)); return;
      case 'resize':
        if (entry) { try { entry.proc.resize(message.cols, message.rows); } catch { /* racing exit */ } }
        return;
      case 'pause': if (entry && !entry.paused) { entry.paused = true; entry.proc.pause(); } return;
      case 'resume': if (entry && entry.paused) { entry.paused = false; entry.proc.resume(); } return;
      case 'kill': if (entry) { try { entry.proc.kill(); } catch { /* already gone */ } } return;
      case 'meta': if (entry) entry.meta = message.meta; return;
      default:
    }
  }

  /** A Hangar arrived. Only the newest one is listened to. */
  function connect(socket) {
    if (client) client.destroy();
    client = socket;
    socket.setEncoding('utf8');

    send({
      t: 'hello',
      version: PROTOCOL_VERSION,
      ptys: [...ptys.values()].map((e) => ({
        id: e.id, pid: e.pid, meta: e.meta, seq: e.seq, buffer: e.chunks.join(''),
      })),
    });

    socket.on('data', createLineParser(handle));
    const gone = () => {
      if (client !== socket) return;
      client = null;
      // Nobody is reading now, and a paused pty with nobody to unpause it is a
      // program frozen mid-write. Let them all run into the ring instead.
      for (const entry of ptys.values()) {
        if (entry.paused) { entry.paused = false; try { entry.proc.resume(); } catch { /* gone */ } }
      }
      log(`client left with ${ptys.size} terminal(s) running`);
      checkEmpty();
    };
    socket.on('close', gone);
    socket.on('error', gone);
  }

  return { connect, count: () => ptys.size, hasClient: () => Boolean(client) };
}

/** Run as its own process: `pty-host.js <pipe address> [log file]`. */
function main() {
  const [address, logFile] = process.argv.slice(2);
  const log = (line) => {
    if (!logFile) return;
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${line}\n`); } catch { /* best effort */ }
  };

  process.on('uncaughtException', (err) => log(`uncaught: ${err && err.stack ? err.stack : err}`));

  const pty = require('node-pty');
  const server = net.createServer();
  const host = createHost({
    pty,
    log,
    // Nothing running and nobody to run it for: there is nothing to keep.
    onEmpty: () => { log('empty, exiting'); server.close(); process.exit(0); },
  });

  server.on('connection', (socket) => { log('client connected'); host.connect(socket); });
  server.on('error', (err) => {
    // Almost always another host that won the race to the pipe. It is the one
    // Hangar will talk to, so this one has nothing to do.
    log(`listen failed: ${err.message}`);
    process.exit(0);
  });

  if (process.platform !== 'win32') { try { fs.unlinkSync(address); } catch { /* none */ } }
  server.listen(address, () => log(`listening on ${address}`));

  // Nobody connects within a minute of a start: whoever launched this is not
  // coming, and an empty host should not sit there forever.
  setTimeout(() => { if (!host.hasClient() && host.count() === 0) process.exit(0); }, 60000).unref();
}

if (require.main === module) main();

module.exports = { createHost, createLineParser, PROTOCOL_VERSION, RING_BYTES };
