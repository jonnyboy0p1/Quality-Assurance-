// count-portal's Reporting screen moves to the next audit date before the night shift ends.
// Pull live must still find the open night shift's reports through the date picker's list.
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
      const now = BaseDate.parse('2026-10-14T11:11:00Z'); // 06:11 Central: still FH Nights of 10/13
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
    const counts = n => ({ 'Fluid Load': 500, 'Inbound Dock': 4000 + n * 100, Jackpot: 2100,
      "RME Amnesty pallet's.": 450, RPND: 3500, Sort: 1700, 'Transfer Out Dock': 1400 });
    const report = (n) => {
      const c = counts(n), sum = Object.values(c).reduce((a, b) => a + b, 0);
      return `<html><body><h3>2026-10-13Nights Audit #${n}</h3><h3>Piles Total: ${sum} Adjusted Total: ${sum}</h3>
        <h3>Audit Is Complete by giriverd</h3>
        <table id="area-breakdown"><thead><tr><th>Area</th><th>Total</th><th>Adjusted Total</th></tr></thead><tbody>
        ${Object.entries(c).map(([area, value]) => `<tr><td>${area}</td><td>${value}</td><td>${value}</td></tr>`).join('')}
        <tr><td colspan="3"><table class="sub-table"><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th><th>Adjusted Total</th></tr>
        ${Object.entries(c).map(([area, value]) => `<tr><td>${area}</td><td>${area}</td><td>${value}</td><td>${value}</td></tr>`).join('')}
        </table></td></tr></tbody></table>
        <img data-title="2026-10-1${n === 1 ? 3 : 4} 0${n === 1 ? 9 : n}:1${n}:00" src="data:,"></body></html>`;
    };
    // Rails escape_javascript output, as the date picker receives it.
    const availableReports = date => {
      const html = ['Days', 'Nights'].map(shift => `  <div class="col-sm-6 text-center">\n` + [1, 2, 3, 4].map(n =>
        `      <a class="btn btn-success" \n         href="/SITE1/icqa/piles/report?audit_date=${date}&amp;audit_number=${n}&amp;audit_shift=${shift}&amp;locale=en" \n` +
        `        data-toggle="tooltip" \n        data-title="Audit Is Complete">\n        ${shift} #${n}\n      </a><br><br>\n`).join('') + '  </div>\n').join('');
      const escaped = html.replace(/\\/g, '\\\\').replace(/<\//g, '<\\/').replace(/\n/g, '\\n').replace(/"/g, '\\"').replace(/'/g, "\\'");
      return `  $('#available-reports').html("${escaped}");\n`;
    };
    await page.route('https://count-portal.corp.example.com/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/icqa/piles/available_reports')) {
        requests.push('available ' + url.searchParams.get('audit_date'));
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: availableReports(url.searchParams.get('audit_date')) });
      }
      if (url.pathname.endsWith('/icqa/piles/report')) {
        const date = url.searchParams.get('audit_date'), shift = url.searchParams.get('audit_shift');
        requests.push(date + '|' + shift + '|' + url.searchParams.get('audit_number'));
        if (date === '2026-10-13' && shift === 'Nights') return route.fulfill({ status: 200, contentType: 'text/html',
          body: report(Number(url.searchParams.get('audit_number'))) });
        return route.fulfill({ status: 404, body: 'Unavailable' });
      }
      if (url.searchParams.get('locale') === 'en') {
        // Rolled over: the screen shows 10/14 and has no reports yet.
        return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Currently Auditing: 2026-10-14 <input id="datepicker" value="2026-10-14"><div id="available-reports"></div></body></html>' });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>' });
    });
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    const host = page.locator('#pspiles-host');
    await host.locator('#livePull').waitFor();
    await host.locator('#livePull').click();
    await page.waitForFunction(() => {
      const state = document.querySelector('#pspiles-host').shadowRoot.querySelector('#livePull').dataset.state;
      return state === 'ok' || state === 'warn';
    }, { timeout: 15000 });
    assert.equal(await host.locator('#livePull').getAttribute('data-state'), 'ok', 'live pull finds the night shift after the screen rolls over');
    assert.ok(requests.includes('available 2026-10-13'), 'the open sheet date is read from the date picker list');
    const sheet = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-piles-2026-10-13~FHN')));
    assert.deepEqual(['1', '2', '3', '4'].map(slot => sheet.areas.RPND[slot]), [3500, 3500, 3500, 3500]);
    assert.equal(sheet.countTimes['4'].by, 'giriverd', 'count times come through the fallback too');
    assert.deepEqual(errors, []);
    console.log('Reporting screen date rollover passed.');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
