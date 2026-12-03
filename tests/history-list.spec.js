// A history pull asks count-portal which reports a past date has, and skips the ones that are not listed.
// Runs the shipped userscript; only the corporate report server and GM storage are simulated.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

async function verifyHistoryList(browser, source) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1600 } });
  const errors = [], reports = [], lists = [];
  let inFlight = 0, peak = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeDate = Date, now = NativeDate.parse('2026-01-03T03:00:00Z'); // Jan 2, 9 PM Central.
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    const sheet = areas => JSON.stringify({ config: { counts: 4 }, areas });
    const values = new Map([
      ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'false'],
      // Two day shifts saved with only their first count: the rest are gaps worth checking the list for.
      ['bydaytm-piles-2025-12-10~FHD', sheet({ 'Inbound Dock': { '1': 900 } })],
      ['bydaytm-piles-2025-12-11~FHD', sheet({ 'Inbound Dock': { '1': 900 } })]
    ]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
  });
  const report = `<html><body><table><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th></tr>
    <tr><td>Inbound Dock</td><td>IBDock-1</td><td>300</td></tr><tr><td>Sort</td><td>Sort-1</td><td>100</td></tr></table></body></html>`;
  // Rails escape_javascript output, as the date picker receives it. Dec 10 has Days #1-#2 and Nights #1-#4.
  const availableReports = date => {
    const html = [['Days', 2], ['Nights', 4]].map(([shift, count]) => Array.from({ length: count }, (_, i) =>
      `<a class="btn btn-success" href="/SITE1/icqa/piles/report?audit_date=${date}&amp;audit_number=${i + 1}&amp;audit_shift=${shift}&amp;locale=en">${shift}</a>\n`).join('')).join('');
    return `$('#available-reports').html("${html.replace(/<\//g, '<\\/').replace(/\n/g, '\\n').replace(/"/g, '\\"')}");\n`;
  };
  await page.route('https://count-portal.corp.example.com/**', async route => {
    const url = new URL(route.request().url()), date = url.searchParams.get('audit_date');
    if (url.pathname.endsWith('/available_reports')) {
      lists.push(date);
      // Dec 11's list cannot be read: the pull must fall back to asking for each report.
      return date === '2025-12-10'
        ? route.fulfill({ status: 200, contentType: 'text/javascript', body: availableReports(date) })
        : route.fulfill({ status: 500, body: 'error' });
    }
    if (!url.pathname.endsWith('/report')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>' });
    reports.push(date + '|' + url.searchParams.get('audit_shift') + '|' + url.searchParams.get('audit_number'));
    peak = Math.max(peak, ++inFlight);
    await new Promise(resolve => setTimeout(resolve, 20));
    inFlight--;
    return date === '2025-12-10' || date === '2025-12-11'
      ? route.fulfill({ status: 200, contentType: 'text/html', body: report })
      : route.fulfill({ status: 404, body: 'Report unavailable' });
  });
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  const host = page.locator('#pspiles-host');
  await host.locator('#pageTabs button[data-page="rank"]').click();
  await host.locator('#historyTools summary').click();
  await host.locator('#historyPreset').selectOption('selectedMonth');
  await host.locator('#historyMonth').fill('2025-12');
  reports.length = 0;
  await host.locator('#pullHistoryRange').click();
  await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
    .querySelector('#historyStatus').dataset.state === 'complete', null, { timeout: 60000 });

  const on = date => reports.filter(r => r.startsWith(date)).sort();
  // Opening the panel reads the current dates' lists too; only December belongs to this pull.
  assert.deepEqual(lists.filter(date => date.startsWith('2025-12')).sort(), ['2025-12-10', '2025-12-11'], 'the list is read only for dates with gaps in a saved shift');
  assert.deepEqual(on('2025-12-10'), ['Days|1', 'Days|2', 'Nights|1', 'Nights|2', 'Nights|3', 'Nights|4']
    .map(r => '2025-12-10|' + r), 'reports the site does not list are not requested');
  assert.equal(on('2025-12-11').length, 8, 'an unreadable list falls back to asking for every report');
  assert.equal(on('2025-12-09').length, 8, 'a date with nothing saved is read without the list');
  assert.equal(reports.length, 31 * 8 - 2, 'every other report in the month is requested exactly once');
  assert.ok(peak > 1 && peak <= 4, `reports are read a few at a time (peak ${peak})`);
  assert.match(await host.locator('#historyStatus').innerText(), /14 saved/, 'both dates are saved');
  const saved = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-piles-2025-12-10~FHD')));
  assert.equal(saved.areas['Inbound Dock']['1'], 900, 'a count already on the sheet is kept');
  assert.equal(saved.areas['Inbound Dock']['2'], 300, 'a listed count fills its gap');
  assert.equal(Object.hasOwn(saved.areas['Inbound Dock'], '3'), false, 'an unlisted count stays blank');
  assert.deepEqual(errors, []);
  await page.close();
}

module.exports = { verifyHistoryList };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    await verifyHistoryList(browser, fs.readFileSync(SCRIPT, 'utf8'));
    console.log('History report-list checks passed.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
