import { it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findLeftovers, mentions } = require('../leftovers');

const P = 'C:\\Work\\Skywatch';
const row = (pid, ppid, name, command = '', created = pid) => ({ pid, ppid, name, command, exe: '', created });
const find = (rows, extra = {}) => findLeftovers(rows, { projectPath: P, selfPid: 1000, platform: 'win32', ...extra });

it('matches the folder in Windows, forward-slash and Git Bash spellings, but not a sibling folder', () => {
  expect(mentions('node "C:\\Work\\Skywatch\\node_modules\\vite\\bin\\vite.js"', P)).toBe(true);
  expect(mentions('node C:/Work/Skywatch/server.js', P)).toBe(true);
  expect(mentions('bash /c/Work/Skywatch/run.sh', P)).toBe(true);
  expect(mentions('cd "C:\\Work\\Skywatch"', P)).toBe(true);
  expect(mentions('node C:\\Work\\Skywatch_db\\index.js', P)).toBe(false);
});

it('reports an orphaned chain by its root, with the ports anywhere below it', () => {
  const rows = [
    row(10, 9, 'bash.exe', '"/c/Program Files/nodejs/npx" vite --port 5199'), // parent 9 is gone
    row(11, 10, 'node.exe', 'npx-cli.js vite --port 5199'),
    row(12, 11, 'cmd.exe', 'cmd /c vite --port 5199'),
    row(13, 12, 'node.exe', 'node "C:\\Work\\Skywatch\\node_modules\\.bin\\\\..\\vite\\bin\\vite.js" --port 5199'),
    row(14, 13, 'esbuild.exe', '', 14),
  ];
  rows[4].exe = 'C:\\Work\\Skywatch\\node_modules\\esbuild.exe';
  const found = find(rows, { ports: [{ pid: 13, port: 5199 }] });
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ pid: 10, ports: [5199] });
  expect(found[0].label).toContain('.\\node_modules\\vite\\bin\\vite.js');
});

it('leaves alone anything still owned by Hangar, a terminal app or a live agent', () => {
  const rows = [
    row(1000, 1, 'Hangar.exe', '', 1),
    row(20, 1000, 'powershell.exe', 'powershell -Command npm run dev'),
    row(21, 20, 'node.exe', 'node C:\\Work\\Skywatch\\server.js'),
    row(30, 2, 'WindowsTerminal.exe'),
    row(31, 30, 'cmd.exe'),
    row(32, 31, 'node.exe', 'node C:\\Work\\Skywatch\\server.js'),
    row(40, 3, 'claude.exe'),
    row(41, 40, 'bash.exe'),
    row(42, 41, 'node.exe', 'node C:\\Work\\Skywatch\\server.js'),
  ];
  expect(find(rows)).toEqual([]);
});

it('treats a parent younger than its child as a reused pid, and ignores non-runner roots', () => {
  const rows = [
    row(50, 51, 'node.exe', 'node C:\\Work\\Skywatch\\server.js', 100),
    row(51, 4, 'chrome.exe', '', 200), // reused pid: started after 50
    row(60, 99, 'Code.exe', 'Code.exe C:\\Work\\Skywatch', 100), // orphaned, but an editor not a script
  ];
  expect(find(rows).map((f) => f.pid)).toEqual([50]);
});

it('treats a process reparented to init as orphaned on unix', () => {
  const rows = [row(70, 1, 'node', 'node /Work/Skywatch/server.js')];
  expect(findLeftovers(rows, { projectPath: '/Work/Skywatch', selfPid: 1000, platform: 'linux' }).map((f) => f.pid)).toEqual([70]);
});
