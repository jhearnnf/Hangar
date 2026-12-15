'use strict';

/*
 * File and folder paths printed in a terminal (by Claude, Codex, a compiler…)
 * become links: the folder part reveals the item in its folder, the name part
 * opens the item itself.
 *
 * This file only finds text that might be a path. Whether it is one, and how
 * much of it, is settled by the main process looking on disk (file-links.js):
 * a path like `C:\Users\James\Cursor Projects\x.js` has spaces in it, and an
 * agent's `NOTES.md` may live in a folder it named three lines up, so only the
 * disk can say. The rows around the hovered one are sent along for that.
 */

// Characters that can never be part of a path we would link.
const STOP = '"`<>|*?\r\n\t';
const MAX_LENGTH = 400;
// Rows read above and below the hovered one, for folders named nearby.
const CONTEXT_ROWS = 40;
const MAX_CANDIDATES = 160;

function extendFrom(text, start) {
  let end = start;
  while (end < text.length && end - start < MAX_LENGTH && !STOP.includes(text[end])) end++;
  return end;
}

/**
 * Possible paths in some text, as { start, text }. Absolute ones run greedily
 * to the end of the line (spaces and all) and are cut back by the resolver;
 * relative ones are single words with a slash or an extension. Where
 * styled(i) says a character is coloured (an agent's `inline code`), each
 * coloured run counts too, so bare folder names and partial paths with spaces
 * in them are tried.
 */
