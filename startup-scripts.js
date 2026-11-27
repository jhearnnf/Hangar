'use strict';

const { spawn, execFileSync } = require('child_process');
const { defaultShell } = require('./shell');
const { stripVTControlCharacters } = require('util');
const { findLeftovers, scanProcesses, killTreeByPid } = require('./leftovers');

function commandArgs(shell, command) {
  if (/pwsh|powershell/i.test(shell.file)) return [...shell.args, '-NonInteractive', '-Command', command];
  if (/cmd\.exe/i.test(shell.file)) return [...shell.args, '/D', '/S', '/C', command];
  return [...shell.args, '-c', command];
}

// How long after a stop to look for leftovers. taskkill returns before Windows
// has finished tearing every process down, and a process caught mid-exit would
// look orphaned for a moment.
const SCAN_DELAY_MS = 1000;
// Opening a project's workspace checks for leftovers (a crashed Hangar leaves
// its scripts running), but not more often than this per project.
const RECHECK_MS = 15000;

function createStartupScripts({
  launch = spawn, shell = defaultShell, changed = () => {}, killTree = stopTree,
  scan = scanProcesses, killPid = killTreeByPid, selfPid = process.pid, scanDelay = SCAN_DELAY_MS, now = Date.now,
} = {}) {
  const projects = new Map();
  // Per project: processes still running in its folder that nothing owns.
  const strays = new Map();
  const scanning = new Map();
  const lastScan = new Map();
  function snapshot(projectPath) {
    const state = projects.get(projectPath);
    return {
      projectPath, running: Boolean(state?.children.size), finishing: Boolean(state?.closing.size), output: state?.output || '',
      leftovers: strays.get(projectPath) || [],
    };
  }
  async function findFor(projectPath) {
    const { rows, ports } = await scan();
    return findLeftovers(rows, { projectPath, selfPid, ports });
  }
  /** Looks for leftovers in the folder and reports them through `changed`. Never throws. */
  function checkLeftovers(projectPath, { force = true } = {}) {
    if (scanning.has(projectPath)) return scanning.get(projectPath);
    if (snapshot(projectPath).running) return Promise.resolve(snapshot(projectPath));
    if (!force && now() - (lastScan.get(projectPath) || -Infinity) < RECHECK_MS) return Promise.resolve(snapshot(projectPath));
    lastScan.set(projectPath, now());
    const job = (async () => {
      try {
        const found = await findFor(projectPath);
        // Scripts started while the scan ran own whatever it found now.
        if (snapshot(projectPath).running) strays.delete(projectPath);
        else if (found.length) strays.set(projectPath, found);
        else strays.delete(projectPath);
      } catch { /* A failed scan is no news, not an error worth showing. */ }
      finally { scanning.delete(projectPath); }
      changed(snapshot(projectPath));
      return snapshot(projectPath);
    })();
    scanning.set(projectPath, job);
    return job;
  }
  /** Ends the leftovers last reported for this folder, and only those. */
  async function stopLeftovers(projectPath) {
    const listed = strays.get(projectPath) || [];
    if (!listed.length) return snapshot(projectPath);
    await scanning.get(projectPath);
    // Re-found rather than trusted: a pid listed a while ago may have exited
    // and been reused by something else since.
    const fresh = await findFor(projectPath);
    const targets = fresh.filter((f) => listed.some((l) => l.pid === f.pid && l.created === f.created));
    const errors = [];
    for (const target of targets) {
      try { await killPid(target.pid); } catch (err) { errors.push(`${target.pid}: ${err.message}`); }
    }
    const state = projects.get(projectPath);
    if (state) append(state, errors.length ? `Could not stop leftovers: ${errors.join('; ')}\n` : 'Leftover processes stopped.\n');
    await new Promise((resolve) => setTimeout(resolve, scanDelay));
    await checkLeftovers(projectPath);
    if (errors.length) throw new Error(errors.join('; '));
    return snapshot(projectPath);
  }
  function append(state, text) {
    state.output = (state.output + stripVTControlCharacters(text)).slice(-64000);
    if (!state.timer) state.timer = setTimeout(() => {
      state.timer = null;
      changed(snapshot(state.projectPath));
    }, 60);
  }
  function start(projectPath, text) {
    if (snapshot(projectPath).running) throw new Error('Startup scripts are already running.');
    if (typeof text !== 'string' || text.length > 100000) throw new Error('Invalid startup commands.');
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length) throw new Error('Enter a startup command first.');
    const previous = projects.get(projectPath);
    if (previous) clearTimeout(previous.timer);
    const state = { projectPath, children: new Set(), closing: new Set(), output: '', timer: null };
    projects.set(projectPath, state);
    strays.delete(projectPath);
    const selected = shell();
    for (const [index, command] of lines.entries()) {
      const label = `[${index + 1}]`;
      append(state, `${label} ${command}\n`);
      try {
        const child = launch(selected.file, commandArgs(selected, command), {
          cwd: projectPath, windowsHide: true, detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
        });
        state.children.add(child);
        for (const stream of [child.stdout, child.stderr]) {
          stream.setEncoding('utf8');
          stream.on('data', (data) => append(state, `${label} ${data}`));
        }
        child.on('error', (err) => {
          state.children.delete(child);
          state.closing.delete(child);
          append(state, `${label} Failed: ${err.message}\n`);
          changed(snapshot(projectPath));
        });
        child.on('close', (code) => {
          state.children.delete(child);
          state.closing.delete(child);
          append(state, `${label} Exited${code === null ? '' : ` (${code})`}\n`);
          changed(snapshot(projectPath));
        });
      } catch (err) { append(state, `${label} Failed: ${err.message}\n`); }
    }
    changed(snapshot(projectPath));
    return snapshot(projectPath);
  }
  function stopTrees(projectPath) {
    const state = projects.get(projectPath);
    if (!state) return snapshot(projectPath);
    const errors = [];
    for (const child of [...state.children]) {
      try { state.closing.add(child); killTree(child); state.children.delete(child); }
      catch (err) { state.closing.delete(child); errors.push(err.message); }
    }
    append(state, errors.length ? `Could not stop: ${errors.join('; ')}\n` : 'Startup scripts stopped.\n');
    changed(snapshot(projectPath));
    if (errors.length) throw new Error(errors.join('; '));
    return snapshot(projectPath);
  }
  function stop(projectPath) {
    const result = stopTrees(projectPath);
    // Then look for anything else still running in the folder, so a server
    // that survives the stop is named rather than a mystery.
    setTimeout(() => checkLeftovers(projectPath), scanDelay);
    return result;
  }
  function stopAll() {
    const errors = [];
    for (const projectPath of projects.keys()) {
      try { stopTrees(projectPath); } catch (err) { errors.push(err.message); }
    }
    if (errors.length) throw new Error(errors.join('; '));
  }
  return { start, stop, snapshot, stopAll, checkLeftovers, stopLeftovers };
}

function stopTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'pipe', timeout: 10000 });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (err) { if (err.code !== 'ESRCH') throw err; }
  }
}

module.exports = { createStartupScripts, commandArgs };
