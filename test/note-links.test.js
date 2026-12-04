import { it, expect } from 'vitest';
import { createRequire } from 'node:module';
const { findNoteLinks } = createRequire(import.meta.url)('../renderer/note-links.js');

it('finds web links and trims trailing punctuation', () => {
  const text = 'see https://play.google.com/console/u/2/home. and (https://a.com/x) or www.b.org, https://en.wikipedia.org/wiki/A_(b)';
  expect(findNoteLinks(text).map((l) => l.text)).toEqual([
    'https://play.google.com/console/u/2/home', 'https://a.com/x', 'www.b.org', 'https://en.wikipedia.org/wiki/A_(b)',
  ]);
});

it('finds Windows paths with spaces, to the end of the line', () => {
  const path = String.raw`C:\Users\James\Desktop\Cursor Projects\Skywatch\android\release`;
  const [link] = findNoteLinks(path + '  \nnext line');
  expect(link).toMatchObject({ kind: 'path', start: 0, text: path });
});

it('does not take a URL\'s insides for a path', () => {
  expect(findNoteLinks('https://x.com/C:/a').map((l) => l.kind)).toEqual(['url']);
  expect(findNoteLinks('localhost:5173/ and http://')).toEqual([]);
});
