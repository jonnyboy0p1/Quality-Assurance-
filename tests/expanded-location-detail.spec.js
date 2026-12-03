const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const source = fs.readFileSync(SCRIPT, 'utf8');
const build = source.match(/@version\s+(\S+)/)[1];

// Expanded counts: an area row opens its physical locations across every count,
// biggest piles first, and stays open when switching between compact and expanded.
async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const NativeDate = Date;
      const now = NativeDate.parse('2026-10-13T15:00:00Z');
      class FixedDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      }
      window.Date = FixedDate;
      const sheet = { config: { counts: 2 }, areas: {
        'Inbound Dock': { '1': 1200, '2': 2025 },
        Sort: { '1': 150, '2': 150 }
      } };
      const loc = (area, location, carts, pallets, total) => ({
        area, location, carts, pallets, totes: 0, cases: 0, packages: 0, cages: 0, units: 0,
        rawTotal: total, adjusted: total, total, psHc: 0
      });
      const rows = {
        '1': { ts: '2026-10-13T12:00:00Z', detailVersion: 2, hasContainerCounts: true, rows: [
          loc('Inbound Dock', 'East IB Dock', 0, 2, 300),
          loc('Inbound Dock', 'West IB Dock', 0, 3, 450),
          loc('Inbound Dock', 'Middle IB Dock', 1, 0, 75),
          loc('Inbound Dock', 'Prep Pallet Receive', 0, 0, 0),
          loc('NPC', 'NPC Garage', 3, 1, 375),
          loc('NPC', 'West Mancheck', 0, 0, 0)
        ] },
        '2': { ts: '2026-10-13T14:30:00Z', detailVersion: 2, hasContainerCounts: true, rows: [
          loc('Inbound Dock', 'East IB Dock', 0, 4, 600),
          loc('Inbound Dock', 'West IB Dock', 0, 3, 450),
          loc('Inbound Dock', 'Middle IB Dock', 0, 0, 0),
          loc('Inbound Dock', 'Prep Pallet Receive', 0, 0, 0),
          loc('NPC', 'NPC Garage', 7, 3, 975),
          loc('NPC', 'West Mancheck', 0, 0, 0)
        ] }
      };
      const values = new Map([
        ['bydaytm-autopull', JSON.stringify(false)],
        ['bydaytm-panel-open', JSON.stringify(true)],
        ['bydaytm-theme', JSON.stringify('dark')],
        ['bydaytm-counts-collapsed', JSON.stringify(true)],
        ['bydaytm-piles-2026-10-13~FHD', JSON.stringify(sheet)],
        ['bydaytm-locrows-2026-10-13~FHD', JSON.stringify(rows)]
      ]);
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => [...values.keys()];
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
      window.confirm = () => true;
    });
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
    }));
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: source });
    const app = page.locator('#pspiles-host');
    const compact = app.locator('#compactOverview');
    const table = app.locator('#dayTable');

    // Open Inbound Dock in the compact list, then expand: it is already open in the full table.
    await compact.getByRole('button', { name: /Inbound Dock/ }).click();
    await app.locator('#countsCollapse').click();
    const areaButton = table.locator('.area-open[data-area="Inbound Dock"]');
    await areaButton.waitFor();
    assert.equal(await areaButton.getAttribute('aria-expanded'), 'true',
      'the area opened in the compact view opens in the expanded view');
    assert.equal(await table.locator('.area-open[data-area="Sort"]').count(), 0,
      'an area with no Count Portal location detail is plain text');

    const detail = table.locator('tr.loc-detail-row');
    assert.equal(await detail.count(), 1);
    assert.equal(await detail.evaluate(row => row.previousElementSibling.getAttribute('data-area')),
      'Inbound Dock', 'the breakdown sits right under its area row');
    const readTable = () => detail.locator('table.loc-table').evaluate(t => ({
      head: [...t.tHead.rows[0].cells].map(cell => cell.textContent.trim()),
      body: [...t.tBodies[0].rows].map(row => [...row.cells].map(cell => {
        const value = cell.querySelector('.lv');
        return value ? value.textContent.trim() : cell.firstChild.textContent.trim();
      }))
    }));
    assert.deepEqual(await readTable(), {
      head: ['Physical Area', 'Physical Location', 'SOS', '2nd', 'Net', 'Share'],
      body: [
        ['NPC', 'NPC Garage', '375', '975', '+600', '48%'],
        ['Inbound Dock', 'East IB Dock', '300', '600', '+300', '30%'],
        ['Inbound Dock', 'West IB Dock', '450', '450', '0', '22%'],
        ['Inbound Dock', 'Middle IB Dock', '75', '0', '-75', '0%']
      ]
    }, 'locations run biggest piles first and empty ones are left out');
    const text = await detail.innerText();
    assert.match(text, /3 of 6 locations hold piles at 2nd/);
    assert.match(text, /Most piles: NPC Garage 975/);
    assert.match(text, /Grew most: NPC Garage \+600/);
    assert.equal(await detail.locator('tbody tr').first().locator('.loc-tag').count(), 2);

    const classes = await detail.locator('tbody tr').evaluateAll(rows => rows.map(row =>
      [...row.cells].slice(2, 5).map(cell => cell.className.replace('num', '').trim())));
    assert.deepEqual(classes, [
      ['', 'move-up', 'move-up'],
      ['', 'move-up', 'move-up'],
      ['', '', ''],
      ['', 'move-down', 'move-down']
    ], 'red where a location grew since the count before, green where it was cleared');
    const npc2nd = detail.locator('tbody tr').first().locator('td').nth(3);
    assert.equal(await npc2nd.locator('.ld').innerText(), '+600');
    assert.equal(await npc2nd.locator('.lc').innerText(), '3 Pallets · 7 Carts');
    assert.match(await detail.getByRole('link', { name: /Open 2nd report/ }).getAttribute('href'),
      /audit_date=2026-10-13.*audit_number=2/);
    assert.equal(await detail.locator('.loc-detail-scroll').evaluate(el => el.scrollWidth <= el.clientWidth),
      true, 'the breakdown fits without sideways scrolling');
    if (process.env.CAPTURE_EXPANDED_DETAIL) {
      await app.locator('#countsPage .tablewrap').screenshot({ path: screenshot(build, 'Expanded-Location-Detail') });
    }

    await detail.getByRole('button', { name: 'Show 2 empty locations' }).click();
    assert.equal((await readTable()).body.length, 6, 'empty locations are one click away');
    await detail.getByRole('button', { name: 'Hide empty locations' }).click();
    assert.equal((await readTable()).body.length, 4);

    // Closing in the expanded table closes the compact one too.
    await areaButton.click();
    assert.equal(await detail.count(), 0, 'clicking the open area closes its breakdown');
    await areaButton.click();
    assert.equal(await table.locator('tr.loc-detail-row').count(), 1);
    await app.locator('#countsCollapse').click();
    assert.equal(await compact.getByRole('button', { name: /Inbound Dock/ }).getAttribute('aria-expanded'), 'true',
      'the area opened in the expanded view is open in the compact view');
    assert.deepEqual(errors, []);
    console.log('Expanded location detail browser workflow passed.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
