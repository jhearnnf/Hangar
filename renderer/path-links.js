'use strict';

/*
 * File and folder paths printed in a terminal (by Claude, Codex, a compiler…)
 * become links: the folder part reveals the item in its folder, the name part
 * opens the item itself.
 *
 * This file only finds text that might be a path. Whether it is one, and how
 * much of it, is settled by the main process looking on disk (file-links.js),
 * because a path like `C:\Users\James\Cursor Projects\x.js` has spaces in it
 * and only the disk can say where it ends.
 */

// Characters that can never be part of a path we would link.
const STOP = '"`<>|*?\r\n\t';
const MAX_LENGTH = 400;

function extendFrom(text, start) {
  let end = start;
  while (end < text.length && end - start < MAX_LENGTH && !STOP.includes(text[end])) end++;
  return end;
}

/**
 * Possible paths in one logical line, as { start, text }. Absolute ones run
 * greedily to the end of the line (spaces and all) and are cut back by the
 * resolver; relative ones are single words with a slash or an extension.
 */
function pathCandidates(text) {
  const out = [];
  const seen = new Set();
  const add = (start, end) => {
    if (seen.has(start) || end <= start) return;
    seen.add(start);
    out.push({ start, text: text.slice(start, end) });
  };

  // C:\… or C:/…
  for (const m of text.matchAll(/(?<![\w\\/:.])[A-Za-z]:[\\/]/g)) add(m.index, extendFrom(text, m.index));
  // /c/… (Git Bash), /Users/… (macOS), ~/…
  for (const m of text.matchAll(/(?<![\w\\/:.~@-])(?:~[\\/]|\/(?=[^\s/\\]))/g)) add(m.index, extendFrom(text, m.index));
  // src/app.js, ./a/b, ..\x, main.js:41 — no spaces.
  for (const m of text.matchAll(/(?<![\w\\/:.~@-])(?:\.{1,2}[\\/])?[\w@+-][\w.@+-]*(?:[\\/][\w.@+-]+)*[\\/]?/g)) {
    const word = m[0];
    if (/[\\/]/.test(word.replace(/^\.{1,2}[\\/]/, 'x/')) || /\.[A-Za-z][\w-]{0,9}$/.test(word)) add(m.index, m.index + word.length);
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * Split a matched path into the folder part and the name part, as offsets into
 * the path. A trailing separator belongs to the name (`b\` in `C:\a\b\`).
 * Returns { folderEnd } where folderEnd is 0 when there is no folder part.
 */
function splitPath(matched) {
  const body = matched.replace(/[\\/]+$/, '');
  const cut = Math.max(body.lastIndexOf('\\'), body.lastIndexOf('/'));
  return { folderEnd: cut >= 0 ? cut + 1 : 0 };
}

/**
 * Read the logical line around row `y` (0-based buffer row), following soft
 * wraps, as text plus the cell each character sits in.
 */
function logicalLine(buffer, y, cols) {
  let top = y;
  while (top > 0 && buffer.getLine(top)?.isWrapped) top--;
  let bottom = y;
  while (buffer.getLine(bottom + 1)?.isWrapped) bottom++;

  let text = '';
  const cells = [];
  for (let row = top; row <= bottom; row++) {
    const line = buffer.getLine(row);
    if (!line) break;
    const width = Math.min(cols, line.length);
    for (let x = 0; x < width; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      for (let i = 0; i < chars.length; i++) { text += chars[i]; cells.push({ x, y: row }); }
    }
  }
  // Trailing blanks of the last row are padding, not output.
  const trimmed = text.replace(/\s+$/, '');
  return { text: trimmed, cells: cells.slice(0, trimmed.length) };
}

/**
 * Register the provider on an xterm terminal.
 * resolve(cwd, texts) -> Promise<Array<{ length, path } | null>>
 * open(path, how) where how is 'open' or 'reveal'.
 */
function attachPathLinks(term, { cwd, resolve, open }) {
  return term.registerLinkProvider({
    provideLinks(row, callback) {
      const buffer = term.buffer.active;
      const { text, cells } = logicalLine(buffer, row - 1, term.cols);
      const candidates = pathCandidates(text);
      if (!candidates.length) { callback(undefined); return; }

      Promise.resolve(resolve(cwd(), candidates.map((c) => c.text))).then((results) => {
        const links = [];
        let taken = -1;
        candidates.forEach((cand, i) => {
          const hit = results && results[i];
          if (!hit || cand.start < taken) return;
          taken = cand.start + hit.length;
          const matched = cand.text.slice(0, hit.length);
          const { folderEnd } = splitPath(matched);
          const range = (from, to) => ({
            start: { x: cells[cand.start + from].x + 1, y: cells[cand.start + from].y + 1 },
            end: { x: cells[cand.start + to - 1].x + 1, y: cells[cand.start + to - 1].y + 1 },
          });
          const decorations = { pointerCursor: true, underline: true };
          if (folderEnd > 0) {
            links.push({
              range: range(0, folderEnd),
              text: matched.slice(0, folderEnd),
              decorations,
              activate: () => open(hit.path, 'reveal'),
            });
          }
          links.push({
            range: range(folderEnd, matched.length),
            text: matched.slice(folderEnd),
            decorations,
            activate: () => open(hit.path, 'open'),
          });
        });
        // Only the links that touch the hovered row.
        const here = links.filter((l) => l.range.start.y <= row && l.range.end.y >= row);
        callback(here.length ? here : undefined);
      }, () => callback(undefined));
    },
  });
}

const PathLinks = { pathCandidates, splitPath, logicalLine, attachPathLinks };
if (typeof module !== 'undefined') module.exports = PathLinks;
else window.PathLinks = PathLinks;
