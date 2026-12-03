// Verify each operations work stream uses the right PS team and flexible work can be assigned.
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
    const page = await browser.newPage();
    await page.addInitScript(() => {
      const NativeDate = Date;
      const now = NativeDate.parse('2026-10-05T15:00:00.000Z');
      class FixedDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      }
      window.Date = FixedDate;
      const areas = {};
      for (const area of ['IBD', 'IB Dock', 'RPND', 'NPC', 'PPR',
        'Fluid', 'EOL', 'UIS', 'Mansort', 'Jackpot', 'ATAC', 'RME Amnesty']) {
        areas[area] = { '1': 1000, '4': 1000 };
      }
      const values = new Map([
        ['bydaytm-autopull', 'false'],
        ['bydaytm-panel-open', 'true'],
        ['bydaytm-ops-collapsed', 'false'],
        ['bydaytm-piles-2026-10-05~FHD', JSON.stringify({ config: { counts: 4 }, areas })]
      ]);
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
    await host.locator('#opsTarget').fill('5500');
    await host.locator('#opsTiming').selectOption('now');
    await host.locator('#applyOpsTarget').click();
    for (const area of ['IBD', 'IB Dock', 'RPND', 'NPC', 'PPR']) {
      assert.match(await host.locator(`.ops-focus-row[data-area="${area}"] .area-staff`).innerText(), /IB PS/,
        `${area} uses the IB rate`);
    }
    for (const area of ['Fluid', 'EOL', 'UIS', 'Mansort']) {
      assert.match(await host.locator(`.ops-focus-row[data-area="${area}"] .area-staff`).innerText(), /OB PS/,
        `${area} uses the OB rate`);
    }
    assert.match(await host.locator('.ops-focus-row[data-area="RME Amnesty"] .area-staff').innerText(), /IB PS/,
      'RME Amnesty defaults to the IB rate');
    await host.locator('#opsAreaGoals summary').click();
    assert.equal(await host.locator('.ops-area-role[data-area="RME Amnesty"]').inputValue(), 'IB');
    assert.equal(await host.locator('.ops-area-role[data-area="Jackpot"]').count(), 1);
    assert.equal(await host.locator('.ops-area-role[data-area="ATAC"]').count(), 1);
    await host.locator('.ops-area-role[data-area="ATAC"]').selectOption('IB');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('.ops-focus-row[data-area="ATAC"] .area-staff').innerText(), /IB PS/);
    await page.close();
  } finally { await browser.close(); }
  console.log('Operations role checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
