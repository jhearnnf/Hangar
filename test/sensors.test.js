import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const {
  cleanUnit, fromAfterburner, fromHwinfo, fromNvidia, fromDrives, normalise, parseLine, createSensorMonitor,
} = require('../sensors.js');

// A trimmed copy of what Afterburner published on a 6-core / 12-thread CPU
// with one RTX card, degree sign mangled the way the ANSI read leaves it.
const AB = [
  { n: 'GPU temperature', u: '?C', v: 53, g: 0 },
  { n: 'GPU usage', u: '%', v: 11, g: 0 },
  { n: 'Power', u: 'W', v: 48.8, g: 0 },
  { n: 'Temp limit', u: '', v: 0, g: 0 },
  { n: 'CPU1 temperature', u: '?C', v: 51, g: 0 },
  { n: 'CPU2 temperature', u: '?C', v: 51, g: 1 },
  { n: 'CPU temperature', u: '?C', v: 53, g: 4294967295 },
  { n: 'CPU1 usage', u: '%', v: 45, g: 0 },
  { n: 'CPU1 clock', u: 'MHz', v: 4289, g: 0 },
  { n: 'CPU power', u: 'W', v: 49.8, g: 4294967295 },
  { n: 'RAM usage', u: 'MB', v: 13967, g: 0 },
];

describe('cleanUnit', () => {
  it('recovers the degree sign whatever the codepage did to it', () => {
    expect(cleanUnit('?C')).toBe('°C');
    expect(cleanUnit('°C')).toBe('°C');
    expect(cleanUnit('�C')).toBe('°C');
    expect(cleanUnit('C')).toBe('°C');
    expect(cleanUnit('MHz')).toBe('MHz');
    expect(cleanUnit(' W ')).toBe('W');
  });
});

describe('fromAfterburner', () => {
  const rows = fromAfterburner(AB);

  it('drops flags, RAM and per-thread usage and clock', () => {
    const labels = rows.map((r) => `${r.group}/${r.label}`);
    expect(labels).not.toContain('GPU/Temp limit');
    expect(labels.some((l) => /RAM/.test(l))).toBe(false);
    expect(labels.some((l) => /usage|clock/i.test(l) && l.startsWith('CPU'))).toBe(false);
  });

  it('keeps per-thread temperatures as threads', () => {
    expect(rows.filter((r) => r.label.startsWith('Thread'))).toHaveLength(2);
  });

  it('files unprefixed entries under the card they belong to', () => {
    expect(rows.find((r) => r.key === 'gpu power')).toMatchObject({ group: 'GPU', value: 48.8, unit: 'W' });
  });
});

describe('fromHwinfo', () => {
  it('reads the raw value and takes the unit from the display string', () => {
    const rows = fromHwinfo([
      { s: 'CPU [#0]: AMD Ryzen 5 5600X: Enhanced', l: 'CPU (Tctl/Tdie)', v: '61.3 °C', r: '61.3' },
      { s: 'CPU [#0]: AMD Ryzen 5 5600X: Enhanced', l: 'CPU PPT', v: '72.104 W', r: '72.104' },
      { s: 'Broken', l: 'Nothing', v: 'N/A', r: '' },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ group: 'CPU: AMD Ryzen 5 5600X: Enhanced', value: 61.3, unit: '°C' });
    expect(rows[1].unit).toBe('W');
  });

  it('accepts a single row that PowerShell did not wrap in an array', () => {
    expect(fromHwinfo({ s: 'X', l: 'Y', v: '1 W', r: '1' })).toHaveLength(1);
  });
});

describe('fromNvidia', () => {
  it('reads the CSV columns and skips [N/A]', () => {
    const rows = fromNvidia(['0, NVIDIA GeForce RTX 3060, 47, 47.63, 3, [N/A], 1777, 1956']);
    expect(rows.find((r) => r.key === 'gpu temperature').value).toBe(47);
    expect(rows.find((r) => r.key === 'gpu power').value).toBeCloseTo(47.63);
    expect(rows.some((r) => r.label === 'Fan speed')).toBe(false);
  });
});

