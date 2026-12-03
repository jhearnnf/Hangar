import { it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pathCandidates, splitPath } = require('../renderer/path-links');
const { toAbsolute, resolveCandidate, openPathLink } = require('../file-links');

const texts = (line) => pathCandidates(line).map((c) => c.text);

it('finds absolute Windows paths, spaces and all, up to the end of the line', () => {
  const line = 'Wrote C:\\Users\\J\\Cursor Projects\\Hangar\\main.js:41 just now';
  expect(texts(line)[0]).toBe('C:\\Users\\J\\Cursor Projects\\Hangar\\main.js:41 just now');
  expect(texts('see (C:/a/b.txt)')).toContain('C:/a/b.txt)');
  expect(texts('"D:\\x\\y.md"')).toContain('D:\\x\\y.md');
});

it('finds Git Bash, home and relative paths but not plain words or URLs', () => {
  expect(texts('cd /c/Users/x')).toContain('/c/Users/x');
  expect(texts('in ~/notes/a.md')).toContain('~/notes/a.md');
  const rel = texts('Edited renderer/renderer.js:1589 and main.js, plus ./x/y and v1.2.3');
  expect(rel).toEqual(expect.arrayContaining(['renderer/renderer.js', 'main.js', './x/y']));
  expect(rel).not.toContain('v1.2.3');
  expect(texts('just some words here')).toEqual([]);
  expect(texts('https://example.com/a/b')).not.toContain('/a/b');
});

it('splits the folder part from the name', () => {
  expect(splitPath('C:\\a\\b\\c.js')).toEqual({ folderEnd: 7 });
  expect(splitPath('C:\\a\\b\\')).toEqual({ folderEnd: 5 });
  expect(splitPath('main.js')).toEqual({ folderEnd: 0 });
});

it('turns printed paths into absolute ones', () => {
  const o = { cwd: 'C:\\proj', home: 'C:\\Users\\J', platform: 'win32' };
  expect(toAbsolute('/c/Users/x', o)).toMatch(/^C:[\\/]Users[\\/]x$/);
  expect(toAbsolute('/tmp/x', o)).toBe(null);
  expect(toAbsolute('~/a.md', o)).toMatch(/Users[\\/]J[\\/]a\.md$/);
  expect(toAbsolute('src/a.js', o)).toMatch(/proj[\\/]src[\\/]a\.js$/);
  expect(toAbsolute('src/a.js', { ...o, cwd: null })).toBe(null);
});

it('cuts a candidate back to the longest path that exists', async () => {
  const real = new Set(['C:\\Users\\J\\Cursor Projects\\Hangar\\main.js', 'C:\\proj\\notes']);
  const stat = async (p) => {
    const key = p.replace(/\//g, '\\');
    if (!real.has(key)) throw new Error('ENOENT');
    return { isDirectory: () => key.endsWith('notes') };
  };
  const o = { cwd: 'C:\\proj', platform: 'win32', stat };
  if (process.platform !== 'win32') return; // path.join/normalize are the host's
  expect(await resolveCandidate('C:\\Users\\J\\Cursor Projects\\Hangar\\main.js:41 just now', o))
    .toEqual({ length: 41, path: 'C:\\Users\\J\\Cursor Projects\\Hangar\\main.js', dir: false });
  expect(await resolveCandidate('notes.', o)).toEqual({ length: 5, path: 'C:\\proj\\notes', dir: true });
  expect(await resolveCandidate('C:\\nowhere at all', o)).toBe(null);
});

it('reveals rather than opens anything that would run', async () => {
  const shell = { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') };
  const file = { isDirectory: () => false };
  const abs = process.platform === 'win32' ? 'C:\\x\\' : '/x/';
  await openPathLink(abs + 'run.exe', 'open', { shell, stat: async () => file });
  expect(shell.showItemInFolder).toHaveBeenCalledWith(abs + 'run.exe');
  expect(shell.openPath).not.toHaveBeenCalled();
  await openPathLink(abs + 'notes.md', 'open', { shell, stat: async () => file });
  expect(shell.openPath).toHaveBeenCalledWith(abs + 'notes.md');
  await openPathLink(abs + 'notes.md', 'reveal', { shell, stat: async () => file });
  expect(shell.showItemInFolder).toHaveBeenLastCalledWith(abs + 'notes.md');
  await openPathLink('relative.md', 'open', { shell, stat: async () => file });
  expect(shell.openPath).toHaveBeenCalledTimes(1);
});

function fakeTerm(rows, cols) {
  const line = (s, wrapped) => ({
    isWrapped: wrapped,
    length: cols,
    getCell: (x) => ({ getWidth: () => 1, getChars: () => (s[x] && s[x] !== ' ' ? s[x] : '') }),
  });
  let provider;
  return {
    cols,
    buffer: { active: { getLine: (y) => (rows[y] ? line(rows[y].text.padEnd(cols), rows[y].wrapped) : undefined) } },
    registerLinkProvider: (p) => { provider = p; return { dispose() {} }; },
    links: (row) => new Promise((done) => provider.provideLinks(row, done)),
  };
}

it('links the folder and the name separately, across a soft wrap', async () => {
  const { attachPathLinks } = require('../renderer/path-links');
  // "see C:\ab\cd.txt ok" wrapped at 10 columns.
  const term = fakeTerm([{ text: 'see C:\\ab\\', wrapped: false }, { text: 'cd.txt ok', wrapped: true }], 10);
  const open = vi.fn();
  attachPathLinks(term, {
    cwd: () => null,
    resolve: async (_cwd, list) => list.map((t) => (t.startsWith('C:') ? { length: 12, path: 'C:\\ab\\cd.txt' } : null)),
    open,
  });
  const [folder] = await term.links(1);
  const [name, ...rest] = await term.links(2);
  expect([folder.text, name.text, rest.length]).toEqual(['C:\\ab\\', 'cd.txt', 0]);
  expect(folder.range).toEqual({ start: { x: 5, y: 1 }, end: { x: 10, y: 1 } });
  expect(name.range).toEqual({ start: { x: 1, y: 2 }, end: { x: 6, y: 2 } });
  folder.activate();
  name.activate();
  expect(open.mock.calls).toEqual([['C:\\ab\\cd.txt', 'reveal'], ['C:\\ab\\cd.txt', 'open']]);
});
