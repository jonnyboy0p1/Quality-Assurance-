// When each SOS/EOS count was done, from the photo stamps on the real count-portal report page.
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
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const BaseDate = Date;
      const now = BaseDate.parse('2026-10-06T02:30:00Z'); // 21:30 Central, FH Nights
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
      "RME Amnesty pallet's.": 300, RPND: 3450, Sort: 825, 'Transfer Out Dock': 825 };
    const incoming = { 'Fluid Load': 500, 'Inbound Dock': 4350, Jackpot: 2100,
      "RME Amnesty pallet's.": 450, RPND: 3525, Sort: 1745, 'Transfer Out Dock': 1425 };
    // Same shape as count-portal: photos carry data-title stamps, the header names who completed it.
    const report = (title, counts, owner, stamps) => {
      const sum = Object.values(counts).reduce((a, b) => a + b, 0);
      return `<html><body><h3>${title}</h3><h3>Piles Total: ${sum} Adjusted Total: ${sum}</h3>
        <h3>Audit Is Complete by ${owner}</h3>
        <table id="area-breakdown"><thead><tr><th>Area</th><th>Total</th><th>Adjusted Total</th></tr></thead><tbody>
        ${Object.entries(counts).map(([area, value]) => `<tr><td>${area}</td><td>${value}</td><td>${value}</td></tr>`).join('')}
        <tr><td colspan="3"><table class="sub-table"><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th><th>Adjusted Total</th></tr>
        ${Object.entries(counts).map(([area, value]) => `<tr><td>${area}</td><td>${area}</td><td>${value}</td><td>${value}</td></tr>`).join('')}
        </table></td></tr>
        </tbody></table>
        ${stamps.map((stamp, i) => `<img class="audit-report-img-zoom" alt="Piles Image" src="data:," data-toggle="tooltip" data-title="${stamp}" data-area="RPND">`).join('')}
        <button id="send-email" class="btn btn-info">Send Email</button></body></html>`;
    };
    await page.route('https://count-portal.corp.example.com/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/icqa/piles/report')) {
        const shift = url.searchParams.get('audit_shift'), number = url.searchParams.get('audit_number');
        requests.push(url.searchParams.get('audit_date') + '|' + shift + '|' + number);
        if (shift === 'Days' && number === '4') return route.fulfill({ status: 200, contentType: 'text/html',
          body: report('2026-10-05Days Audit #4', outgoing, 'adriaroo', ['2026-10-05 16:05:43', '2026-10-05 15:58:30', '2026-10-05 17:10:00']) });
        if (shift === 'Nights' && number === '1') return route.fulfill({ status: 200, contentType: 'text/html',
          body: report('2026-10-05Nights Audit #1', incoming, 'giriverd', ['2026-10-05 21:18:39', '2026-10-05 19:35:48']) });
        return route.fulfill({ status: 404, body: 'Unavailable' });
      }
      if (url.searchParams.get('locale') === 'en') {
        const links = [['Days', 4], ['Nights', 1]].map(([shift, number]) =>
          `<a class="btn btn-success" data-title="Audit Is Complete" href="${url.pathname}/report?audit_date=2026-10-05&audit_number=${number}&audit_shift=${shift}">${shift} #${number}</a>`).join('');
        return route.fulfill({ status: 200, contentType: 'text/html', body: `<html><body>${links}</body></html>` });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>' });
    });
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await page.waitForFunction(() => {
      const raw = window.__gmValues.get('bydaytm-integrity-handoff-2026-10-05~FHD');
      return raw && JSON.parse(raw).incomingTimestamp && JSON.parse(raw).outgoingTimestamp;
    }, { timeout: 15000 });

    const record = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-integrity-handoff-2026-10-05~FHD')));
    assert.equal(record.outgoingTimestamp, '2026-10-05T22:10:00.000Z', 'EOS done = last photo, 17:10 Central');
    assert.equal(record.incomingTimestamp, '2026-10-06T02:18:39.000Z', 'SOS done = last photo, 21:18:39 Central');
    assert.equal(Math.round(record.elapsedMinutes), 249);
    assert.doesNotMatch(record.issues.join(' '), /time unavailable/i, 'photo times order the audits');

    const sheetTimes = async code => page.evaluate(code => {
      const raw = window.__gmValues.get('bydaytm-piles-2026-10-05~' + code);
      return raw && JSON.parse(raw).countTimes;
    }, code);
    assert.deepEqual((await sheetTimes('FHD'))['4'], { start: '2026-10-05T20:58:30.000Z', end: '2026-10-05T22:10:00.000Z',
      photos: 3, by: 'adriaroo' });
    assert.equal((await sheetTimes('FHN'))['1'].by, 'giriverd');

    const host = page.locator('#pspiles-host');
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    await host.locator('#discrepancyDate').fill('2026-10-05');
    await host.locator('#discrepancyDate').dispatchEvent('change');
    const row = host.locator('.audit-item[data-record="2026-10-05~FHD>2026-10-05~FHN"]');
    assert.equal(await row.locator('.audit-times').innerText(), 'done 17:10 → 21:18', 'each handoff row shows when EOS and SOS were done');
    await row.locator('summary.audit-row').click();
    const sources = await row.locator('.discrepancy-audits').innerText();
    assert.match(sources, /FH Days EOS · 2026-10-05 ↗ counted 15:58–17:10 by adriaroo/);
    assert.match(sources, /FH Nights SOS · 2026-10-05 ↗ counted 19:35–21:18 by giriverd/);
    assert.match(sources, /does not record when the email was sent/);

    await host.locator('#pageTabs button[data-page="handoff"]').click();
    const handoff = await host.locator('#handoffTables').innerText();
    assert.match(handoff, /finished EOS at [\d,]+ \(counted 15:58–17:10 by adriaroo\)/);
    assert.match(handoff, /started SOS at [\d,]+ \(counted 19:35–21:18 by giriverd\)/);
    assert.match(handoff, /4h 9m apart/, 'the gap runs from EOS done to SOS done, not from pull times');

    await host.locator('#pageTabs button[data-page="integrity"]').click();
    assert.doesNotMatch(await host.locator('#integritySummary').innerText(), /does not show when an audit was completed/);

    // A saved SOS without times is read once more for them.
    requests.length = 0;
    await page.evaluate(() => {
      const raw = JSON.parse(window.__gmValues.get('bydaytm-piles-2026-10-05~FHN'));
      delete raw.countTimes;
      window.__gmValues.set('bydaytm-piles-2026-10-05~FHN', JSON.stringify(raw));
    });
    await host.locator('#integrityReviewPeriod').selectOption('day');
    await host.locator('#integrityReviewDate').fill('2026-10-05');
    await host.locator('#integrityPullPeriod').click();
    await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
      .querySelector('#integrityPullStatus').dataset.state === 'complete');
    assert.ok(requests.includes('2026-10-05|Nights|1'), 'untimed SOS is re-read for its times');
    assert.equal((await sheetTimes('FHN'))['1'].end, '2026-10-06T02:18:39.000Z');
    const audit = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-integrity-audit-2026-10-05~FHN~1')));
    assert.equal(audit.revisions.length, 1, 're-reading the same report adds no correction');
    assert.deepEqual(errors, []);
    console.log('Count times from report photos passed.');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
