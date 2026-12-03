// Roster roster HC is optional; the pile plan must still work without it.
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const zone = await browser.newPage();
    await zone.addInitScript(() => {
      const NativeDate = Date;
      const now = NativeDate.parse('2026-10-05T15:00:00.000Z');
      class FixedDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      }
      window.Date = FixedDate;
      const values = new Map();
      window.__gmValues = values;
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_registerMenuCommand = () => {};
    });
    await zone.route('https://roster.example.net/**', route => {
      const path = new URL(route.request().url()).pathname;
      const sections = path.endsWith('/ib/rpnd/') ? `
        <div class="section-header"><h3 class="section-name">PROBLEM-SOLVE</h3>
          <div class="section-stats"><span class="section-staffed">3</span>/<span class="section-planned">4</span></div></div>
        <div class="section-header"><h3 class="section-name">JP</h3>
          <div class="section-stats"><span class="section-staffed">2</span>/<span class="section-planned">3</span></div></div>` :
        path.endsWith('/ib/iq/') ? `
        <div class="section-header"><h3 class="section-name">Amnesty</h3>
          <div class="section-stats"><span class="section-staffed">0</span>/<span class="section-planned">1</span></div></div>` : `
        <h1>Roster SITE1 IB IBD</h1>
        <div class="section-header"><h3 class="section-name">PROBLEM-SOLVE</h3>
          <div class="section-stats"><span class="section-staffed">2</span>/<span class="section-planned">4</span></div></div>`;
      return route.fulfill({ status: 200, contentType: 'text/html',
        body: `<html><body>${sections}<div class="associate">Private associate name</div></body></html>` });
    });
    await zone.goto('https://roster.example.net/roster/site1/ib/ibd/');
    await zone.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await zone.waitForFunction(() => window.__gmValues.has('bydaytm-roster-ps-site1-ib-ibd'), null, { timeout: 4000 });
    const captured = JSON.parse(await zone.evaluate(() => window.__gmValues.get('bydaytm-roster-ps-site1-ib-ibd')));
    assert.equal(captured.staffed, 2);
    assert.equal(captured.planned, 4);
    assert.equal(captured.area, 'Inbound Dock');
    assert.doesNotMatch(JSON.stringify(captured), /Private associate name/,
      'the bridge saves aggregate HC only');
    assert.equal(await zone.locator('#pspiles-host').count(), 0,
      'Roster capture does not mount the Count Portal panel');
    await zone.goto('https://roster.example.net/roster/site1/ib/rpnd/');
    await zone.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await zone.waitForFunction(() => window.__gmValues.has('bydaytm-roster-ps-site1-ib-rpnd-jp'), null, { timeout: 4000 });
    const jackpot = JSON.parse(await zone.evaluate(() => window.__gmValues.get('bydaytm-roster-ps-site1-ib-rpnd-jp')));
    assert.equal(jackpot.area, 'Jackpot');
    assert.equal(jackpot.staffed, 2, 'Jackpot uses the JP role on the RPND roster');
    await zone.goto('https://roster.example.net/roster/site1/ib/iq/');
    await zone.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await zone.waitForFunction(() => window.__gmValues.has('bydaytm-roster-ps-site1-ib-iq-amnesty'), null, { timeout: 4000 });
    const amnesty = JSON.parse(await zone.evaluate(() => window.__gmValues.get('bydaytm-roster-ps-site1-ib-iq-amnesty')));
    assert.equal(amnesty.area, 'RME Amnesty');
    assert.equal(amnesty.staffed, 0, 'Amnesty uses the IQ Amnesty role');
    await zone.close();

    const page = await browser.newPage();
    await page.addInitScript(() => {
      const NativeDate = Date;
      const now = NativeDate.parse('2026-10-05T15:00:00.000Z');
      class FixedDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      }
      window.Date = FixedDate;
      const values = new Map([
        ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'true'],
        ['bydaytm-ops-collapsed', 'false'],
        ['bydaytm-piles-2026-10-05~FHD', JSON.stringify({ config: { counts: 4 }, areas: {
          'Inbound Dock': { '1': 1000, '4': 1000 }, EOL: { '1': 1000, '4': 1000 },
          Jackpot: { '1': 1000, '4': 1000 }, 'RME Amnesty': { '1': 1000, '4': 1000 }
        } })],
        ['bydaytm-roster-ps-site1-ib-ibd', JSON.stringify({ area: 'Inbound Dock', staffed: 0,
          planned: 4, capturedAt: now, date: '2026-10-05', code: 'FHD' })],
        ['bydaytm-roster-ps-site1-ob-obd', JSON.stringify({ area: 'EOL', staffed: 2,
          planned: 2, capturedAt: now, date: '2026-10-05', code: 'FHD' })],
        ['bydaytm-roster-ps-site1-ib-rpnd-jp', JSON.stringify({ area: 'Jackpot', staffed: 2,
          planned: 3, capturedAt: now, date: '2026-10-05', code: 'FHD' })],
        ['bydaytm-roster-ps-site1-ib-iq-amnesty', JSON.stringify({ area: 'RME Amnesty', staffed: 0,
          planned: 1, capturedAt: now, date: '2026-10-05', code: 'FHD' })]
      ]);
      window.__gmValues = values;
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
    });
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
    }));
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await page.waitForLoadState('networkidle');
    const host = page.locator('#pspiles-host');
    await host.locator('#opsTarget').fill('3000');
    await host.locator('#opsTiming').selectOption('now');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('.ops-staff').innerText(), /4 PS[\s\S]*Deploy to 4 areas[\s\S]*2 PS if rotated/i,
      'the headline sums concurrent area posts and keeps rotation separate');
    assert.match(await host.locator('.ops-focus-row[data-area="Inbound Dock"]').innerText(), /Roster: 0 staffed[\s\S]*Add 1 PS/i);
    assert.match(await host.locator('.ops-focus-row[data-area="EOL"]').innerText(), /Roster: 2 staffed[\s\S]*Reassign 1 PS/i);
    assert.match(await host.locator('.ops-focus-row[data-area="Jackpot"]').innerText(), /Roster JP: 2 staffed[\s\S]*Reassign 1 PS/i);
    assert.match(await host.locator('.ops-focus-row[data-area="RME Amnesty"]').innerText(), /Roster Amnesty: 0 staffed[\s\S]*Add 1 PS/i);
    await host.locator('#opsSuggestions').screenshot({ path: screenshot('1.13.07', 'Roster-Staffing') });
    await page.evaluate(() => {
      window.__gmValues.delete('bydaytm-roster-ps-site1-ib-ibd');
      window.__gmValues.delete('bydaytm-roster-ps-site1-ob-obd');
      window.__gmValues.delete('bydaytm-roster-ps-site1-ib-rpnd-jp');
      window.__gmValues.delete('bydaytm-roster-ps-site1-ib-iq-amnesty');
    });
    await host.locator('#applyOpsTarget').click();
    assert.equal(await host.locator('#opsSuggestions .ops-focus-row[data-area]').count(), 4,
      'both pile recommendations remain without Roster');
    assert.doesNotMatch(await host.locator('#opsSuggestions').innerText(), /Roster: \d+ staffed/i,
      'missing roster data does not create a current HC claim');
    await page.evaluate(now => window.__gmValues.set('bydaytm-roster-ps-site1-ib-ibd',
      JSON.stringify({ area: 'Inbound Dock', staffed: 8, planned: 8,
        capturedAt: now - 16 * 60000, date: '2026-10-05', code: 'FHD' })), Date.parse('2026-10-05T15:00:00.000Z'));
    await host.locator('#applyOpsTarget').click();
    assert.doesNotMatch(await host.locator('.ops-focus-row[data-area="Inbound Dock"]').innerText(), /Roster: 8 staffed/i,
      'a stale roster count is not treated as current staffing');
    await page.close();
  } finally { await browser.close(); }
  console.log('Roster optional staffing checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
