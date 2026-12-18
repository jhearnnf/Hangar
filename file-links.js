'use strict';

/*
 * The disk side of terminal path links (renderer/path-links.js finds the
 * text). Works out how much of a candidate is a real path, and opens what was
 * clicked without ever running it.
 */

const path = require('path');
const fsp = require('fs/promises');

// Opening these with their default app runs them, and a terminal can print
// anything; they are shown in their folder instead.
const RUNS = new Set([
  '.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.msi', '.msp', '.mst', '.scr', '.hta', '.cpl', '.lnk', '.reg', '.pif', '.jar', '.application', '.appref-ms',
  '.url', '.scf', '.msc', '.gadget', '.inf', '.py', '.pyw', '.pl', '.rb', '.sh', '.command', '.app',
  '.workflow', '.terminal', '.tool', '.desktop', '.appimage', '.settingcontent-ms', '.library-ms', '.diagcab',
]);

function runsWhenOpened(target) {
  return RUNS.has(path.extname(target).toLowerCase());
}

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Folders a relative name is looked for in, best first: the terminal's
 * project, folders named nearby (`near`), the folders above the project up to
 * the home folder, then Claude's and Codex's own folders.
 */
function searchRoots({ cwd, home, near = [], platform = process.platform }) {
  const p = pathApi(platform);
  const roots = [];
  const add = (dir) => { if (dir && !roots.includes(dir)) roots.push(dir); };
  add(cwd);
  near.forEach(add);
  if (cwd) {
    let dir = cwd;
    for (let i = 0; i < 6; i++) {
      const up = p.dirname(dir);
      if (up === dir) break;
      if (home && !up.toLowerCase().startsWith(home.toLowerCase())) break;
      add(up);
      dir = up;
    }
  }
  if (home) {
    add(home);
    add(p.join(home, '.claude'));
    add(p.join(home, '.codex'));
  }
  return roots;
}

/**
 * The absolute paths some printed text might name, best first. Does not touch
 * the disk. Absolute, `~` and Git Bash paths name one place; relative ones
 * and ones whose start was left out (`...\x`) are tried under every root.
 */
function toAbsolute(text, { cwd, home, near, platform = process.platform }) {
  const p = pathApi(platform);
  let value = text;
  if (/^~[\\/]/.test(value)) return home ? [p.normalize(p.join(home, value.slice(2)))] : [];
  if (platform === 'win32') {
    const bash = /^\/([A-Za-z])(?:\/|$)/.exec(value);
    if (bash) value = bash[1].toUpperCase() + ':\\' + value.slice(3);
    else if (/^[\\/]/.test(value)) return []; // no drive: can't tell which disk
  }
  if (p.isAbsolute(value)) return [p.normalize(value)];
  value = value.replace(/^(?:\.\.\.|…)[\\/]/, '');
  return searchRoots({ cwd, home, near, platform }).map((root) => p.normalize(p.join(root, value)));
}

// Where a printed path may stop: before a space, a line number, or punctuation.
const CUT_BEFORE = ' :,;)]}.\'';

// A file or folder name with more spaces than this is rare; stopping there
// keeps a path followed by a long sentence from costing a lookup per word.
// Counted per name, not per path: `C:\…\Cursor Projects\…\Natalie Liew -
// Fright Nights Reference.pdf` has six spaces but no name with more than five.
const MAX_SPACES = 8;

function cutPoints(text) {
  let limit = text.length;
  for (let i = 0, spaces = 0; i < text.length; i++) {
    if (text[i] === '\\' || text[i] === '/') spaces = 0;
    else if (text[i] === ' ' && ++spaces > MAX_SPACES) { limit = i; break; }
  }
  const points = [limit];
  for (let i = limit - 1; i > 0; i--) {
    if (CUT_BEFORE.includes(text[i]) && text[i - 1] !== ' ') points.push(i);
  }
  return points;
}

// Hovering re-reads the same screen over and over; remember answers briefly.
const STAT_TTL = 8000;
const statCache = new Map();
function cachedStat(stat) {
  if (stat !== fsp.stat) return stat;
  return (target) => {
    const now = Date.now();
    const known = statCache.get(target);
    if (known && now - known.at < STAT_TTL) return known.result;
    if (statCache.size > 5000) statCache.clear();
    const result = stat(target);
    result.catch(() => {});
    statCache.set(target, { at: now, result });
    return result;
  };
}

/**
 * The longest start of `text` that is an existing file or folder, as
 * { length, path, dir }, or null.
 */
async function resolveCandidate(text, { cwd, home, near, platform = process.platform, stat = fsp.stat } = {}) {
  const look = cachedStat(stat);
  const p = pathApi(platform);
  const value = String(text || '').slice(0, 400);
  for (const length of cutPoints(value)) {
    const piece = value.slice(0, length).replace(/\s+$/, '');
    if (piece.length !== length || /^[A-Za-z]:$/.test(piece) || /^[.…]+[\\/]?$/.test(piece)) continue;
    const options = toAbsolute(piece, { cwd, home, near, platform })
      // A bare drive or filesystem root is not worth a link.
      .filter((abs) => p.parse(abs).root !== abs);
    const found = await Promise.all(options.map((abs) => look(abs).then((st) => st, () => null)));
    const at = found.findIndex(Boolean);
    if (at >= 0) return { length, path: options[at], dir: found[at].isDirectory() };
  }
  return null;
}

function isRelative(text, platform) {
  if (/^~[\\/]/.test(text)) return false;
  if (platform === 'win32') return !/^(?:[A-Za-z]:)?[\\/]/.test(text);
  return !text.startsWith('/');
}

/**
 * Resolve candidates listed nearest first. Folders found along the way are
 * searched for the rest, so `NOTES.md` is found inside the `Scarlett_Bracket`
 * an agent named a few lines up. A few passes at most.
 */
async function resolveCandidates(texts, options = {}) {
  const platform = options.platform || process.platform;
  const p = pathApi(platform);
  const list = Array.isArray(texts) ? texts.slice(0, 200).map((t) => String(t || '')) : [];
  const results = new Array(list.length).fill(null);
  const near = [];
  const learn = (hit) => {
    const dir = hit.dir ? hit.path : p.dirname(hit.path);
    if (!near.includes(dir) && near.length < 24) { near.push(dir); return true; }
    return false;
  };

  let todo = list.map((_, i) => i);
  for (let pass = 0; pass < 4 && todo.length; pass++) {
    const found = await Promise.all(todo.map((i) => resolveCandidate(list[i], { ...options, platform, near: near.slice() })));
    let learned = false;
    todo.forEach((i, k) => {
      if (found[k]) { results[i] = found[k]; if (learn(found[k])) learned = true; }
    });
    if (!learned) break;
    // Only names looked up relative to somewhere can gain from new folders.
    todo = todo.filter((i) => !results[i] && isRelative(list[i], platform));
  }
  return results;
}

/**
 * Open what a link names. how = 'reveal' shows it selected in its folder;
 * 'open' opens a folder, or a file in its default app unless that would run
 * it, in which case it is revealed instead.
 */
async function openPathLink(target, how, { shell, stat = fsp.stat }) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return;
  let st;
  try { st = await stat(target); } catch { return; }
  if (how === 'reveal' || (!st.isDirectory() && runsWhenOpened(target))) {
    shell.showItemInFolder(target);
    return;
  }
  const error = await shell.openPath(target);
  // No app for this kind of file: showing it beats doing nothing.
  if (error) shell.showItemInFolder(target);
}

module.exports = { toAbsolute, searchRoots, resolveCandidate, resolveCandidates, openPathLink, runsWhenOpened };
