const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

async function main() {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const BaseDate = Date;
      const now = BaseDate.parse('2026-10-05T15:00:00Z');
      class FixedDate extends BaseDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      }
      window.Date = FixedDate;
      const values = new Map([['bydaytm-autopull', JSON.stringify(false)]]);
      window.__gmValues = values;
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => [...values.keys()];
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
      window.confirm = () => true;
    });
    const outgoing = { 'Fluid Load': 375, 'Inbound Dock': 3225, Jackpot: 2100,
      'RME Amnesty Pallets': 300, RPND: 3450, Sort: 825, 'Transfer Out Dock': 825 };
    const incoming = { Fluid: 500, 'IB Dock': 4350, JP: 2100,
      Amnesty: 450, RPND: 3525, Sort: 1745, 'TO Dock': 1425 };
    const report = (counts, time) => `<html><body><p>Audit completed at ${time}</p>
      <table><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th><th>Adjusted Total</th></tr>
      ${Object.entries(counts).map(([area, value]) => `<tr><td>${area}</td><td>${area}</td><td>${value + 10}</td><td>${value}</td></tr>`).join('')}
      </table></body></html>`;
    await page.route('https://count-portal.corp.example.com/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/icqa/piles/report')) {
        const date = url.searchParams.get('audit_date'), shift = url.searchParams.get('audit_shift');
        const number = url.searchParams.get('audit_number');
        if (date === '2026-10-04' && shift === 'Nights' && number === '4') return route.fulfill({
          status: 200, contentType: 'text/html', body: report(outgoing, '05:26') });
        if (date === '2026-10-05' && shift === 'Days' && number === '1') return route.fulfill({
          status: 200, contentType: 'text/html', body: report(incoming, '09:31') });
        return route.fulfill({ status: 404, body: 'Unavailable' });
      }
      if (url.searchParams.get('locale') === 'en') {
        const href = `${url.origin}${url.pathname}/report?audit_date=2026-10-05&audit_number=1&audit_shift=Days`;
        return route.fulfill({ status: 200, contentType: 'text/html',
          body: `<html><body><a class="btn btn-success" href="${href}">Days #1</a></body></html>` });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>' });
    });
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    try {
      await page.waitForFunction(() => {
        const value = window.__gmValues.get('bydaytm-integrity-handoff-2026-10-04~FHN');
        return value && JSON.parse(value).rawVariance === 2995;
      });
    } catch (error) {
      console.error(await page.evaluate(() => [...window.__gmValues.entries()]
        .filter(([key]) => key.includes('integrity-audit-'))
        .map(([key, value]) => ({ key, latest: JSON.parse(value).revisions.at(-1) }))));
      throw error;
    }
    const result = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-integrity-handoff-2026-10-04~FHN')));
    assert.equal(result.outgoingAuditId, '2026-10-04~FHN~4');
    assert.equal(result.incomingAuditId, '2026-10-05~FHD~1');
    assert.equal(result.outgoingTimestamp, '2026-10-05T10:26:00.000Z');
    assert.equal(result.incomingTimestamp, '2026-10-05T14:31:00.000Z');
    assert.equal(result.rawVariance, 2995);
    assert.equal(result.elapsedMinutes, 245);
    assert.equal(result.reconciliationStatus, 'CRITICAL');
    const host = page.locator('#pspiles-host');
    await host.locator('#countsCollapse').click();
    const downloadPromise = page.waitForEvent('download');
    await host.locator('#exportAll').click();
    const download = await downloadPromise;
    const backup = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    assert.ok(backup.integrityAudits.length >= 2, 'full backup includes immutable audit records');
    assert.ok(backup.integrityHandoffs.some(record => record.handoffId === '2026-10-04~FHN'),
      'full backup includes permanent handoff records');
    assert.deepEqual(errors, []);
    console.log('Source report capture and timestamp-selected handoff passed.');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
