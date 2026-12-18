import { it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pathCandidates, splitPath } = require('../renderer/path-links');
const { toAbsolute, resolveCandidate, resolveCandidates, openPathLink } = require('../file-links');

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

it('turns printed paths into absolute ones, relative ones under every root', () => {
  const o = { cwd: 'C:\\Users\\J\\Desktop\\Proj', home: 'C:\\Users\\J', platform: 'win32' };
  expect(toAbsolute('/c/Users/x', o)).toEqual(['C:\\Users\\x']);
  expect(toAbsolute('/tmp/x', o)).toEqual([]);
  expect(toAbsolute('~/a.md', o)).toEqual(['C:\\Users\\J\\a.md']);
  expect(toAbsolute('src/a.js', { ...o, near: ['D:\\near'] })).toEqual([
    'C:\\Users\\J\\Desktop\\Proj\\src\\a.js',
    'D:\\near\\src\\a.js',
    'C:\\Users\\J\\Desktop\\src\\a.js',
    'C:\\Users\\J\\src\\a.js',
    'C:\\Users\\J\\.claude\\src\\a.js',
    'C:\\Users\\J\\.codex\\src\\a.js',
  ]);
  expect(toAbsolute('...\\projects\\x', o)).toContain('C:\\Users\\J\\.claude\\projects\\x');
  expect(toAbsolute('src/a.js', { platform: 'win32' })).toEqual([]);
});

it('finds the names in an agent reply about moving a folder', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-links-'));
  const projects = path.join(home, 'Desktop', 'Cursor Projects');
  const cwd = path.join(projects, 'Plugin_AI_MIDI');
  const bracket = path.join(projects, '3D', 'Scarlett_Bracket');
  const memory = path.join(home, '.claude', 'projects', 'C--x-Plugin-AI-MIDI', 'memory');
  for (const d of [cwd, bracket, memory]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bracket, 'make_bracket.py'), '');
  fs.writeFileSync(path.join(bracket, 'NOTES.md'), '');
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), '');
  try {
    // Nearest first, as the renderer sends them.
    const texts = [
      'NOTES.md', 'Scarlett_Bracket', 'make_bracket.py', 'Cursor Projects\\3D', 'MEMORY.md',
      '...\\projects\\C--x-Plugin-AI-MIDI\\memory\\MEMORY.md).', 'nothing_here', 'Notes',
    ];
    const got = await resolveCandidates(texts, { cwd, home });
    expect(got.map((r) => r && r.path)).toEqual([
      path.join(bracket, 'NOTES.md'),
      bracket,
      path.join(bracket, 'make_bracket.py'),
      path.join(projects, '3D'),
      path.join(memory, 'MEMORY.md'),
      path.join(memory, 'MEMORY.md'),
      null,
      null,
    ]);
    expect(got[5].length).toBe(texts[5].length - 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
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

it('finds a file whose path has more spaces in all than any one name has', async () => {
  const file = 'C:\\Users\\J\\Cursor Projects\\jhearn\\Natalie Liew - Fright Nights Reference.pdf';
  const stat = async (p) => {
    if (p !== file) throw new Error('ENOENT');
    return { isDirectory: () => false };
  };
  if (process.platform !== 'win32') return;
  expect(await resolveCandidate(file + ' is the one', { cwd: 'C:\\proj', platform: 'win32', stat }))
    .toEqual({ length: file.length, path: file, dir: false });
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
  // styled: a mask the length of the text, '^' under coloured characters.
  const line = (s, wrapped, styled = '') => ({
    isWrapped: wrapped,
    length: cols,
    getCell: (x) => ({
      getWidth: () => 1,
      getChars: () => (s[x] && s[x] !== ' ' ? s[x] : ''),
      isFgDefault: () => styled[x] !== '^',
    }),
  });
  let provider;
  return {
    cols,
    buffer: { active: { getLine: (y) => (rows[y] ? line(rows[y].text.padEnd(cols), rows[y].wrapped, rows[y].styled) : undefined) } },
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

it('joins a path the agent wrapped itself, and links coloured bare names', async () => {
  const { attachPathLinks } = require('../renderer/path-links');
  const term = fakeTerm([
    { text: '  move Bracket_X into', styled: '       ^^^^^^^^^' },
    { text: '  see (...\\pr\\memory', wrapped: false },
    { text: '  \\NOTE.md) and more', wrapped: false },
  ], 21);
  const seen = [];
  attachPathLinks(term, {
    cwd: () => 'C:\\p',
    resolve: async (_cwd, list) => {
      seen.push(...list);
      return list.map((t) => {
        if (t === 'Bracket_X') return { length: 9, path: 'C:\\p\\Bracket_X' };
        if (t.startsWith('...\\pr\\memory\\NOTE.md')) return { length: 21, path: 'C:\\h\\pr\\memory\\NOTE.md' };
        return null;
      });
    },
    open: () => {},
  });
  const first = await term.links(1);
  expect(first.map((l) => l.text)).toEqual(['Bracket_X']);
  expect(seen).not.toContain('move');
  const second = await term.links(3);
  expect(second.map((l) => l.text)).toEqual(['...\\pr\\memory\\', 'NOTE.md']);
  expect(second[1].range).toEqual({ start: { x: 4, y: 3 }, end: { x: 10, y: 3 } });
});

it('joins a path the agent word-wrapped at a space in it', async () => {
  const { attachPathLinks } = require('../renderer/path-links');
  // "see C:\a\Cursor Projects\x.pdf" wrapped by the agent at 24 columns.
  const term = fakeTerm([
    { text: '  see C:\\a\\Cursor', wrapped: false },
    { text: '  Projects\\x.pdf ok', wrapped: false },
  ], 24);
  attachPathLinks(term, {
    cwd: () => null,
    resolve: async (_cwd, list) => list.map((t) => (t.startsWith('C:\\a\\Cursor Projects\\x.pdf')
      ? { length: 26, path: 'C:\\a\\Cursor Projects\\x.pdf' } : null)),
    open: () => {},
  });
  expect((await term.links(1)).map((l) => l.text)).toEqual(['C:\\a\\Cursor Projects\\']);
  const second = await term.links(2);
  expect(second.map((l) => l.text)).toEqual(['C:\\a\\Cursor Projects\\', 'x.pdf']);
  expect(second[1].range).toEqual({ start: { x: 12, y: 2 }, end: { x: 16, y: 2 } });
});
