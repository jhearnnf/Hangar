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

/** The absolute path some printed text names, or null. Does not touch the disk. */
function toAbsolute(text, { cwd, home, platform = process.platform }) {
  let p = text;
  if (/^~[\\/]/.test(p)) {
    if (!home) return null;
    p = path.join(home, p.slice(2));
  } else if (platform === 'win32') {
    const bash = /^\/([A-Za-z])(?:\/|$)/.exec(p);
    if (bash) p = bash[1].toUpperCase() + ':\\' + p.slice(3);
    else if (/^[\\/]/.test(p)) return null; // no drive: can't tell which disk
  }
  const abs = (platform === 'win32' ? path.win32 : path.posix).isAbsolute(p);
  if (!abs) {
    if (!cwd) return null;
    p = path.join(cwd, p);
  }
  return path.normalize(p);
}

// Where a printed path may stop: before a space, a line number, or punctuation.
const CUT_BEFORE = ' :,;)]}.\'';

function cutPoints(text) {
  const points = [text.length];
  for (let i = text.length - 1; i > 0; i--) {
    if (CUT_BEFORE.includes(text[i]) && text[i - 1] !== ' ') points.push(i);
  }
  return points;
}

/**
 * The longest start of `text` that is an existing file or folder, as
 * { length, path, dir }, or null.
 */
async function resolveCandidate(text, { cwd, home, platform = process.platform, stat = fsp.stat } = {}) {
  const value = String(text || '').slice(0, 400);
  for (const length of cutPoints(value)) {
    const piece = value.slice(0, length).replace(/\s+$/, '');
    if (piece.length !== length) continue;
    const abs = toAbsolute(piece, { cwd, home, platform });
    if (!abs) continue;
    // A bare drive or filesystem root is not worth a link.
    if (path.parse(abs).root === abs || /^[A-Za-z]:$/.test(piece)) continue;
    try {
      const st = await stat(abs);
      return { length, path: abs, dir: st.isDirectory() };
    } catch { /* keep cutting */ }
  }
  return null;
}

async function resolveCandidates(texts, options) {
  const list = Array.isArray(texts) ? texts.slice(0, 60) : [];
  return Promise.all(list.map((t) => resolveCandidate(t, options)));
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

module.exports = { toAbsolute, resolveCandidate, resolveCandidates, openPathLink, runsWhenOpened };
