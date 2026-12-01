'use strict';

/**
 * Drawing the temperatures and power: the two-line row under the sparkline,
 * and the list it opens. Data in, DOM out; the polling and the open/closed
 * state live in renderer.js.
 *
 * The one rule the layout follows: a temperature and a wattage must never look
 * alike. They are the same size of number in the same range ("53" and "49"),
 * so they are told apart by everything else: temperatures are bright, carry a
 * heat bar and sit to the left; wattages are dim, carry no bar and sit flush
 * right in their own column. Units are always shown, in a fainter colour.
 */
(function () {
  // The heat bar runs from 25°C (a machine doing nothing) to the chip's own
  // limit — the temperature it slows itself down at — so a full bar means
  // "throttling", whatever the chip. See limitsFrom() in sensors.js.
  const COOL = 25;
  const LIMIT = 100;

  // Orange within 10° of the limit, red within 3°: on an RTX card with an 83°
  // target that is 73 and 80; on a 100° Intel CPU, 90 and 97.
  function heat(value, limit = LIMIT) {
    if (value == null) return '';
    if (value >= limit - 3) return 'hot';
    if (value >= limit - 10) return 'warm';
    return '';
  }

  function heatShare(value, limit = LIMIT) {
    return Math.max(0, Math.min(1, (value - COOL) / (limit - COOL)));
  }

  function heatTitle(name, value, limit, from) {
    const pct = Math.round(heatShare(value, limit) * 100);
    return `${name} ${Math.round(value)}°C — limit ${limit}°C (${from}), bar ${pct}% full`;
  }

  /** [number text, unit text] — kept apart so the unit can be drawn fainter. */
  function parts(value, unit) {
    if (unit === '°C' || unit === '°F') return [String(Math.round(value)), unit];
    if (unit === 'W') return [value >= 10 ? String(Math.round(value)) : value.toFixed(1), 'W'];
    if (unit === 'V') return [value.toFixed(3), 'V'];
    if (unit === '%') return [String(Math.round(value)), '%'];
    const n = Math.abs(value) >= 100 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1);
    return [String(n), unit || ''];
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function number(value, unit) {
    const span = el('span', 'sv');
    const [n, u] = parts(value, unit);
    span.append(n);
    if (u) span.append(el('span', 'su', u === '%' ? '%' : (u.startsWith('°') ? u : ` ${u}`)));
    return span;
  }

  function bar(share, tone) {
    const track = el('span', `sbar${tone ? ` ${tone}` : ''}`);
    const fill = el('i');
    fill.style.width = `${Math.round(share * 100)}%`;
    track.append(fill);
    return track;
  }

  // ------------------------------------------------------------ the row

  /**
   * Fills one line of the row: `line` has a .sensors-temp, .sensors-gauge and
   * .sensors-watts inside it. A line with no temperature is hidden whole —
   * a lone dash is not information.
   */
  function paintLine(line, name, temp, watts, lim) {
    line.hidden = temp == null && watts == null;
    const t = line.querySelector('.sensors-temp');
    const g = line.querySelector('.sensors-gauge');
    const w = line.querySelector('.sensors-watts');
    const limit = lim ? lim.value : LIMIT;

    t.replaceChildren(temp == null ? '—' : number(temp, '°C'));
    t.className = `sensors-temp ${heat(temp, limit)}`.trim();

    g.replaceChildren(temp == null ? '' : bar(heatShare(temp, limit), heat(temp, limit)));
    g.title = temp == null ? '' : heatTitle(name, temp, limit, lim ? lim.from : 'default');

    w.replaceChildren(watts == null ? '' : number(watts, 'W'));
    w.title = watts == null ? '' : `${name} power draw`;
  }

  function paintHead(head, headline, limits = {}) {
    paintLine(head.querySelector('.sensors-line.cpu'), 'CPU', headline.cpuTemp, headline.cpuPower, limits.cpu);
    paintLine(head.querySelector('.sensors-line.gpu'), 'GPU', headline.gpuTemp, headline.gpuPower, limits.gpu);
    const drive = head.querySelector('.sensors-line.drive');
    if (drive) paintLine(drive, 'SSD', headline.driveTemp, null, limits.drive);
  }

  // ------------------------------------------------------------ the list

  function section(title, aside) {
    const h = el('div', 'sl-head');
    h.append(el('span', 'sl-title', title));
    if (aside) h.append(aside);
    return h;
  }

  function barRow(item, share, tone) {
    const row = el('div', 'sl-row');
    const label = el('span', 'sl-label', item.label);
    label.title = item.detail ? `${item.label} · ${item.detail}` : item.label;
    const value = number(item.value, item.unit);
    value.classList.add('sl-value');
    if (tone) value.classList.add(tone);
    row.append(label, bar(share, tone), value);
    return row;
  }

  function plainRow(item) {
    const row = el('div', 'sl-row plain');
    row.append(el('span', 'sl-label', item.label));
    const value = number(item.value, item.unit);
    value.classList.add('sl-value');
    row.append(value);
    return row;
  }

  function paintList(list, reading) {
    const keep = list.scrollTop;
    list.replaceChildren();

    const { power, temps, groups } = reading;

    if (power && power.items.length) {
      let aside = null;
      if (power.total != null) {
        aside = el('span', 'sl-aside');
        aside.append('CPU + GPU ', number(power.total, 'W'));
      }
      list.append(section('Power', aside));
      // Bars are each reading's share of the largest, so the ranking is the
      // picture: the biggest is full, everything else is measured against it.
      const max = Math.max(...power.items.map((i) => i.value), 1);
      for (const item of power.items) list.append(barRow(item, item.value / max, 'power'));
    }

    if (temps && (temps.items.length || temps.threads.length)) {
      list.append(section('Temperatures'));
      for (const item of temps.items) {
        const limit = item.limit || LIMIT;
        const row = barRow(item, heatShare(item.value, limit), heat(item.value, limit));
        row.title = heatTitle(item.label, item.value, limit, item.limitFrom || 'default');
        list.append(row);
      }
      if (temps.threads.length) {
        const cpuLimit = (reading.limits && reading.limits.cpu.value) || LIMIT;
        const row = el('div', 'sl-row threads');
        row.append(el('span', 'sl-label', 'Threads'));
        const grid = el('span', 'sl-threads');
        temps.threads.forEach((t, i) => {
          const cell = el('span', heat(t, cpuLimit), String(Math.round(t)));
          cell.title = `Thread ${i + 1}: ${Math.round(t)}°C`;
          grid.append(cell);
        });
        row.append(grid);
        list.append(row);
      }
    }

    for (const group of groups || []) {
      if (!group.items.length) continue;
      list.append(section(group.name));
      for (const item of group.items) list.append(plainRow(item));
    }

    list.scrollTop = keep;
  }

  window.SensorsUI = { heat, heatShare, parts, paintHead, paintList };
}());