describe('normalise', () => {
  it('builds the headline from Afterburner', () => {
    const view = normalise({ ab: AB, hw: [] });
    expect(view.headline).toEqual({ cpuTemp: 53, cpuPower: 49.8, gpuTemp: 53, gpuPower: 48.8, driveTemp: null });
    expect(view.sources).toEqual(['afterburner']);
  });

  it('ranks every wattage, largest first, with the CPU + GPU total', () => {
    const view = normalise({ ab: AB, hw: [{ s: 'Mobo', l: 'VRM Power', v: '12 W', r: '12' }] });
    expect(view.power.total).toBeCloseTo(98.6);
    expect(view.power.items.map((i) => i.label)).toEqual(['CPU', 'GPU', 'VRM Power']);
    expect(view.power.items[2].detail).toBe('Mobo');
    // and nowhere else
    expect(view.groups.flatMap((g) => g.items).some((i) => i.unit === 'W')).toBe(false);
  });

  it('gathers temperatures, naming bare ones after their chip, threads apart', () => {
    const view = normalise({ ab: AB });
    expect(view.temps.items.map((i) => i.label)).toEqual(['GPU', 'CPU']);
    expect(view.temps.threads).toEqual([51, 51]);
    expect(view.groups.flatMap((g) => g.items).some((i) => i.unit === '°C')).toBe(false);
  });

  it('gives Afterburner readings their plain names', () => {
    const view = normalise({ ab: [{ n: 'FB usage', u: '%', v: 3, g: 0 }, { n: 'Fan tachometer', u: 'RPM', v: 1300, g: 0 }] });
    expect(view.groups[0].items.map((i) => i.label)).toEqual(['Frame buffer', 'Fan 1']);
  });

  it('falls back to HWiNFO for the headline when Afterburner is absent', () => {
    const view = normalise({
      hw: [
        { s: 'CPU', l: 'CPU Package', v: '70 °C', r: '70' },
        { s: 'CPU', l: 'CPU Package Power', v: '90 W', r: '90' },
      ],
    });
    expect(view.headline).toMatchObject({ cpuTemp: 70, cpuPower: 90, gpuTemp: null, gpuPower: null });
    expect(view.sources).toEqual(['hwinfo']);
  });

  it('uses nvidia-smi for the GPU with nothing else installed', () => {
    const view = normalise({ ab: [], hw: [], nv: ['0, RTX, 60, 120.5, 90, 40, 1900, 8000'] });
    expect(view.headline).toMatchObject({ cpuTemp: null, gpuTemp: 60, gpuPower: 120.5 });
    expect(view.sources).toEqual(['nvidia']);
  });

  it('reports no sources when nothing answered', () => {
    expect(normalise({ ab: [], hw: [], nv: [] }).sources).toEqual([]);
    expect(parseLine('not json')).toBeNull();
  });
});

describe('limitsFrom', () => {
  const { limitsFrom } = require('../sensors.js');

  it('uses the driver target for the GPU and TjMax by vendor for the CPU', () => {
    expect(limitsFrom({ gpuTarget: 83, cpuName: 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz' }))
      .toEqual({ gpu: { value: 83, from: 'driver target' }, cpu: { value: 100, from: 'TjMax' } });
    expect(limitsFrom({ cpuName: 'AMD Ryzen 5 5600X 6-Core Processor' }).cpu.value).toBe(95);
  });

  it('lets a thermal limit saved in Afterburner win over the driver', () => {
    expect(limitsFrom({ gpuTarget: 83, gpuCustom: 76 }).gpu).toEqual({ value: 76, from: 'Afterburner limit' });
  });

  it('falls back to 100 for anything missing or absurd', () => {
    expect(limitsFrom({ gpuTarget: 0, cpuName: '' })).toEqual({
      gpu: { value: 100, from: 'default' }, cpu: { value: 100, from: 'default' },
    });
  });

  it('attaches each chip limit to its temperature', () => {
    const view = normalise({ ab: AB, lim: { gpuTarget: 83, cpuName: 'Intel' } });
    expect(view.temps.items.find((i) => i.label === 'GPU')).toMatchObject({ limit: 83, limitFrom: 'driver target' });
    expect(view.temps.items.find((i) => i.label === 'CPU')).toMatchObject({ limit: 100 });
  });
});

describe('fromDrives', () => {
  it('keeps the drive warning point as its limit and tidies the name', () => {
    const rows = fromDrives([{ n: 'Samsung SSD 990 PRO with Heatsink 4TB', t: 43, w: 82, c: 85 }]);
    expect(rows[0]).toMatchObject({ label: 'Samsung SSD 990 PRO 4TB', value: 43, limit: 82, unit: '°C' });
    expect(rows[0].limitFrom).toBe('drive warning, critical 85°C');
  });

  it('falls back to 70 when the drive reports no sane warning point', () => {
    expect(fromDrives({ n: 'X', t: 40, w: 0, c: 0 })[0].limit).toBe(70);
  });

  it('puts the hottest drive, relative to its own limit, in the headline', () => {
    const view = normalise({
      dr: [{ n: 'Cool', t: 60, w: 82, c: 85 }, { n: 'Close', t: 55, w: 60, c: 70 }],
    });
    expect(view.headline.driveTemp).toBe(55);
    expect(view.limits.drive.value).toBe(60);
    expect(view.sources).toEqual(['drives']);
    expect(view.temps.items.map((i) => i.detail)).toEqual(['NVMe drive', 'NVMe drive']);
  });
});

describe('createSensorMonitor', () => {
  function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = vi.fn(() => child.emit('close'));
    return child;
  }

  it('starts on first read, serves the latest line, and stops when no one asks', () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const spawnFn = vi.fn(() => child);
    const m = createSensorMonitor({ spawnFn, platform: 'win32', idleMs: 5000 });

    expect(m.read()).toEqual({ available: true, pending: true });
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({ ab: AB, hw: [] })}\n`));
    expect(m.read().headline.gpuTemp).toBe(53);
    expect(spawnFn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5001);
    expect(child.kill).toHaveBeenCalled();
    expect(m.running()).toBe(false);
    vi.useRealTimers();
  });

  it('is unavailable off Windows and spawns nothing', () => {
    const spawnFn = vi.fn();
    expect(createSensorMonitor({ spawnFn, platform: 'linux' }).read()).toEqual({ available: false });
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
