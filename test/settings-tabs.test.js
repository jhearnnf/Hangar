import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// showPanel() only switches to names in PANELS, so a tab in the HTML that is
// missing from that list silently opens Projects instead.
describe('settings tabs', () => {
  const root = path.resolve(__dirname, '..', 'renderer');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');

  const tabs = [...html.matchAll(/class="setup-tab" data-panel="([^"]+)"/g)].map((m) => m[1]);
  const fields = [...html.matchAll(/class="setup-field" data-panel="([^"]+)"/g)].map((m) => m[1]);
  const panels = JSON.parse(js.match(/const PANELS = (\[[^\]]*\]);/)[1].replace(/'/g, '"'));

  it('every tab has a panel showPanel will switch to', () => {
    expect(tabs.length).toBeGreaterThan(0);
    for (const t of tabs) expect(panels).toContain(t);
  });

  it('every tab has a field to show', () => {
    for (const t of tabs) expect(fields).toContain(t);
  });
});
