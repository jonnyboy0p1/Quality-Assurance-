// Runs the shipped userscript; only the corporate report server and GM storage are simulated.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');

async function verifyHistoryPull(browser, source) {
  const build = source.match(/@version\s+(\S+)/)[1];
  const page = await browser.newPage({ viewport: { width: 1200, height: 2200 } });
  const errors = [], requests = [];
  let mode = 'reports', hold = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeDate = Date, now = NativeDate.parse('2026-01-03T03:00:00Z'); // Jan 2, 9 PM Central.
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    const timeout = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 250 ? 0 : ms, ...args);
    const values = new Map([
      ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'false'], ['bydaytm-theme', '"dark"'],
      ['bydaytm-piles-2026-01-01~BHD', JSON.stringify({ config: { counts: 4 },
        areas: { 'Inbound Dock': { '1': 999 } } })]
    ]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
  });
  const report = n => `<html><body><table><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th></tr>
    <tr><td>Inbound Dock</td><td>IBDock-1</td><td>${n === '4' ? 200 : 500}</td></tr>
    <tr><td>Sort</td><td>Sort-1</td><td>100</td></tr></table></body></html>`;
  await page.route('https://count-portal.corp.example.com/**', async route => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith('/report')) return route.fulfill({ status: 200, contentType: 'text/html',
      body: '<html><body><a class="btn-success" href="/SITE1/icqa/piles/report?audit_date=2026-01-02&audit_number=1&audit_shift=Nights">Nights #1</a></body></html>' });
    requests.push({ date: url.searchParams.get('audit_date'), shift: url.searchParams.get('audit_shift'),
      n: url.searchParams.get('audit_number') });
    if (hold) await new Promise(resolve => setTimeout(resolve, 250));
    if (mode === 'redirect' && url.pathname.endsWith('/report')) return route.fulfill({ status: 302, headers: { location: '/login' } });
    if (mode === 'auth') return route.fulfill({ status: 200, contentType: 'text/html', body: '<form><input type="password"></form>' });
    if (mode === 'limit') return route.fulfill({ status: 429, body: 'Too many requests' });
    if (mode === 'blank') return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>No report</body></html>' });
    if (url.searchParams.get('audit_date') === '2026-01-01' || url.searchParams.get('audit_date') === '2026-01-02') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: report(url.searchParams.get('audit_number')) });
    }
    return route.fulfill({ status: 404, body: 'Report unavailable' });
  });
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  const host = page.locator('#pspiles-host');
  await host.locator('#pageTabs button[data-page="rank"]').click();
  await host.locator('#historyTools summary').click();
  assert.equal(await host.locator('#historyMonth').count(), 1, 'Rank provides a selectable historical month');
  assert.equal(await host.locator('#historyMonth').inputValue(), '2026-01', 'default month uses the Central calendar date');
  await host.locator('#historyPreset').selectOption('selectedMonth');
  await host.locator('#historyMonth').fill('2026-01');
  requests.length = 0;
  await host.locator('#pullHistoryRange').click();
  await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
    .querySelector('#historyStatus').dataset.state === 'complete', { timeout: 30000 });
  assert.equal(requests.every(r => r.date >= '2026-01-01' && r.date <= '2026-01-02'), true,
    'current-month pull never queries future dates');
  assert.equal(requests.some(r => r.date === '2026-01-01' && r.shift === 'Days' && r.n === '4'), true);
  assert.equal(requests.some(r => r.date === '2026-01-01' && r.shift === 'Nights' && r.n === '4'), true,
    'both day and night shifts include the fourth EOS count');
  assert.equal(requests.some(r => r.date === '2026-01-02' && r.n === '4'), false,
    'unfinished current operational-date reports are not treated as EOS');
  const sheets = await page.evaluate(() => Array.from(window.__gmValues.entries())
    .filter(([key]) => key.startsWith('bydaytm-piles-')).map(([key, value]) => ({ key, data: JSON.parse(value) })));
  const manual = sheets.find(s => s.key === 'bydaytm-piles-2026-01-01~BHD').data;
  assert.equal(manual.areas['Inbound Dock']['1'], 999, 'import preserves manual counts and saved crew ownership');
  assert.equal(manual.areas['Inbound Dock']['4'], 200, 'import fills the missing actual EOS');
  assert.equal(Object.hasOwn(manual.areas, 'Jackpot'), false,
    'an area absent from a historical report is unknown, not an invented zero');
  assert.equal(manual.config.counts, 4);
  assert.equal(await host.locator('#standingsWeek').inputValue(), 'month',
    'a month pull displays that month rather than an unrelated current week');
  assert.equal(await host.locator('#standingsDate').inputValue(), '2026-01-01');
  await host.locator('#historyMonth').blur();
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'History-Controls') });
  assert.equal(sheets.filter(s => s.key.includes('2026-01-01')).length, 2, 'imports one sheet per day/night, not duplicate crew sheets');
  await host.locator('#historyMonth').fill('2026-01');
  await host.locator('#historyPreset').selectOption('months4');
  requests.length = 0;
  await host.locator('#pullHistoryRange').click();
  await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
    .querySelector('#historyStatus').dataset.state === 'complete', { timeout: 60000 });
  assert.equal(requests.some(r => r.date === '2025-10-01'), true, 'four months crosses the year boundary correctly');
  assert.equal(requests.every(r => r.date >= '2025-10-01' && r.date <= '2026-01-02'), true);
  assert.equal(requests.some(r => r.date === '2026-01-01'), false, 'already imported counts are reused on repeat pulls');
  assert.match(await host.locator('#historyStatus').innerText(), /unavailable/i);
  await host.locator('#historyPreset').selectOption('selectedMonth');
  await host.locator('#historyMonth').fill('2024-02');
  requests.length = 0;
  await host.locator('#pullHistoryRange').click();
  await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
    .querySelector('#historyStatus').dataset.state === 'complete', { timeout: 30000 });
  assert.equal(requests.length, 232, 'leap February has 29 days times two shifts times four counts');
  assert.equal(requests.some(r => r.date === '2024-02-29'), true);
  assert.equal(requests.some(r => r.date === '2024-03-01'), false);
  await host.locator('#historyMonth').fill('2026-02');
  requests.length = 0;
  await host.locator('#pullHistoryRange').click();
  assert.equal(requests.length, 0, 'future months do not trigger a historical scan');
  assert.match(await host.locator('#historyStatus').innerText(), /not started|future/i);
  await host.locator('#historyMonth').fill('2025-11');
  mode = 'blank';
  requests.length = 0;
  await host.locator('#pullHistoryRange').click();
  await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
    .querySelector('#historyStatus').dataset.state === 'complete', null, { timeout: 30000 });
  assert.equal(await page.evaluate(() => Array.from(window.__gmValues.keys()).some(key => key.includes('piles-2025-11'))), false,
    'empty HTTP-200 reports do not create zero-valued history');
  for (const failure of ['auth', 'limit', 'redirect']) {
    mode = failure;
    requests.length = 0;
    await host.locator('#pullHistoryRange').click();
    await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
      .querySelector('#historyStatus').dataset.state === 'error');
    assert.equal(requests.length, 1, 'authentication/rate limiting stops the scan immediately');
    assert.match(await host.locator('#historyStatus').innerText(), failure === 'limit' ? /rate.limit/i : /sign.in/i);
  }
  mode = 'blank'; hold = true;
  await host.locator('#pullHistoryRange').click();
  assert.equal(await host.locator('#historyPreset').isEnabled(), false,
    'the checked range cannot be changed sso through a pull');
  assert.equal(await host.locator('#pullStandingsWeek').isEnabled(), false,
    'primary pull actions cannot launch a second history job');
  assert.equal(await host.locator('#standingsMonth').isEnabled(), false,
    'the main month cannot change sso through a history pull');
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'History-Pull') });
  await host.locator('#cancelHistory').click();
  await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
    .querySelector('#historyStatus').dataset.state === 'cancelled');
  assert.equal(await host.locator('#pullHistoryRange').isEnabled(), true);
  assert.equal(await host.locator('#historyPreset').isEnabled(), true, 'Cancel unlocks the range controls');
  assert.equal(await host.locator('#standingsMonth').isEnabled(), true, 'Cancel also unlocks the primary month control');
  assert.equal(await page.evaluate(() => Array.from(window.__gmValues.keys()).some(key => key.includes('piles-2025-11'))), false,
    'blank/cancelled reports do not create zero-valued historical sheets');
  assert.deepEqual(errors, []);
  await page.close();
}

module.exports = { verifyHistoryPull };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    await verifyHistoryPull(browser, fs.readFileSync(SCRIPT, 'utf8'));
    console.log('Historical month import checks passed.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
