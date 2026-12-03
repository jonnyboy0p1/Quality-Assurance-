// Report locations that share a PS post are planned together and placed on their known side.
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 1100 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.addInitScript(() => {
      const NativeDate = Date;
      const now = NativeDate.parse('2026-10-05T15:00:00.000Z');
      class FixedDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      }
      window.Date = FixedDate;
      const values = new Map([
        ['bydaytm-autopull', 'false'],
        ['bydaytm-panel-open', 'true'],
        ['bydaytm-counts-collapsed', 'true'],
        ['bydaytm-ops-collapsed', 'false'],
        ['bydaytm-piles-2026-10-05~FHD', JSON.stringify({
          config: { counts: 4 },
          // Saved up front: a background pull re-renders the planner and clears a typed target.
          opsPlan: { target: 4050, timing: 'now' },
          areas: {
            'Inbound Dock': { '1': 1000, '4': 1000 },
            Sort: { '1': 1700, '4': 1700 },
            EOL: { '1': 4400, '4': 4400 },
            'RME Amnesty': { '1': 1000, '4': 1000 }
          }
        })],
        ['bydaytm-locrows-2026-10-05~FHD', JSON.stringify({
          '4': { rows: [
            { area: 'UIS', location: 'UIS Station 14-26', total: 300, psHc: 1 },
            { area: 'UIS', location: 'UIS Station 1-13', total: 400, psHc: 1 },
            { area: 'UIS', location: 'UIS Station 27-35', total: 150, psHc: 0 },
            { area: 'UIS', location: 'UIS Station 36-43', total: 200, psHc: 0 },
            { area: 'Mansort', location: 'MS Lane H/I', total: 300, psHc: 0 },
            { area: 'Mansort', location: 'MS Lane D/E', total: 150, psHc: 0 },
            { area: 'Mansort', location: 'MS Lane F/G', total: 150, psHc: 0 },
            { area: 'Mansort', location: 'MS Lane J and RPND line 1', total: 50, psHc: 0 },
            { area: 'Mansort', location: 'MS Lane A/B', total: 0, psHc: 0 },
            { area: 'NPC', location: 'NPC Garage', total: 400, psHc: 0 },
            { area: 'NPC', location: 'NPC Line 2', total: 100, psHc: 0 },
            { area: 'Inbound Dock', location: 'Prep Pallet Receive', total: 300, psHc: 0 },
            { area: 'Inbound Dock', location: 'Middle IB Dock', total: 200, psHc: 0 },
            { area: 'Transfer Out', location: 'Pole K9', total: 1200, psHc: 0 },
            { area: 'Transfer Out', location: 'Robotic Work Cells', total: 2000, psHc: 0 },
            { area: 'Transfer Out', location: 'West Manual Palletize', total: 700, psHc: 0 },
            { area: 'Transfer Out', location: 'East Manual Palletize', total: 500, psHc: 0 }
          ] }
        })]
      ]);
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_setClipboard = text => { window.__copiedPlan = text; };
      window.GM_registerMenuCommand = () => {};
    });
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
    }));
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await page.waitForLoadState('networkidle');
    const host = page.locator('#pspiles-host');
    await host.locator('#opsSuggestions .ops-side-summary').waitFor();
    assert.equal(pageErrors.length, 0, pageErrors.join('\n'));

    await host.locator('#opsSuggestions .ops-side-details summary').click();
    const row = name => host.locator('#opsSuggestions .ops-location-group').filter({
      has: page.locator('strong', { hasText: name })
    });
    const west = await row('West').innerText(), east = await row('East').innerText();
    const mob = await row('MOB (Middle of Building)').innerText();
    const middle = await row('Middle IBD').innerText(), other = await row('Other locations').innerText();
    assert.match(west, /West Robots \/ EOL \(Pole K9\)/, 'Pole K9 is planned on the West side');
    assert.match(west, /West Manual Palletize/, 'named West locations stay on the West side');
    assert.match(east, /East EOL \(Robotic Work Cells\)/, 'Robotic Work Cells is planned on the East side');
    assert.match(east, /East Manual Palletize/, 'named East locations stay on the East side');
    assert.match(east, /East IBD \(Prep Pallet Receive\) · 1 IB PS/, 'Prep Pallet Receive is planned as East IBD');
    assert.match(mob, /Sort \(MS Lane D\/E, MS Lane F\/G, MS Lane H\/I, MS Lane J and RPND line 1\) · 1 OB PS/,
      'the MS lanes are one Sort post and lanes without piles are not listed');
    assert.match(mob, /UIS 5# \(UIS Station 1-13, UIS Station 14-26\) · 1 OB PS[^\n]*2 reported · Reassign 1 PS/,
      'UIS Stations 1-26 are one UIS 5# post with their reported PS added together');
    assert.match(mob, /UIS 20# \(UIS Station 27-35\)/, 'UIS Stations 27-35 are UIS 20#');
    assert.match(mob, /UIS ATR \(UIS Station 36-43\)/, 'UIS Stations 36-43 are UIS ATR');
    assert.equal(await row('MOB (Middle of Building)').locator('.ops-location-detail').count(), 4,
      'every lane and station rolls up into its middle-of-building post');
    assert.match(middle, /NPC Garage · 1 IB PS/, 'NPC Garage is in Middle IBD');
    assert.match(middle, /Middle IB Dock · 1 IB PS/, 'Middle IB Dock is in Middle IBD');
    assert.equal(await row('Middle IBD').locator('.ops-location-detail').count(), 2);
    assert.match(other, /Amnesty \(no location detail\)/, 'RME Amnesty is labeled Amnesty');
    assert.match(other, /NPC Line 2/, 'locations with no known zone are listed as other locations');
    assert.doesNotMatch(await host.locator('#opsSuggestions .ops-side-summary').innerText(), /Unassigned/,
      'known posts are not described as unassigned');

    await host.locator('#copyOpsPlan').click();
    const copied = await page.evaluate(() => window.__copiedPlan);
    assert.match(copied, /- West:[\s\S]*West Robots \/ EOL \(Pole K9\)/, 'the copied plan uses the same posts');
    assert.match(copied, /- MOB \(Middle of Building\):[\s\S]*UIS 5# \(UIS Station 1-13, UIS Station 14-26\)/);
    assert.match(copied, /- Middle IBD:[\s\S]*NPC Garage/);
    await page.close();
  } finally { await browser.close(); }
  console.log('Operations post checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
