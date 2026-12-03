const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const source = fs.readFileSync(SCRIPT, 'utf8');
const build = source.match(/@version\s+(\S+)/)[1];

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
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
        'Transfer Out Dock': { '1': 400, '2': 600 },
        EOL: { '1': 350, '2': 300 },
        'Inbound Dock': { '1': 250, '2': 250 },
        Sort: { '1': 150, '2': 150 },
        'RME Amnesty': { '1': 125, '2': 125 },
        Jackpot: { '1': 100 },
        RPND: { '1': 75, '2': 75 }
      } };
      const rows = {
        '1': { ts: '2026-10-13T12:00:00Z', detailVersion: 2, rows: [
          { area: 'Jackpot', location: 'Jackpot', total: 100, rawTotal: 100, adjusted: 100, psHc: 1 },
          { area: 'Transfer Out', location: 'East Fluid Load', carts: 0, pallets: 2,
            totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 225,
            adjusted: 225, total: 225, psHc: 1 },
          { area: 'Transfer Out', location: 'West Fluid Load', carts: 2, pallets: 0,
            totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 100,
            adjusted: 100, total: 100, psHc: 0 },
          { area: 'Transfer Out', location: 'South Fluid Load', carts: 1, pallets: 0,
            totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 75,
            adjusted: 75, total: 75, psHc: 0 },
          { area: 'Transfer Out', location: 'Center Fluid Load', carts: 1, pallets: 0,
            totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 50,
            adjusted: 50, total: 50, psHc: 0 },
          { area: 'Transfer Out', location: 'West Manual Palletize', carts: 2,
            rawTotal: 350, adjusted: 350, total: 350, psHc: 0 },
          { area: 'RME Amnesty', location: 'Amnesty Cage', rawTotal: 125,
            adjusted: 125, total: 125, psHc: 0 },
          { area: 'Inbound Dock', location: 'Inbound Dock', rawTotal: 250,
            adjusted: 250, total: 250, psHc: 0 }
        ] },
        '2': { ts: '2026-10-13T14:30:00Z', detailVersion: 2, rows: [
        { area: 'Transfer Out', location: 'East Fluid Load', carts: 1, pallets: 3,
          totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 500,
          adjusted: 500, total: 500, psHc: 1 },
        { area: 'Transfer Out', location: 'West Fluid Load', carts: 1, pallets: 0,
          totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 75,
          adjusted: 75, total: 75, psHc: 0 },
        { area: 'Transfer Out', location: 'North Fluid Load', carts: 1, pallets: 0,
          totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 25,
          adjusted: 25, total: 25, psHc: 0 },
        { area: 'Transfer Out', location: 'Center Fluid Load', carts: 1, pallets: 0,
          totes: 0, cases: 0, packages: 0, cages: 0, units: 0, rawTotal: 50,
          adjusted: 50, total: 50, psHc: 0 },
        { area: 'Transfer Out', location: 'West Manual Palletize', carts: 2, pallets: 0,
          rawTotal: 300, adjusted: 300, total: 300, psHc: 0 },
        { area: 'RME Amnesty', location: 'Amnesty Cage', rawTotal: 125,
          adjusted: 125, total: 125, psHc: 0 },
        { area: 'UIS', location: 'UIS Station 1', rawTotal: 150, adjusted: 150,
          total: 150, psHc: 0 },
        { area: 'Inbound Dock', location: 'East IB Dock', rawTotal: 250,
          adjusted: 250, total: 250, psHc: 0 }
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
    const compact = page.locator('#pspiles-host').locator('#compactOverview');
    const fluid = compact.getByRole('button', { name: /Transfer Out Dock/ });
    await fluid.waitFor();
    assert.equal(await fluid.getAttribute('aria-expanded'), 'false');
    await fluid.click();
    assert.equal(await fluid.getAttribute('aria-expanded'), 'true');
    const detail = compact.locator('.compact-area-detail');
    assert.match(await detail.innerText(), /Count 2/);
    const tableText = () => detail.locator('table').evaluate(table => ({
      head: [...table.tHead.rows[0].cells].map(cell => cell.textContent.trim()),
      body: [...table.tBodies[0].rows].map(row => [...row.cells].map(cell => cell.textContent.trim()))
    }));
    assert.deepEqual(await tableText(), {
      head: ['Physical Area', 'Physical Location', 'Carts', 'Pallets', 'Total', 'Adjusted Total'],
      body: [
        ['Transfer Out', 'East Fluid Load', '1', '3', '500', '500'],
        ['Transfer Out', 'West Fluid Load', '1', '0', '75', '75'],
        ['Transfer Out', 'North Fluid Load', '1', '0', '25', '25'],
        ['Transfer Out', 'South Fluid Load (not in current count)', '0', '0', '0', '0']
      ]
    }, 'selected area opens on only the locations and columns that changed');
    assert.match(await detail.innerText(), /4 of 5 locations changed/);
    assert.equal(await detail.locator('.compact-area-scroll').evaluate(el => el.scrollWidth <= el.clientWidth),
      true, 'the changes-only table fits the compact window without sideways scrolling');
    const cellDirections = await detail.locator('tbody tr').evaluateAll(rows => rows.map(row => ({
      location: row.cells[1].textContent.trim(),
      carts: row.cells[2].className,
      pallets: row.cells[3].className,
      total: row.cells[4].className,
      totalTitle: row.cells[4].title
    })));
    assert.deepEqual(cellDirections.map(row => [row.location, row.carts, row.pallets, row.total]), [
      ['East Fluid Load', 'move-up', 'move-up', 'move-up'],
      ['West Fluid Load', 'move-down', '', 'move-down'],
      ['North Fluid Load', 'move-up', '', 'move-up'],
      ['South Fluid Load (not in current count)', 'move-down', '', 'move-down']
    ], 'each changed source cell is red for growth and green for reduction');
    assert.match(cellDirections[0].totalTitle, /225.*500.*\+275/);
    assert.match(await detail.innerText(), /Compared with Count 1/);
    const tableColors = await detail.locator('.compact-area-table').evaluate(table => ({
      body: getComputedStyle(table.closest('.wrap')).color,
      header: getComputedStyle(table.tHead.rows[0].cells[0]).color,
      text: getComputedStyle(table.tBodies[0].rows[0].cells[0]).color
    }));
    assert.equal(tableColors.header, tableColors.body, 'dark theme keeps table headers readable');
    assert.equal(tableColors.text, tableColors.body, 'dark theme keeps source locations readable');
    assert.match(await detail.getByRole('link', { name: /Open original report/ }).getAttribute('href'),
      /audit_date=2026-10-13.*audit_number=2.*audit_shift=Days/);
    if (process.env.CAPTURE_COMPACT_DETAIL) {
      await compact.screenshot({ path: screenshot(build, 'Compact-Area-Changes') });
    }
    await detail.getByRole('button', { name: 'Show full table' }).click();
    assert.deepEqual((await tableText()).body, [
      ['Transfer Out', 'East Fluid Load', '0', '0', '0', '1', '0', '3', '0', '500', '1', '—', '500'],
      ['Transfer Out', 'West Fluid Load', '0', '0', '0', '1', '0', '0', '0', '75', '0', '—', '75'],
      ['Transfer Out', 'North Fluid Load', '0', '0', '0', '1', '0', '0', '0', '25', '0', '—', '25'],
      ['Transfer Out', 'Center Fluid Load', '0', '0', '0', '1', '0', '0', '0', '50', '0', '—', '50'],
      ['Transfer Out', 'South Fluid Load (not in current count)', '0', '0', '0', '0', '0', '0', '0', '0', '0', '—', '0']
    ], 'the full table still shows every physical location and source column');
    assert.equal(await detail.locator('tbody tr').nth(3).locator('.move-up, .move-down').count(), 0,
      'an unchanged location stays neutral in the full table');
    if (process.env.CAPTURE_COMPACT_DETAIL) {
      await compact.screenshot({ path: screenshot(build, 'Compact-Area-Detail') });
    }
    await detail.getByRole('button', { name: 'Show changes only' }).click();
    assert.equal((await tableText()).body.length, 4, 'the full table folds back to the changed locations');
    await compact.getByRole('button', { name: /EOL/ }).click();
    assert.match(await detail.innerText(), /West Manual Palletize/);
    assert.doesNotMatch(await detail.innerText(), /East Fluid Load/);
    assert.deepEqual((await tableText()).head, ['Physical Area', 'Physical Location', 'Total', 'Adjusted Total']);
    assert.equal(await detail.locator('tbody tr td:nth-child(3)').first().getAttribute('class'), 'move-down');
    await compact.getByRole('button', { name: /RME Amnesty/ }).click();
    assert.match(await detail.innerText(), /0 of 1 location changed/);
    assert.match(await detail.innerText(), /Nothing changed since Count 1/);
    assert.equal(await detail.locator('table').count(), 0, 'an area with no changes shows no table');
    await detail.getByRole('button', { name: 'Show full table' }).click();
    assert.match(await detail.locator('tbody').innerText(), /Amnesty Cage/,
      'the unchanged locations are still one click away');
    await compact.getByRole('button', { name: /Sort/ }).click();
    assert.match(await detail.innerText(), /UIS Station 1/);
    assert.match(await detail.innerText(), /No (comparable )?prior Count Portal location detail/);
    assert.deepEqual((await tableText()).head, ['Physical Area', 'Physical Location', 'Total', 'Adjusted Total'],
      'without a comparable count every location stays and only the empty columns are dropped');
    assert.equal(await detail.locator('.move-up, .move-down').count(), 0,
      'missing prior source detail leaves the current values neutral');
    await compact.getByRole('button', { name: /Inbound Dock/ }).click();
    assert.match(await detail.innerText(), /East IB Dock/);
    assert.match(await detail.innerText(), /No comparable prior Count Portal location detail/);
    assert.equal(await detail.locator('.move-up, .move-down').count(), 0,
      'an old area subtotal cannot be compared to current physical locations');
    await compact.getByRole('button', { name: /Jackpot/ }).click();
    assert.match(await detail.innerText(), /Count 1/);
    assert.match(await detail.locator('tbody').innerText(), /Jackpot/,
      'an area with only a source subtotal still opens its original report row');
    assert.match(await detail.getByRole('link', { name: /Open original report/ }).getAttribute('href'),
      /audit_number=1/);
    assert.equal(await detail.locator('.move-up, .move-down').count(), 0,
      'a first count has no previous values to compare');
    await compact.getByRole('button', { name: /RPND/ }).click();
    assert.match(await detail.innerText(), /No Count Portal location detail/);
    assert.equal(await detail.locator('table').count(), 0);
    assert.equal(await detail.evaluate(el => {
      const area = el.getBoundingClientRect();
      const list = el.parentElement.getBoundingClientRect();
      return area.bottom <= list.bottom + 1;
    }), true, 'opening a bottom area scrolls its detail into view');
    await compact.getByRole('button', { name: /RPND/ }).click();
    assert.equal(await detail.count(), 0, 'clicking the selected area closes its detail');
    assert.deepEqual(errors, []);
    console.log('Compact area detail browser workflow passed.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