function pathCandidates(text, styled) {
  const out = [];
  const seen = new Set();
  const add = (start, end) => {
    const key = start + ':' + end;
    if (seen.has(key) || end <= start) return;
    seen.add(key);
    out.push({ start, text: text.slice(start, end) });
  };

  // C:\… or C:/…
  for (const m of text.matchAll(/(?<![\w\\/:.])[A-Za-z]:[\\/]/g)) add(m.index, extendFrom(text, m.index));
  // /c/… (Git Bash), /Users/… (macOS), ~/…, and …\ or ...\ where an agent
  // left out the start of a long path.
  for (const m of text.matchAll(/(?<![\w\\/:.~@-])(?:~[\\/]|(?:\.\.\.|…)[\\/]|\/(?=[^\s/\\]))/g)) add(m.index, extendFrom(text, m.index));
  // src/app.js, ./a/b, ..\x, main.js:41 — no spaces.
  for (const m of text.matchAll(/(?<![\w\\/:.~@-])(?:\.{1,2}[\\/])?[\w@+-][\w.@+-]*(?:[\\/][\w.@+-]+)*[\\/]?/g)) {
    const word = m[0];
    if (/[\\/]/.test(word.replace(/^\.{1,2}[\\/]/, 'x/')) || /\.[A-Za-z][\w-]{0,9}$/.test(word)) add(m.index, m.index + word.length);
  }
  if (styled) {
    let i = 0;
    while (i < text.length) {
      if (!styled(i) || text[i] === '\n') { i++; continue; }
      let end = i;
      while (end < text.length && styled(end) && text[end] !== '\n') end++;
      let s = i;
      let e = end;
      while (s < e && /[\s(['‘“]/.test(text[s])) s++;
      while (e > s && /[\s)\]'’”.,;:!?]/.test(text[e - 1])) e--;
      const span = text.slice(s, e);
      if (span.length >= 2 && span.length <= 120 && (span.match(/ /g) || []).length <= 3
        && /\w/.test(span) && !span.includes('://') && !/^[A-Za-z]:[\\/]/.test(span)) add(s, e);
      i = end;
    }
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

/** One buffer row as characters with the cell each sits in. */
function readRow(line, y, cols, keepTrailing) {
  const chars = [];
  const width = Math.min(cols, line.length);
  for (let x = 0; x < width; x++) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const text = cell.getChars() || ' ';
    const styled = typeof cell.isFgDefault === 'function' ? !cell.isFgDefault() : false;
    for (let i = 0; i < text.length; i++) chars.push({ ch: text[i], x, y, styled });
  }
  if (!keepTrailing) while (chars.length && chars[chars.length - 1].ch === ' ') chars.pop();
  return { y, wrapped: !!line.isWrapped, chars };
}

/** Rows centre±span, widened to whole soft-wrapped lines. */
function readRows(buffer, centre, cols, span = CONTEXT_ROWS) {
  let top = Math.max(0, centre - span);
  while (top > 0 && buffer.getLine(top)?.isWrapped) top--;
  let bottom = centre + span;
  while (bottom > centre && !buffer.getLine(bottom)) bottom--;
  while (buffer.getLine(bottom + 1)?.isWrapped) bottom++;
  const rows = [];
  for (let y = top; y <= bottom; y++) {
    const line = buffer.getLine(y);
    if (!line) break;
    rows.push(readRow(line, y, cols, !!buffer.getLine(y + 1)?.isWrapped));
  }
  return rows;
}

/**
 * Claude Code and Codex wrap their own output with real line breaks, and the
 * next row starts indented. A long path is cut at the right edge ('edge');
 * a path with a space in it, like `C:\…\Cursor Projects\…`, is word-wrapped
 * at that space, leaving the row short because the next word would not fit
 * ('word'). Returns false when the rows don't look like either.
 */
function continues(prev, row, cols) {
  const last = prev.chars[prev.chars.length - 1];
  if (!last || last.ch === ' ') return false;
  let lead = 0;
  while (lead < row.chars.length && row.chars[lead].ch === ' ') lead++;
  if (lead > 8 || lead >= row.chars.length) return false;
  if (last.x >= cols - 4) return 'edge';
  let word = 0;
  while (lead + word < row.chars.length && row.chars[lead + word].ch !== ' ') word++;
  // A space and the word after `last`, with a little slack for the margin
  // the agent keeps on the right.
  return last.x + 1 + word >= cols - 5 ? 'word' : false;
}

/**
 * The rows as one text with each character's cell. Soft wraps always join;
 * with hardJoin, rows that look self-wrapped join too, minus the indent (and
 * with the space back, for a word wrap).
 * Other row ends become '\n'. joins lists text offsets where a hard join is.
 */
function compose(rows, cols, hardJoin) {
  let text = '';
  const cells = [];
  const joins = [];
  rows.forEach((row, i) => {
    let chars = row.chars;
    if (i > 0 && !row.wrapped) {
      const how = hardJoin && continues(rows[i - 1], row, cols);
      if (how) {
        let lead = 0;
        while (chars[lead].ch === ' ') lead++;
        chars = chars.slice(lead);
        joins.push(text.length);
        if (how === 'word') {
          // Put back the space the wrap took, in the cell after the row's end.
          const last = rows[i - 1].chars[rows[i - 1].chars.length - 1];
          text += ' ';
          cells.push({ ch: ' ', x: last.x + 1, y: last.y, styled: last.styled });
        }
      } else {
        text += '\n';
        cells.push(null);
      }
    }
    for (const c of chars) { text += c.ch; cells.push(c); }
  });
  return { text, cells, joins };
}

/** Everything near `centre` that might be a path, nearest first. */
function gather(rows, cols, centre) {
  const found = new Map();
  for (const hardJoin of [false, true]) {
    const { text, cells, joins } = compose(rows, cols, hardJoin);
    const styled = (i) => !!cells[i]?.styled;
    for (const cand of pathCandidates(text, styled)) {
      const ends = [cand.text.length];
      // A path that ends at the edge of a row isn't continued by the next row.
      for (const j of joins) if (j > cand.start && j < cand.start + cand.text.length) ends.push(j - cand.start);
      for (const len of ends) {
        const own = cells.slice(cand.start, cand.start + len);
        if (own.some((c) => !c)) continue;
        const t = cand.text.slice(0, len);
        const key = own[0].y + ':' + own[0].x + ':' + t;
        if (!found.has(key)) found.set(key, { text: t, cells: own });
      }
    }
  }
  return [...found.values()]
    .sort((a, b) => Math.abs(a.cells[0].y - centre) - Math.abs(b.cells[0].y - centre))
    .slice(0, MAX_CANDIDATES);
}

/** The links on row `centre` (0-based) from resolved candidates. */
function linksFor(candidates, results, centre, open) {
  const hits = [];
  candidates.forEach((cand, i) => {
    const hit = results && results[i];
    if (!hit || hit.length > cand.text.length) return;
    const cells = cand.cells.slice(0, hit.length);
    if (!cells.some((c) => c.y === centre)) return;
    hits.push({ text: cand.text.slice(0, hit.length), cells, path: hit.path });
  });
  // Longest first, so `C:\a b\c.md` wins over `c.md` inside it.
  hits.sort((a, b) => b.text.length - a.text.length);
  const used = new Set();
  const links = [];
  for (const h of hits) {
    const keys = h.cells.map((c) => c.y + ':' + c.x);
    if (keys.some((k) => used.has(k))) continue;
    keys.forEach((k) => used.add(k));
    const { folderEnd } = splitPath(h.text);
    const range = (from, to) => ({
      start: { x: h.cells[from].x + 1, y: h.cells[from].y + 1 },
      end: { x: h.cells[to - 1].x + 1, y: h.cells[to - 1].y + 1 },
    });
    const decorations = { pointerCursor: true, underline: true };
    if (folderEnd > 0) {
      links.push({ range: range(0, folderEnd), text: h.text.slice(0, folderEnd), decorations, activate: () => open(h.path, 'reveal') });
    }
    links.push({ range: range(folderEnd, h.text.length), text: h.text.slice(folderEnd), decorations, activate: () => open(h.path, 'open') });
  }
  const row = centre + 1;
  return links.filter((l) => l.range.start.y <= row && l.range.end.y >= row);
}

/**
 * Register the provider on an xterm terminal.
 * resolve(cwd, texts) -> Promise<Array<{ length, path } | null>>, where texts
 * come nearest first and later ones may be found in folders earlier ones name.
 * open(path, how) where how is 'open' or 'reveal'.
 */
function attachPathLinks(term, { cwd, resolve, open }) {
  return term.registerLinkProvider({
    provideLinks(row, callback) {
      const centre = row - 1;
      const rows = readRows(term.buffer.active, centre, term.cols);
      const candidates = gather(rows, term.cols, centre);
      if (!candidates.some((c) => c.cells.some((cell) => cell.y === centre))) { callback(undefined); return; }
      Promise.resolve(resolve(cwd(), candidates.map((c) => c.text))).then((results) => {
        const links = linksFor(candidates, results, centre, open);
        callback(links.length ? links : undefined);
      }, () => callback(undefined));
    },
  });
}

const PathLinks = { pathCandidates, splitPath, readRows, compose, gather, linksFor, attachPathLinks };
if (typeof module !== 'undefined') module.exports = PathLinks;
else window.PathLinks = PathLinks;
