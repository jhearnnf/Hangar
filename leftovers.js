'use strict';

const { execFile } = require('child_process');
const { summarise } = require('./processes');

/**
 * Processes left running in a project folder that nothing owns any more.
 *
 * "Stop startup scripts" kills the trees Hangar started, and that is all it can
 * see. A dev server can also be started by a Claude session's Bash tool, or by
 * the startup scripts of a Hangar that crashed, and when whatever started it
 * goes away it keeps running with no parent — still serving the app, so the
 * stop button looks like it did nothing.
 *
 * This finds those, so the stop can say what is still there and offer to end
 * it. It never kills anything by itself: a process in the folder is a guess,
 * and the person deciding is the one who knows whether it is wanted.
 *
 * What counts as a leftover:
 *   - something in its command line or executable path is inside the project
 *     folder (that is how a `vite` or an `esbuild` names the project), and
 *   - climbing its parents passes only through shells and runtimes (node, cmd,
 *     bash, powershell…) until a parent that no longer exists.
 *
 * Climbing into anything else — Hangar, Windows Terminal, VS Code, a live
 * `claude` — means something still owns it, and it is left out.
 */

// Things that run other things. A chain made only of these, ending at a dead
// parent, is a script nobody is attached to any more.
const RUNNERS = new Set([
  'node', 'node.exe', 'cmd.exe', 'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'dash',
  'powershell.exe', 'pwsh', 'pwsh.exe', 'conhost.exe',
  'python', 'python.exe', 'python3', 'python3.exe', 'deno', 'deno.exe', 'bun', 'bun.exe',
  'npm', 'npx',
]);

function isRunner(row) { return RUNNERS.has(String(row.name).toLowerCase()); }

function normalise(text) { return String(text || '').replace(/\//g, '\\').toLowerCase(); }

/** The project folder as Windows writes it, and as Git Bash writes it (`/c/Users/...`). */
function needles(projectPath) {
  const p = normalise(projectPath).replace(/\\+$/, '');
  const out = [p];
  const drive = /^([a-z]):(\\.*)$/.exec(p);
  if (drive) out.push(`\\${drive[1]}${drive[2]}`);
  return out;
}

/** Whether the folder appears in `text` as itself, not as the start of `Skywatch_db`. */
function mentions(text, projectPath) {
  const hay = normalise(text);
  for (const needle of needles(projectPath)) {
    let at = hay.indexOf(needle);
    while (at !== -1) {
      const next = hay[at + needle.length];
      if (next === undefined || /[\\"' ]/.test(next)) return true;
      at = hay.indexOf(needle, at + 1);
    }
  }
  return false;
}

/** A command line with the project folder written as `.`, which is most of its length. */
function shorten(command, projectPath) {
  let text = String(command || '');
  for (const needle of needles(projectPath)) {
    const pattern = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\/g, '[\\\\/]');
    text = text.replace(new RegExp(pattern, 'gi'), '.');
  }
  return text.replace(/[\\/]node_modules[\\/]\.bin[\\/]+\.\.[\\/]/gi, '\\node_modules\\');
}

/**
 * rows: [{ pid, ppid, name, exe, command, created }], `created` in ms (0 if unknown).
 * ports: [{ pid, port }].
 * Returns one entry per orphaned root: { pid, created, label, ports }.
 */
function findLeftovers(rows, { projectPath, selfPid = process.pid, ports = [], platform = process.platform } = {}) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const kids = new Map();
  for (const r of rows) {
    if (!kids.has(r.ppid)) kids.set(r.ppid, []);
    kids.get(r.ppid).push(r);
  }
  const parentOf = (row) => {
    // Orphans are handed to init on unix rather than left parentless.
    if (platform !== 'win32' && row.ppid === 1) return null;
    const parent = byPid.get(row.ppid);
    // A parent younger than its child is a reused pid, not the real parent.
    if (!parent || (parent.created && row.created && parent.created > row.created)) return null;
    return parent;
  };

  const roots = new Map();
  for (const row of rows) {
    if (row.pid === selfPid || !mentions(`${row.exe || ''} ${row.command || ''}`, projectPath)) continue;
    let cur = row;
    let owned = false;
    for (let hops = 0; ; hops += 1) {
      const parent = parentOf(cur);
      if (!parent) break;
      if (hops > 64 || parent.pid === selfPid || !isRunner(parent)) { owned = true; break; }
      cur = parent;
    }
    if (owned || cur.pid === selfPid || !isRunner(cur)) continue;
    if (!roots.has(cur.pid)) roots.set(cur.pid, { root: cur, named: row });
  }

  const portsOf = new Map();
  for (const { pid, port } of ports) {
    if (!portsOf.has(pid)) portsOf.set(pid, new Set());
    portsOf.get(pid).add(port);
  }
  const out = [];
  for (const { root, named } of roots.values()) {
    const found = new Set();
    const queue = [root];
    const seen = new Set([root.pid]);
    while (queue.length) {
      const r = queue.shift();
      for (const port of portsOf.get(r.pid) || []) found.add(port);
      for (const child of kids.get(r.pid) || []) {
        if (!seen.has(child.pid)) { seen.add(child.pid); queue.push(child); }
      }
    }
    out.push({
      pid: root.pid,
      created: root.created || 0,
      label: summarise(named.name, shorten(named.command, projectPath)),
      ports: [...found].sort((a, b) => a - b),
    });
  }
  return out.sort((a, b) => a.created - b.created || a.pid - b.pid);
}

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$p = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,CreationDate | ForEach-Object {
  $t = 0; if ($_.CreationDate) { $t = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
  ,@($_.ProcessId, $_.ParentProcessId, $_.Name, $t, $_.ExecutablePath, $_.CommandLine)
})
$l = @(netstat -ano | Select-String 'LISTENING' | ForEach-Object {
  $f = ($_.Line -split '\\s+') | Where-Object { $_ }
  ,@([int]$f[-1], [int](($f[1] -split ':')[-1]))
})
[Console]::Out.WriteLine((@{ p = $p; l = $l } | ConvertTo-Json -Compress -Depth 4))
`;

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 20000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Every process on the machine and every listening port, as `findLeftovers` wants them. */
async function scanProcesses(platform = process.platform) {
  if (platform === 'win32') {
    const raw = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT]);
    const obj = JSON.parse(raw.trim() || '{}');
    const rows = (Array.isArray(obj.p) ? obj.p : []).filter((r) => Array.isArray(r) && typeof r[0] === 'number').map((r) => ({
      pid: r[0], ppid: Number(r[1]) || 0, name: String(r[2] || ''), created: Number(r[3]) || 0,
      exe: r[4] ? String(r[4]) : '', command: r[5] ? String(r[5]) : '',
    }));
    const ports = (Array.isArray(obj.l) ? obj.l : []).filter((p) => Array.isArray(p)).map(([pid, port]) => ({ pid, port }));
    return { rows, ports };
  }
  const raw = await run('/bin/sh', ['-c', 'ps -Ao pid=,ppid=,comm=,args=']);
  const rows = [];
  for (const line of raw.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3].split('/').pop(), created: 0, exe: '', command: m[4] });
  }
  return { rows, ports: [] };
}

/** Ends one leftover and everything under it. */
async function killTreeByPid(pid, platform = process.platform) {
  if (platform === 'win32') {
    await run('taskkill', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); }
  catch { try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; } }
}

module.exports = { findLeftovers, mentions, scanProcesses, killTreeByPid, RUNNERS };
