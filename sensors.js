'use strict';

const { spawn } = require('child_process');

/**
 * Temperatures and power draw, borrowed from tools that are already reading them.
 *
 * Windows has no unprivileged way to read a CPU temperature: the numbers live in
 * model-specific registers that only a kernel driver can reach, and the drivers
 * that do it (WinRing0 and friends) are on Microsoft's vulnerable-driver
 * blocklist. HWiNFO and MSI Afterburner already ship a signed driver, already
 * run, and already publish what they read — so this asks them rather than
 * becoming a third program poking at the hardware.
 *
 * Two sources, merged:
 *
 *  - MSI Afterburner's shared memory (`MAHMSharedMemory`). Readable by anyone,
 *    on by default, and has the four numbers the sidebar line shows: CPU and
 *    GPU temperature, CPU and GPU power.
 *
 *  - HWiNFO's "Gadget" registry values (`HKCU\Software\HWiNFO64\VSB`). Off
 *    until you tick "Report value in Gadget" on a sensor in HWiNFO's settings,
 *    after which that sensor turns up here — VRMs, DRAM, drives, per-rail power,
 *    whatever HWiNFO can see. Its shared-memory interface would be the other
 *    way in, but the free version switches that off every twelve hours; the
 *    registry has no such limit.
 *
 * And one that needs nothing installed: `nvidia-smi`, which comes with the
 * NVIDIA driver and reads the card through NVML without admin rights. It only
 * runs when Afterburner hasn't answered, since Afterburner reads the same card.
 * GPU temperature and power then work with no other tool at all; the CPU's
 * numbers are the ones that genuinely need one of the above.
 *
 * The reading happens in one long-lived PowerShell child, the same shape as the
 * process sampler and for the same reason: spawning PowerShell costs more than
 * the read. It runs only while something is asking — `read()` keeps it alive,
 * and ten quiet seconds stop it — so a hidden sidebar costs nothing.
 */

const TICK_MS = 2000;
const IDLE_MS = 10_000;

