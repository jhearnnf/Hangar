'use strict';

/*
 * Links in the project notes. The notes stay a plain textarea (so typing,
 * undo and selection behave as they always have); a copy of the text is drawn
 * underneath it with web links and file paths coloured and underlined, and
 * the textarea's own text is made transparent so the copy shows through.
 * Ctrl+click on a link opens it: a plain click still just places the caret.
 *
 * Web links are found by their shape. A path such as
 * `C:\Users\James\Cursor Projects\x\build` has spaces in it, so how much of a
 * line is the path is settled on disk (file-links.js), as for terminal links.
 */

const NOTE_URL = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const NOTE_PATH = /(?<![\w\\/:.])(?:[A-Za-z]:[\\/]|\\\\[\w.$-]+\\)[^"<>|*?`\r\n\t]*/g;

function trimLinkEnd(text) {
  let end = text.length;
  for (;;) {
    const c = text[end - 1];
    if (/[.,;:!?'"’”]/.test(c)) { end--; continue; }
    // A closing bracket belongs to the link only when the link opened one.
    const pair = { ')': '(', ']': '[', '}': '{' }[c];
    if (pair) {
      const body = text.slice(0, end);
      if (body.split(pair).length > body.split(c).length - 1) break;
      end--; continue;
    }
    break;
  }
  return text.slice(0, end);
}

/** Links in some notes text, as { start, end, kind: 'url' | 'path', text }. */
function findNoteLinks(text) {
  const out = [];
  for (const m of String(text).matchAll(NOTE_URL)) {
    const value = trimLinkEnd(m[0]);
    if (value.length > (/^www\./i.test(value) ? 4 : value.indexOf('//') + 2)) {
      out.push({ start: m.index, end: m.index + value.length, kind: 'url', text: value });
    }
  }
  for (const m of String(text).matchAll(NOTE_PATH)) {
    const value = trimLinkEnd(m[0].replace(/\s+$/, ''));
    if (value.length > 3 && !out.some((l) => m.index < l.end && l.start < m.index + value.length)) {
      out.push({ start: m.index, end: m.index + value.length, kind: 'path', text: value });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function noteUrl(value) {
  return /^www\./i.test(value) ? 'https://' + value : value;
}

function attachNoteLinks(textarea, api) {
  const wrap = document.createElement('div');
  wrap.className = 'note-editor';
  const backdrop = document.createElement('div');
  backdrop.className = 'note-backdrop';
  backdrop.setAttribute('aria-hidden', 'true');
  textarea.replaceWith(wrap);
  wrap.append(backdrop, textarea);

  // Path text → { length, path } or null, as the disk last answered.
  const resolved = new Map();
  let links = [];
  let resolveTimer;
  let paintedFor = null;

  function visibleLinks() {
    const out = [];
    for (const link of links) {
      if (link.kind === 'url') { out.push(link); continue; }
      const hit = resolved.get(link.text);
      if (hit) out.push({ ...link, end: link.start + hit.length, target: hit.path });
    }
    return out;
  }

  function paint() {
    const text = textarea.value;
    const shown = visibleLinks();
    const key = text + '\u0000' + shown.map((l) => l.start + ':' + l.end).join(',');
    if (key !== paintedFor) {
      paintedFor = key;
      const nodes = [];
      let at = 0;
      for (const link of shown) {
        if (link.start < at) continue;
        if (link.start > at) nodes.push(document.createTextNode(text.slice(at, link.start)));
        const span = document.createElement('span');
        span.className = 'note-link';
        span.textContent = text.slice(link.start, link.end);
        span.dataset.kind = link.kind;
        span.dataset.target = link.kind === 'url' ? noteUrl(link.text) : link.target;
        nodes.push(span);
        at = link.end;
      }
      // A trailing newline in a textarea still makes a line; in a div it
      // does not without something after it.
      nodes.push(document.createTextNode(text.slice(at) + '\n '));
      backdrop.replaceChildren(...nodes);
    }
    sync();
  }

  function sync() {
    const style = getComputedStyle(textarea);
    const scrollbar = textarea.offsetWidth - textarea.clientWidth
      - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
    backdrop.style.paddingRight = `calc(${style.paddingRight} + ${scrollbar}px)`;
    backdrop.scrollTop = textarea.scrollTop;
    backdrop.scrollLeft = textarea.scrollLeft;
  }

  function resolvePaths() {
    const wanted = [...new Set(links.filter((l) => l.kind === 'path' && !resolved.has(l.text)).map((l) => l.text))];
    if (!wanted.length) return;
    api.resolvePaths(null, wanted).then((results) => {
      wanted.forEach((text, i) => resolved.set(text, results[i] ? { length: results[i].length, path: results[i].path } : null));
      paint();
    }).catch(() => {});
  }

  function refresh() {
    links = findNoteLinks(textarea.value);
    paint();
    clearTimeout(resolveTimer);
    resolveTimer = setTimeout(resolvePaths, 250);
  }

  function linkAt(x, y) {
    for (const span of backdrop.querySelectorAll('.note-link')) {
      for (const r of span.getClientRects()) {
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return span;
      }
    }
    return null;
  }

  let hovered = null;
  function hover(event) {
    const span = event ? linkAt(event.clientX, event.clientY) : null;
    if (span !== hovered) {
      hovered?.classList.remove('hover');
      hovered = span;
      hovered?.classList.add('hover');
      textarea.title = span ? `Ctrl+click to open ${span.dataset.target}` : '';
    }
    wrap.classList.toggle('ctrl', Boolean(span && event && (event.ctrlKey || event.metaKey)));
  }

  textarea.addEventListener('input', refresh);
  textarea.addEventListener('scroll', sync);
  textarea.addEventListener('mousemove', hover);
  textarea.addEventListener('mouseleave', () => hover(null));
  window.addEventListener('keydown', (e) => { if (hovered && (e.key === 'Control' || e.key === 'Meta')) wrap.classList.add('ctrl'); });
  window.addEventListener('keyup', (e) => { if (e.key === 'Control' || e.key === 'Meta') wrap.classList.remove('ctrl'); });
  new ResizeObserver(sync).observe(textarea);

  textarea.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return;
    const span = linkAt(event.clientX, event.clientY);
    if (!span) return;
    event.preventDefault();
    if (span.dataset.kind === 'url') api.openLink(span.dataset.target);
    else api.openPath(span.dataset.target, 'open');
  });

  refresh();
  return { refresh };
}

if (typeof module !== 'undefined') module.exports = { findNoteLinks, trimLinkEnd };
else window.attachNoteLinks = attachNoteLinks;
