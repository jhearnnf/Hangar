import { describe, it, expect, afterEach } from 'vitest';
import net from 'net';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import { createHost } from '../pty-host.js';
import { createHostClient } from '../pty-host-client.js';
import { createSessions } from '../sessions.js';

const require = createRequire(import.meta.url);
const HOST_SCRIPT = path.resolve(__dirname, '..', 'pty-host.js');

let n = 0;
function address() {
  const name = `hangar-pty-test-${process.pid}-${Date.now()}-${n++}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
}

/** A node-pty stand-in the host can drive, with a handle to make it talk. */
function fakePtyModule() {
  const made = [];
  return {
    made,
    spawn(file, args) {
      if (file === 'missing') throw new Error('spawn ENOENT');
      const listeners = { data: [], exit: [] };
      const p = {
        pid: 1000 + made.length,
        file, args,
        written: [], resized: [], killed: false, paused: false,
        onData: (cb) => listeners.data.push(cb),
        onExit: (cb) => listeners.exit.push(cb),
        write(d) { this.written.push(d); },
        resize(c, r) { this.resized.push([c, r]); },
        pause() { this.paused = true; },
        resume() { this.paused = false; },
        kill() { this.killed = true; for (const cb of listeners.exit) cb({ exitCode: 0 }); },
        say(text) { for (const cb of listeners.data) cb(text); },
      };
      made.push(p);
      return p;
    },
  };
}

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function inProcessHost(options = {}) {
  const pty = fakePtyModule();
  let emptied = 0;
  const host = createHost({ pty, onEmpty: () => { emptied += 1; }, ...options });
  const server = net.createServer((s) => host.connect(s));
  const addr = address();
  await new Promise((r) => server.listen(addr, r));
  cleanups.push(() => new Promise((r) => server.close(() => r())));
  return { pty, host, addr, emptied: () => emptied };
}

function client(addr) {
  const c = createHostClient({ address: addr, launch: () => {}, connectTimeoutMs: 1000 });
  cleanups.push(() => new Promise((r) => c.close(r)));
  return c;
}

const until = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('pty host', () => {
  it('starts a pty, reports its pid and passes output and input both ways', async () => {
    const { pty, addr } = await inProcessHost();
    const c = client(addr);
    await c.ensure();

    const proc = c.spawn('a', 'pwsh.exe', ['-NoLogo'], { cols: 80, rows: 24 });
    const seen = [];
    let pid = null;
    proc.onData((d) => seen.push(d));
    proc.onPid((p) => { pid = p; });

    await until(() => pty.made.length === 1 && pid !== null);
    expect(pid).toBe(1000);
    expect(pty.made[0].args).toEqual(['-NoLogo']);

    pty.made[0].say('hello');
    await until(() => seen.join('') === 'hello');

    proc.write('ls\r');
    proc.resize(100, 30);
    await until(() => pty.made[0].written.length === 1 && pty.made[0].resized.length === 1);
    expect(pty.made[0].written).toEqual(['ls\r']);
    expect(pty.made[0].resized).toEqual([[100, 30]]);
  });

  it('reports a pty that would not start as output and an exit', async () => {
    const { addr } = await inProcessHost();
    const c = client(addr);
    await c.ensure();

    const proc = c.spawn('bad', 'missing', [], {});
    let out = '';
    let exit = null;
    proc.onData((d) => { out += d; });
    proc.onExit((e) => { exit = e; });
    await until(() => exit !== null);
    expect(out).toContain('spawn ENOENT');
    expect(exit.exitCode).toBe(-1);
  });

  it('keeps a terminal running through a disconnect and hands it to the next client', async () => {
    const { pty, addr } = await inProcessHost();
    const first = client(addr);
    await first.ensure();
    first.spawn('keep', 'pwsh.exe', [], {});
    first.setMeta('keep', { projectPath: 'C:\\work\\demo', title: 'fixing the bug' });
    await until(() => pty.made.length === 1);
    pty.made[0].say('before ');
    await new Promise((r) => first.close(r));

    // Nobody is listening, and the terminal carries on.
    pty.made[0].say('during ');
    expect(pty.made[0].killed).toBe(false);

    const second = client(addr);
    const adopted = [];
    second.onAdopt((p) => adopted.push(p));
    await second.ensure();

    expect(adopted).toHaveLength(1);
    expect(adopted[0].id).toBe('keep');
    expect(adopted[0].meta.title).toBe('fixing the bug');
    expect(adopted[0].buffer).toBe('before during ');
    expect(adopted[0].seq).toBe('before during '.length);

    let after = '';
    adopted[0].proc.onData((d) => { after += d; });
    pty.made[0].say('after');
    await until(() => after === 'after');
  });

  it('lets a paused terminal run again once nobody is reading it', async () => {
    const { pty, addr } = await inProcessHost();
    const c = client(addr);
    await c.ensure();
    const proc = c.spawn('p', 'pwsh.exe', [], {});
    await until(() => pty.made.length === 1);
    proc.pause();
    await until(() => pty.made[0].paused);
    await new Promise((r) => c.close(r));
    await until(() => !pty.made[0].paused);
  });

  it('delivers kills sent just before letting go', async () => {
    const { pty, addr, emptied } = await inProcessHost();
    const c = client(addr);
    await c.ensure();
    const proc = c.spawn('k', 'pwsh.exe', [], {});
    await until(() => pty.made.length === 1);
    proc.kill();
    await new Promise((r) => c.close(r));
    await until(() => pty.made[0].killed && emptied() > 0);
  });
});

describe('sessions adopting a terminal from the host', () => {
  it('picks up the name, project, stage and history where the last Hangar left them', () => {
    const sessions = createSessions({ spawn: () => { throw new Error('not used'); } });
    const listeners = { data: [], exit: [] };
    const proc = {
      pid: 77,
      onData: (cb) => listeners.data.push(cb),
      onExit: (cb) => listeners.exit.push(cb),
      write() {}, resize() {}, pause() {}, resume() {}, kill() {},
    };
    const events = [];
    sessions.on('session', (e) => events.push(e.kind));

    const summary = sessions.adopt({
      id: 's1-old',
      proc,
      pid: 77,
      seq: 5000,
      buffer: 'tail of it',
      meta: {
        projectPath: 'C:\\work\\demo', projectName: 'demo', command: 'claude',
        title: 'fixing the bug', namedBySession: true, state: 'planning', sizeOwner: 'phone-1',
      },
    });

    expect(events).toEqual(['created']);
    expect(summary).toMatchObject({
      id: 's1-old', projectName: 'demo', title: 'fixing the bug', state: 'planning', pid: 77,
      sizeOwner: 'desktop', seq: 5000,
    });
    expect(sessions.history('s1-old')).toEqual({ seq: 5000, data: 'tail of it', reset: true });
    expect(sessions.history('s1-old', 4995)).toEqual({ seq: 5000, data: 'of it', reset: false });

    for (const cb of listeners.data) cb('!');
    expect(sessions.history('s1-old', 5000)).toEqual({ seq: 5001, data: '!', reset: false });
  });

  it('hears the pid when the host gets round to sending it', () => {
    let pidCb = null;
    const proc = {
      pid: null,
      onData() {}, onExit() {}, onPid: (cb) => { pidCb = cb; },
      write() {}, resize() {}, pause() {}, resume() {}, kill() {},
    };
    const sessions = createSessions({ spawn: () => ({ proc, shell: 'pwsh.exe', cwd: 'C:\\', args: [] }) });
    const { id } = sessions.create({ projectPath: 'C:\\', projectName: 'c' });
    expect(sessions.get(id).pid).toBe(null);
    pidCb(4321);
    expect(sessions.get(id).pid).toBe(4321);
  });
});

// The real thing: a host process of its own, real ptys, and a terminal that
// keeps running while the "Hangar" talking to it goes away and comes back.
describe('pty host process', () => {
  let ptyAvailable = true;
  try { require('node-pty'); } catch { ptyAvailable = false; }

  it.skipIf(!ptyAvailable)('keeps a real terminal alive across clients and exits when it is done', async () => {
    const addr = address();
    let hostProc = null;
    const launch = () => {
      hostProc = spawn(process.execPath, [HOST_SCRIPT, addr], { stdio: 'ignore', windowsHide: true });
    };
    cleanups.push(() => { if (hostProc && hostProc.exitCode === null) hostProc.kill(); });

    const first = createHostClient({ address: addr, launch, connectTimeoutMs: 10000 });
    await first.ensure();
    expect(hostProc).not.toBe(null);

    const script = 'let i=0;setInterval(()=>console.log("tick"+(i++)),50)';
    const proc = first.spawn('real', process.execPath, ['-e', script], {
      name: 'xterm-256color', cols: 80, rows: 24, cwd: os.homedir(), env: process.env,
      useConpty: process.platform === 'win32', useConptyDll: process.platform === 'win32',
    });
    let out = '';
    proc.onData((d) => { out += d; });
    await until(() => /tick2/.test(out), 10000);
    await new Promise((r) => first.close(r));

    // "Hangar" is gone for a moment; the terminal keeps ticking into the ring.
    await new Promise((r) => setTimeout(r, 300));

    let relaunched = false;
    const second = createHostClient({ address: addr, launch: () => { relaunched = true; }, connectTimeoutMs: 5000 });
    const adopted = [];
    second.onAdopt((p) => adopted.push(p));
    await second.ensure();
    expect(relaunched).toBe(false);
    expect(adopted.map((p) => p.id)).toEqual(['real']);
    const lastBefore = Math.max(...[...out.matchAll(/tick(\d+)/g)].map((m) => Number(m[1])));
    const replayed = Math.max(...[...adopted[0].buffer.matchAll(/tick(\d+)/g)].map((m) => Number(m[1])));
    expect(replayed).toBeGreaterThan(lastBefore);

    let later = '';
    adopted[0].proc.onData((d) => { later += d; });
    await until(() => /tick\d+/.test(later), 5000);

    // Quitting for real: the kill reaches the host, and the host, with nothing
    // left to keep, exits.
    const exited = new Promise((r) => hostProc.once('exit', r));
    adopted[0].proc.kill();
    await new Promise((r) => second.close(r));
    await exited;
  }, 30000);
});