// Afterburner's header and entry layout (MAHM v2). The entry size comes from
// the header, so a newer Afterburner with a longer entry still lines up; only
// the offsets of the fields read here have to hold, and those are fixed.
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ansi = [Text.Encoding]::Default
$buf = New-Object byte[] 260
$parent = __PARENT__
$smi = (Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue).Source
# Each chip's own heat limit, read once: they don't change while running.
# The GPU's is the driver's target temperature, unless Afterburner has a
# custom thermal limit saved for an NVIDIA card. The CPU's comes from its name.
$gpuTarget = $null
if ($smi) {
  $t = & $smi -q -d TEMPERATURE 2>$null | Select-String 'Target Temperature Specification\\s*:\\s*(\\d+)'
  if ($t) { $gpuTarget = [int]$t.Matches[0].Groups[1].Value }
}
$abLimit = $null
foreach ($d in @("\${env:ProgramFiles(x86)}\\MSI Afterburner\\Profiles", "$env:ProgramFiles\\MSI Afterburner\\Profiles")) {
  if ($abLimit -or -not (Test-Path $d)) { continue }
  foreach ($f in Get-ChildItem $d -Filter 'VEN_10DE*.cfg') {
    $m = Select-String -Path $f.FullName -Pattern '^ThermalLimit=(\\d+)' | Select-Object -First 1
    if ($m) { $abLimit = [int]$m.Matches[0].Groups[1].Value; break }
  }
}
$cpuName = [string](Get-CimInstance Win32_Processor | Select-Object -First 1).Name
$lim = @{ gpuTarget = $gpuTarget; gpuCustom = $abLimit; cpuName = $cpuName }
# Drive temperatures: the drive's own reading, asked for through the storage
# driver. Opening a disk with no access rights is enough to ask, so this needs
# no admin and reads nothing off the disk. NVMe answers; most SATA drives don't.
$drives = @()
try {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class HangarDriveTemp {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] inBuf, int inSize, byte[] outBuf, int outSize, out int returned, IntPtr ov);
  public static int[] Read(int drive) {
    using (var h = CreateFile(@"\\\\.\\PhysicalDrive" + drive, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (h.IsInvalid) return null;
      var query = new byte[12];
      BitConverter.GetBytes(52).CopyTo(query, 0);
      var output = new byte[512];
      int got;
      if (!DeviceIoControl(h, 0x2D1400, query, query.Length, output, output.Length, out got, IntPtr.Zero)) return null;
      if (got < 40 || BitConverter.ToUInt16(output, 12) < 1) return null;
      return new int[] { BitConverter.ToInt16(output, 26), BitConverter.ToInt16(output, 10), BitConverter.ToInt16(output, 8) };
    }
  }
}
'@
  $drives = @(Get-PhysicalDisk | ForEach-Object { @{ id = [int]$_.DeviceId; name = [string]$_.FriendlyName } })
} catch { }
function Str($v, $o) { $v.ReadArray($o, $buf, 0, 260) | Out-Null; $ansi.GetString($buf).Split([char]0)[0] }
while ($true) {
  if ($parent -and -not (Get-Process -Id $parent -ErrorAction SilentlyContinue)) { exit }
  $ab = New-Object System.Collections.ArrayList
  $m = $null
  try {
    $m = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting('MAHMSharedMemory', [IO.MemoryMappedFiles.MemoryMappedFileRights]::Read)
    $v = $m.CreateViewAccessor(0, 0, [IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read)
    if ($v.ReadUInt32(0) -eq 0x4D41484D) {
      $hs = $v.ReadUInt32(8); $n = $v.ReadUInt32(12); $es = $v.ReadUInt32(16)
      for ($i = 0; $i -lt $n -and $i -lt 512; $i++) {
        $o = $hs + $i * $es
        $d = $v.ReadSingle($o + 1300)
        if ([single]::IsNaN($d) -or [math]::Abs($d) -gt 1e30) { continue }
        [void]$ab.Add(@{ n = (Str $v $o); u = (Str $v ($o + 260)); v = [double]$d; g = [int64]$v.ReadUInt32($o + 1316) })
      }
    }
    $v.Dispose()
  } catch { } finally { if ($m) { $m.Dispose() } }
  $nv = @()
  if ($ab.Count -eq 0 -and $smi) {
    $nv = @(& $smi --query-gpu=index,name,temperature.gpu,power.draw,utilization.gpu,fan.speed,clocks.gr,memory.used --format=csv,noheader,nounits 2>$null)
  }
  $dr = New-Object System.Collections.ArrayList
  foreach ($d in $drives) {
    $t = $null
    try { $t = [HangarDriveTemp]::Read($d.id) } catch { }
    if ($t -and $t[0] -gt 0 -and $t[0] -lt 150) { [void]$dr.Add(@{ n = $d.name; t = $t[0]; w = $t[1]; c = $t[2] }) }
  }
  $hw = New-Object System.Collections.ArrayList
  $p = Get-ItemProperty 'HKCU:\\Software\\HWiNFO64\\VSB'
  if ($p) {
    for ($i = 0; $i -lt 1024; $i++) {
      $label = $p."Label$i"
      if ($null -eq $label) { break }
      [void]$hw.Add(@{ s = [string]$p."Sensor$i"; l = [string]$label; v = [string]$p."Value$i"; r = [string]$p."ValueRaw$i" })
    }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 4 @{ ab = $ab.ToArray(); hw = $hw.ToArray(); nv = [string[]]$nv; dr = $dr.ToArray(); lim = $lim }))
  Start-Sleep -Milliseconds __TICK__
}
`;

function samplerCommand(tickMs = TICK_MS, parentPid = process.pid) {
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      WINDOWS_SCRIPT.replace('__TICK__', String(tickMs)).replace('__PARENT__', String(parentPid || 0))],
  };
}

// ------------------------------------------------------------------ parsing

const asArray = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);

/**
 * Units arrive in whatever codepage the tool wrote them in, and the degree sign
 * is the one that never survives: "°C", "?C", "�C". Anything that is a single
 * C after something that isn't a letter is Celsius.
 */
function cleanUnit(unit) {
  const u = String(unit || '').trim();
  if (/^[^A-Za-z]?C$/.test(u)) return '°C';
  if (/^[^A-Za-z]?F$/.test(u)) return '°F';
  return u;
}

const isTemp = (unit) => unit === '°C' || unit === '°F';
const isPower = (unit) => unit === 'W';

/** "GPU" for the first card, "GPU 2" for the next — Afterburner counts from 0. */
function gpuName(index) {
  return index > 0 ? `GPU ${index + 1}` : 'GPU';
}

// Afterburner's names are its graph titles; these are what they mean.
const AB_LABELS = {
  'fb usage': 'Frame buffer',
  'vid usage': 'Video engine',
  'bus usage': 'Bus',
  'memory usage': 'VRAM used',
  'fan speed': 'Fan 1',
  'fan speed 2': 'Fan 2',
  'fan tachometer': 'Fan 1',
  'fan tachometer 2': 'Fan 2',
};

/**
 * Afterburner's list, sorted into components and trimmed of what the sidebar
 * already shows (RAM) or what is noise at this size (per-core usage and clock,
 * twelve rows each saying what the sparkline says in one).
 */
function fromAfterburner(rows) {
  const out = [];
  for (const row of asArray(rows)) {
    const name = String(row.n || '').trim();
    const unit = cleanUnit(row.u);
    const value = Number(row.v);
    if (!name || !unit || !Number.isFinite(value)) continue; // the unitless limit flags

    if (/^(RAM usage|Commit charge)$/i.test(name)) continue;

    const core = name.match(/^CPU(\d+) (temperature|usage|clock)$/i);
    if (core) {
      // Afterburner numbers logical processors, so on an SMT chip these come
      // in identical pairs; calling them cores would claim twice as many.
      if (/temperature/i.test(core[2])) {
        out.push({ group: 'CPU', label: `Thread ${core[1]}`, value, unit, key: 'thread' });
      }
      continue;
    }

    if (/^CPU /i.test(name)) {
      const label = name.replace(/^CPU /i, '');
      out.push({ group: 'CPU', label: label[0].toUpperCase() + label.slice(1), value, unit, key: `cpu ${label.toLowerCase()}` });
      continue;
    }

    // Everything else Afterburner reports is about a graphics card.
    const gpu = Number(row.g) || 0;
    const label = AB_LABELS[name.toLowerCase()] || name.replace(/^GPU /i, '');
    out.push({
      group: gpuName(gpu),
      label: label[0].toUpperCase() + label.slice(1),
      value,
      unit,
      key: gpu === 0 ? `gpu ${label.toLowerCase()}` : null,
    });
  }
  return out;
}

// The columns asked of nvidia-smi above, in order, after index and name.
const NV_COLUMNS = [
  ['Temperature', '°C', 'gpu temperature'],
  ['Power', 'W', 'gpu power'],
  ['Usage', '%', null],
  ['Fan speed', '%', null],
  ['Core clock', 'MHz', null],
  ['Memory usage', 'MB', null],
];

/** nvidia-smi's CSV lines; "[N/A]" (a laptop with no fan, say) is skipped. */
function fromNvidia(lines) {
  const out = [];
  for (const line of asArray(lines)) {
    const cells = String(line).split(',').map((c) => c.trim());
    if (cells.length < 3) continue;
    const index = Number(cells[0]) || 0;
    NV_COLUMNS.forEach(([label, unit, key], i) => {
      const value = Number.parseFloat(cells[i + 2]);
      if (!Number.isFinite(value)) return;
      out.push({ group: gpuName(index), label, value, unit, key: index === 0 ? key : null });
    });
  }
  return out;
}

/**
 * Drive temperatures, with the drive's own warning and critical points. The
 * warning point is the drive's own idea of "too hot" (82°C on a 990 PRO) and
 * is what its bar runs up to; a drive that reports nothing sane gets 70°C.
 */
function fromDrives(rows) {
  const out = [];
  for (const row of asArray(rows)) {
    const value = Number(row.t);
    if (!Number.isFinite(value)) continue;
    const warn = Number(row.w);
    const crit = Number(row.c);
    const name = String(row.n || 'Drive').replace(/\s+with Heatsink/i, '').trim();
    out.push({
      group: 'Drives',
      label: name,
      value,
      unit: '°C',
      key: 'drive',
      limit: warn > 40 && warn < 130 ? warn : 70,
      limitFrom: warn > 40 && warn < 130 ? `drive warning${crit > warn ? `, critical ${crit}°C` : ''}` : 'default for drives',
    });
  }
  return out;
}

/**
 * HWiNFO's sensor names are long ("CPU [#0]: AMD Ryzen 5 5600X: Enhanced"); the
 * index in brackets says nothing to a person, so it goes.
 */
function cleanSensor(name) {
  return String(name || '').replace(/\s*\[#\d+\]/g, '').replace(/\s{2,}/g, ' ').trim() || 'HWiNFO';
}

function fromHwinfo(rows) {
  const out = [];
  for (const row of asArray(rows)) {
    const label = String(row.l || '').trim();
    const shown = String(row.v || '').trim();
    const value = Number.parseFloat(String(row.r || shown).replace(',', '.'));
    if (!label || !Number.isFinite(value)) continue;
    const unit = cleanUnit(shown.replace(/^[-+]?[\d.,]+\s*/, ''));
    out.push({ group: cleanSensor(row.s), label, value, unit, key: null, source: 'hwinfo' });
  }
  return out;
}

/**
 * Which HWiNFO readings stand in for the four headline numbers when Afterburner
 * isn't running. Labels differ by vendor (Intel says "CPU Package", AMD says
 * "CPU (Tctl/Tdie)"), so this is a list of the common spellings, first match wins.
 */
const HWINFO_HEADLINE = {
  cpuTemp: [/^CPU Package$/i, /^CPU \(Tctl\/Tdie\)$/i, /^CPU Die \(average\)$/i, /^CPU$/i],
  cpuPower: [/^CPU Package Power$/i, /^CPU PPT$/i, /^CPU Package Power \(SMU\)$/i],
  gpuTemp: [/^GPU Temperature$/i],
  gpuPower: [/^GPU Power$/i, /^Total Board Power/i, /^GPU ASIC Power$/i, /^GPU Rail Powers/i],
};

function pick(items, patterns, unitTest) {
  for (const re of patterns) {
    const hit = items.find((i) => unitTest(i.unit) && re.test(i.label));
    if (hit) return hit.value;
  }
  return null;
}

// Used when nothing better is known: where every current chip throttles.
const DEFAULT_LIMIT = 100;

/**
 * Each chip's heat limit — where it starts slowing itself down — with where
 * that number came from, for the tooltip.
 *
 * GPU: a thermal limit set in Afterburner wins, then the driver's target
 * temperature (83°C on an RTX 30-series), else 100.
 * CPU: TjMax by vendor. Intel's desktop parts are 100°C; Ryzen is 95°C (a few
 * X3D parts are lower, and 95 still errs towards warning early enough).
 */
function limitsFrom(lim) {
  const l = lim || {};
  const n = (x) => (Number.isFinite(Number(x)) && Number(x) > 40 && Number(x) < 130 ? Number(x) : null);

  let gpu = { value: DEFAULT_LIMIT, from: 'default' };
  if (n(l.gpuCustom)) gpu = { value: n(l.gpuCustom), from: 'Afterburner limit' };
  else if (n(l.gpuTarget)) gpu = { value: n(l.gpuTarget), from: 'driver target' };

  const name = String(l.cpuName || '');
  let cpu = { value: DEFAULT_LIMIT, from: 'default' };
  if (/AMD|Ryzen/i.test(name)) cpu = { value: 95, from: 'TjMax' };
  else if (/Intel/i.test(name)) cpu = { value: 100, from: 'TjMax' };

  return { cpu, gpu };
}

/**
 * The raw line from the child, turned into what the sidebar draws. Arranged by
 * the two questions the panel is for, not by which chip a number came from:
 *
 *  - `headline`: CPU and GPU temperature and power, each a number or null.
 *  - `power`: every wattage from every source, largest first, and the CPU + GPU
 *    total when both are known. "Where is the power going" is a ranking.
 *  - `temps`: every temperature, and the per-thread ones apart as `threads`,
 *    since twelve rows of near-identical numbers read better as a grid.
 *  - `groups`: everything else (fans, clocks, usage) by component.
 *  - `sources`: which tools answered, so an empty panel can say why.
 *
 * A reading whose label is just "Power" or "Temperature" is named after its
 * component instead ("GPU", "CPU"), which is what it is the power of.
 */
function normalise(raw) {
  // Afterburner and nvidia-smi read the same card, and the child only asks
  // nvidia-smi when Afterburner is silent, so they share one slot.
  const abOnly = fromAfterburner(raw && raw.ab);
  const nv = fromNvidia(raw && raw.nv);
  const ab = [...abOnly, ...nv];
  const hw = fromHwinfo(raw && raw.hw);
  const drives = fromDrives(raw && raw.dr);

  const byKey = (k) => {
    const hit = ab.find((i) => i.key === k);
    return hit ? hit.value : null;
  };

  const headline = {
    cpuTemp: byKey('cpu temperature') ?? pick(hw, HWINFO_HEADLINE.cpuTemp, isTemp),
    cpuPower: byKey('cpu power') ?? pick(hw, HWINFO_HEADLINE.cpuPower, isPower),
    gpuTemp: byKey('gpu temperature') ?? pick(hw, HWINFO_HEADLINE.gpuTemp, isTemp),
    gpuPower: byKey('gpu power') ?? pick(hw, HWINFO_HEADLINE.gpuPower, isPower),
    driveTemp: null,
  };

  // The row shows the hottest drive, measured against its own warning point.
  const hottest = drives.reduce((a, d) => (!a || d.value / d.limit > a.value / a.limit ? d : a), null);
  if (hottest) headline.driveTemp = hottest.value;

  const all = [...ab, ...hw, ...drives];
  const limits = limitsFrom(raw && raw.lim);
  if (hottest) limits.drive = { value: hottest.limit, from: `${hottest.label}, ${hottest.limitFrom}` };

  // A temperature that is a chip's own gets that chip's limit; anything else
  // (a drive, a VRM) is measured against the general one.
  const limitOf = (label) => (label === 'CPU' ? limits.cpu : /^GPU( \d+)?$/.test(label) ? limits.gpu : null);

  const named = (i, generic) => (generic.test(i.label)
    ? { label: i.group, detail: '' }
    : { label: i.label, detail: i.group });

  const power = {
    total: headline.cpuPower != null && headline.gpuPower != null
      ? headline.cpuPower + headline.gpuPower
      : null,
    items: all
      .filter((i) => isPower(i.unit))
      .map((i) => ({ ...named(i, /^Power$/i), value: i.value, unit: 'W' }))
      .sort((a, b) => b.value - a.value),
  };

  const temps = {
    items: all
      .filter((i) => isTemp(i.unit) && i.key !== 'thread')
      .map((i) => {
        const item = { ...named(i, /^Temperature$/i), value: i.value, unit: i.unit };
        if (i.key === 'drive') return { ...item, detail: 'NVMe drive', limit: i.limit, limitFrom: i.limitFrom };
        const lim = limitOf(item.label);
        return lim ? { ...item, limit: lim.value, limitFrom: lim.from } : item;
      }),
    threads: all.filter((i) => i.key === 'thread').map((i) => i.value),
  };

  const order = [];
  const grouped = new Map();
  for (const i of all) {
    if (isPower(i.unit) || isTemp(i.unit)) continue;
    if (!grouped.has(i.group)) { grouped.set(i.group, []); order.push(i.group); }
    grouped.get(i.group).push({ label: i.label, value: i.value, unit: i.unit });
  }
  const groups = order.map((name) => ({ name, items: grouped.get(name) }));

  const sources = [];
  if (abOnly.length) sources.push('afterburner');
  if (nv.length) sources.push('nvidia');
  if (hw.length) sources.push('hwinfo');
  if (drives.length) sources.push('drives');

  return { headline, limits, power, temps, groups, sources };
}

function parseLine(line) {
  try {
    return normalise(JSON.parse(line));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ monitor

/**
 * Pull-driven: there is no `start`. Each `read()` starts the child if it isn't
 * running and pushes back the moment it will be stopped, so it lives exactly as
 * long as something keeps drawing it, and a failure anywhere is "no readings"
 * rather than an error.
 */
function createSensorMonitor(deps = {}) {
  const {
    spawnFn = spawn,
    platform = process.platform,
    tickMs = TICK_MS,
    idleMs = IDLE_MS,
    log = () => {},
  } = deps;

  let child = null;
  let buffer = '';
  let latest = null;
  let idle = null;

  function stop() {
    if (idle) { clearTimeout(idle); idle = null; }
    if (child) { try { child.kill(); } catch { /* gone */ } child = null; }
    buffer = '';
    latest = null;
  }

  function start() {
    if (child) return;
    const { file, args } = samplerCommand(tickMs);
    try {
      child = spawnFn(file, args, { windowsHide: true });
    } catch (err) {
      log(`sensor sampler would not start: ${err.message}`);
      child = null;
      return;
    }
    buffer = '';
    const mine = child;
    child.stdout.on('data', (d) => {
      buffer += d.toString('utf8');
      if (buffer.length > 1_000_000) buffer = '';
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const view = line.trim() && parseLine(line.trim());
        if (view) latest = view;
      }
    });
    child.on('error', (err) => log(`sensor sampler failed: ${err.message}`));
    child.on('close', () => { if (child === mine) { child = null; latest = null; } });
  }

  return {
    read() {
      if (platform !== 'win32') return { available: false };
      start();
      if (idle) clearTimeout(idle);
      idle = setTimeout(stop, idleMs);
      if (idle.unref) idle.unref();
      return latest ? { available: true, ...latest } : { available: true, pending: true };
    },
    stop,
    running: () => Boolean(child),
  };
}

module.exports = {
  TICK_MS,
  IDLE_MS,
  samplerCommand,
  cleanUnit,
  fromAfterburner,
  fromHwinfo,
  fromNvidia,
  fromDrives,
  normalise,
  limitsFrom,
  parseLine,
  createSensorMonitor,
};
