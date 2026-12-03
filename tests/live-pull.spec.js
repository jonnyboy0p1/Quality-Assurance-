// Opening the panel reads the open sheet and its neighbours together, and the recurring
// background check re-reads only what can have changed.
// Runs the shipped userscript; only the corporate report server and GM storage are simulated.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

async function verifyLivePull(browser, source) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1600 } });
  const errors = [];
  let landings = 0, reports = [], inFlight = 0, peak = 0, completed = 3;
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeDate = Date, now = NativeDate.parse('2026-01-03T03:00:00Z'); // Jan 2, 9 PM Central: Nights.
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    // Keep the two-minute background check in hand so the test can run it on demand.
    const interval = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => {
      if (ms === 120000) { window.__poll = fn; return 0; }
      return interval(fn, ms, ...args);
    };
    const values = new Map([['bydaytm-autopull', 'true'], ['bydaytm-panel-open', 'true']]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
  });
  const link = (shift, n, done) => `<a class="btn ${done ? 'btn-success' : 'btn-danger'}" ` +
    `href="/SITE1/icqa/piles/report?audit_date=2026-01-02&audit_number=${n}&audit_shift=${shift}">${shift} #${n}</a>`;
  const report = (shift, n) => `<html><body>Audit Is Complete<table><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th></tr>
    <tr><td>Inbound Dock</td><td>IBDock-1</td><td>${(shift === 'Days' ? 1000 : 2000) + n * 75}</td></tr>
    <tr><td>RPND</td><td>RPND-1</td><td>150</td></tr></table></body></html>`;
  await page.route('https://count-portal.corp.example.com/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/available_reports')) return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
    if (!url.pathname.endsWith('/report')) {
      if (url.searchParams.get('locale') === 'en') landings++;
      // Days finished all four counts; Nights has `completed` green and the next one still red.
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>' +
        [1, 2, 3, 4].map(n => link('Days', n, true)).join('') +
        [1, 2, 3, 4].filter(n => n <= completed + 1).map(n => link('Nights', n, n <= completed)).join('') + '</body></html>' });
    }
    const shift = url.searchParams.get('audit_shift'), n = Number(url.searchParams.get('audit_number'));
    reports.push(shift + '|' + n);
    peak = Math.max(peak, ++inFlight);
    await new Promise(resolve => setTimeout(resolve, 40));
    inFlight--;
    return route.fulfill({ status: 200, contentType: 'text/html', body: report(shift, n) });
  });
  const hint = () => page.evaluate(() => document.querySelector('#pspiles-host').shadowRoot.querySelector('#pullHint').textContent);
  // Waits until the script has stopped asking for reports.
  const quiet = async () => {
    let seen = -1;
    while (seen !== reports.length || inFlight) { seen = reports.length; await page.waitForTimeout(150); }
  };

  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  const host = page.locator('#pspiles-host');
  await host.locator('#livePull').waitFor();
  // Clicking while the opening read is still in flight must not be swallowed.
  await host.locator('#livePull').click();
  await page.waitForFunction(() => {
    const state = document.querySelector('#pspiles-host').shadowRoot.querySelector('#livePull').dataset.state;
    return state === 'ok' || state === 'warn';
  }, null, { timeout: 15000 });
  assert.equal(await host.locator('#livePull').getAttribute('data-state'), 'ok', 'a live pull clicked mid-read still completes');
  await quiet();
  assert.ok(peak > 1, `reports are read together, not one at a time (peak ${peak})`);
  const sheet = () => page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-piles-2026-01-02~BHN')));
  const open = await sheet();
  assert.deepEqual(['1', '2', '3'].map(slot => open.areas['Inbound Dock'][slot]), [2075, 2150, 2225], 'every finished count lands in its own column');
  const days = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-piles-2026-01-02~BHD')));
  assert.equal(days.areas['Inbound Dock']['4'], 1300, 'the shift before is read alongside');

  // A fresh open: one Reporting screen serves the open sheet and both neighbours.
  await page.reload();
  landings = 0; reports = []; peak = 0;
  await page.addScriptTag({ content: source });
  await host.locator('#livePull').waitFor();
  await quiet();
  assert.equal(landings, 1, 'the open sheet and its neighbours share one Reporting screen read');
  assert.deepEqual(reports.slice().sort(), ['Days|1', 'Days|2', 'Days|3', 'Days|4', 'Nights|1', 'Nights|2', 'Nights|3'],
    'opening reads each finished count once');

  // Background check with nothing new: only the newest finished count is read again.
  landings = 0; reports = [];
  await page.evaluate(() => window.__poll());
  await quiet();
  assert.equal(landings, 1);
  assert.deepEqual(reports, ['Nights|3'], 'saved finished counts are not downloaded again every two minutes');

  // A count finishes: the check picks it up, and still skips the older ones.
  completed = 4; landings = 0; reports = [];
  await page.evaluate(() => window.__poll());
  await quiet();
  assert.deepEqual(reports, ['Nights|4'], 'a newly finished count is read on the next check');
  assert.equal((await sheet()).areas['Inbound Dock']['4'], 2300);
  assert.match(await hint(), /Pulled/, 'the panel reports the new count');

  // A manual pull always reads everything on the site, finished or not.
  reports = [];
  await host.locator('#livePull').click();
  await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
    .querySelector('#livePull').dataset.state === 'ok', null, { timeout: 15000 });
  assert.deepEqual(reports.slice().sort(), ['Nights|1', 'Nights|2', 'Nights|3', 'Nights|4'], 'Pull live re-reads every count');
  assert.deepEqual(errors, []);
  await page.close();
}

module.exports = { verifyLivePull };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    await verifyLivePull(browser, fs.readFileSync(SCRIPT, 'utf8'));
    console.log('Live pull and background check passed.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
