// Browser-level regression checks for the standalone Tampermonkey UI.
// Run with the bundled Playwright dependency on NODE_PATH.
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
let activeBrowser = null;

async function verifyFreshOpenPullsCurrentCounts(browser, source) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await page.addInitScript(() => {
    const NativeDate = Date;
    const fixedNow = NativeDate.parse('2026-09-23T05:06:00.000Z');
    class FixedDate extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [fixedNow])); }
      static now() { return fixedNow; }
    }
    window.Date = FixedDate;
    const staleSheet = {
      config: { counts: 4 },
      areas: { 'Inbound Dock': { '1': 999 } }
    };
    const values = new Map([
      ['bydaytm-autopull', JSON.stringify(false)],
      ['bydaytm-panel-open', JSON.stringify(false)],
      ['bydaytm-theme', JSON.stringify('dark')],
      ['bydaytm-counts-collapsed', JSON.stringify(true)],
      ['bydaytm-piles-2026-09-22~FHN', JSON.stringify(staleSheet)]
    ]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
    window.confirm = () => true;
  });
  await page.route('https://count-portal.corp.example.com/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/icqa/piles/report')) {
      const audit = Number(url.searchParams.get('audit_number'));
      if (url.searchParams.get('audit_date') !== '2026-09-22' ||
          url.searchParams.get('audit_shift') !== 'Nights' || (audit !== 1 && audit !== 2)) {
        return route.fulfill({ status: 404, body: 'report not available' });
      }
      const inbound = audit === 1 ? 100 : 150;
      const jackpot = audit === 1 ? 50 : 40;
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<html><body><table>
          <tr><th>Physical Area</th><th>Physical Location</th><th>Totes</th><th>Cases</th><th>Carts</th><th>Pallets</th><th>Total</th></tr>
          <tr><td>Inbound Dock</td><td>Inbound Dock</td><td>0</td><td>0</td><td>0</td><td>0</td><td>${inbound}</td></tr>
          <tr><td>Jackpot</td><td>Jackpot</td><td>0</td><td>0</td><td>0</td><td>0</td><td>${jackpot}</td></tr>
        </table></body></html>`
      });
    }
    if (url.searchParams.get('locale') === 'en') {
      const base = `${url.origin}${url.pathname}/report`;
      const href = n => `${base}?audit_date=2026-09-22&audit_number=${n}&audit_shift=Nights`;
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<html><body><a class="btn btn-success" href="${href(1)}">Nights #1</a>
          <a class="btn btn-success" href="${href(2)}">Nights #2</a></body></html>`
      });
    }
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><head></head><body>Piles</body></html>' });
  });
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  const compact = page.locator('#pspiles-host').locator('#compactOverview');
  await compact.getByText('190', { exact: true }).waitFor({ timeout: 5000 });
  assert.doesNotMatch(await compact.innerText(), /999/,
    'opening after a page refresh replaces cached piles with the current site counts even when recurring auto-pull is off');
  await page.close();
}

async function verifyLegacyPanelNeverPaints(browser, source) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const gmHarness = `
    (() => {
      const values = new Map([
        ['bydaytm-autopull', JSON.stringify(false)],
        ['bydaytm-panel-open', JSON.stringify(false)],
        ['bydaytm-theme', JSON.stringify('dark')]
      ]);
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
      window.confirm = () => true;
    })();
  `;
  const injectedSource = (gmHarness + '\n' + source).replace(/<\/script/gi, '<\\/script');
  await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: `<html><head><script>${injectedSource}</script></head><body>
      <div id="bydaytm-host" style="display:block">legacy full-screen By Day</div>
      <button title="Piles — By Day tracker (Alt+D)" style="display:block">By Day</button>
      <script>
        window.__legacyFirstDisplay = getComputedStyle(document.getElementById('bydaytm-host')).display;
      </script>
    </body></html>`
  }));
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  assert.equal(await page.evaluate(() => window.__legacyFirstDisplay), 'none',
    'the legacy full-screen host is suppressed before its first paint');
  await page.close();
}

async function verifyWeeklyCrewRotation(browser, source) {
  const cases = [
    {
      now: '2026-09-23T05:06:00.000Z',
      expectedDate: '2026-09-22',
      expectedCode: 'FHN',
      label: 'Tuesday always belongs to Front Half'
    },
    {
      now: '2026-09-24T05:06:00.000Z',
      expectedDate: '2026-09-23',
      expectedCode: 'BHN',
      label: 'Wednesday of the week starting 2026-09-20 belongs to Back Half'
    },
    {
      now: '2026-09-24T18:00:00.000Z',
      expectedDate: '2026-09-24',
      expectedCode: 'BHD',
      label: 'Thursday always belongs to Back Half'
    },
    {
      now: '2026-09-27T07:00:00.000Z',
      expectedDate: '2026-09-26',
      expectedCode: 'BHN',
      label: 'Saturday night remains Back Half through Sunday morning'
    },
    {
      now: '2026-09-27T12:00:00.000Z',
      expectedDate: '2026-09-27',
      expectedCode: 'FHD',
      label: 'Sunday day shift starts the next Front Half week'
    },
    {
      now: '2026-09-28T00:00:00.000Z',
      expectedDate: '2026-09-27',
      expectedCode: 'FHN',
      label: 'Sunday night follows the new Front Half week'
    },
    {
      now: '2026-09-30T18:00:00.000Z',
      expectedDate: '2026-09-30',
      expectedCode: 'FHD',
      label: 'the following Wednesday alternates to Front Half'
    },
    {
      now: '2026-10-01T05:06:00.000Z',
      expectedDate: '2026-09-30',
      expectedCode: 'FHN',
      label: 'Wednesday night stays with the same half after midnight'
    }
  ];

  for (const testCase of cases) {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.addInitScript(({ now }) => {
      const NativeDate = Date;
      const fixedNow = NativeDate.parse(now);
      class FixedDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [fixedNow])); }
        static now() { return fixedNow; }
      }
      window.Date = FixedDate;
      const values = new Map([
        ['bydaytm-autopull', JSON.stringify(false)],
        ['bydaytm-panel-open', JSON.stringify(false)],
        ['bydaytm-theme', JSON.stringify('dark')],
        ['bydaytm-counts-collapsed', JSON.stringify(true)],
        ['bydaytm-shift-code', JSON.stringify('FHN')]
      ]);
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
      window.confirm = () => true;
    }, { now: testCase.now });
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<html><head></head><body>Piles</body></html>'
    }));
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: source });
    const host = page.locator('#pspiles-host');
    assert.equal(await host.locator('#dayDate').inputValue(), testCase.expectedDate,
      `${testCase.label}: operational date`);
    assert.equal(await host.locator('#shiftCode').inputValue(), testCase.expectedCode,
      `${testCase.label}: crew code`);
    if (testCase.expectedDate === '2026-09-22') {
      await host.locator('#dayDate').evaluate(element => {
        element.value = '2026-09-25';
        element.dispatchEvent(new Event('change', { bubbles: true }));
      });
      assert.equal(await host.locator('#shiftCode').inputValue(), 'BHN',
        'choosing a Back Half date updates the crew while preserving Nights');
    }
    await page.close();
  }
}

async function verifyNightToDayHandoff(browser, source) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await page.addInitScript(() => {
    const NativeDate = Date;
    let fixedNow = NativeDate.parse('2026-10-01T11:59:00.000Z'); // 6:59 AM Central
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [fixedNow])); }
      static now() { return fixedNow; }
    };
    window.__setTestNow = value => { fixedNow = NativeDate.parse(value); };
    const nativeSetInterval = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 60000) window.__runPlannerMinute = () => callback(...args);
      return nativeSetInterval(callback, delay, ...args);
    };
    const values = new Map([
      ['bydaytm-autopull', 'false'],
      ['bydaytm-piles-2026-09-30~FHN', JSON.stringify({
        config: { counts: 4 }, areas: { Sort: { '1': 1450, '4': 1100 } }
      })]
    ]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
    window.confirm = () => true;
  });
  await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
    status: 200, contentType: 'text/html', body: '<html><head></head><body>Piles</body></html>'
  }));
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  const host = page.locator('#pspiles-host');
  assert.equal(await host.locator('#shiftCode').inputValue(), 'FHN', '6:59 AM is still FH Nights');
  assert.equal(await host.locator('#dayDate').inputValue(), '2026-09-30');
  await host.locator('#pageTabs button[data-page="handoff"]').click();
  assert.match(await host.locator('#handoffSnapshot').innerText(), /FH Days.*EOS[\s\S]*Not available[\s\S]*FH Nights.*SOS[\s\S]*1,450/i,
    'the active night shift shows the handoff into its own first count');

  await page.evaluate(() => {
    window.__setTestNow('2026-10-01T12:00:00.000Z'); // 7:00 AM Central
    window.__runPlannerMinute();
  });
  assert.equal(await host.locator('#shiftCode').inputValue(), 'BHD', '7:00 AM opens BH Days');
  assert.equal(await host.locator('#dayDate').inputValue(), '2026-10-01');
  await host.locator('#pageTabs button[data-page="handoff"]').click();
  assert.match(await host.locator('#handoffSnapshot').innerText(), /FH Nights.*EOS[\s\S]*1,100/,
    'the previous shift ending value remains visible before BH Days has SOS');
  assert.match(await host.locator('#handoffSnapshot').innerText(), /BH Days.*SOS/);
  assert.match(await host.locator('#handoffSnapshot').innerText(), /awaiting|pending/i);

  await host.locator('input[data-area="Sort"][data-slot="1"]').evaluate(input => {
    input.value = '1300';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.match(await host.locator('#handoffSnapshot').innerText(), /1,100[\s\S]*1,300/);
  assert.match(await host.locator('#handoffSnapshot').innerText(), /\+200/,
    'the handoff uses FHN EOS against the actual BHD SOS');
  const saved = await page.evaluate(() => ({
    fhn: JSON.parse(window.__gmValues.get('bydaytm-piles-2026-09-30~FHN')),
    bhd: JSON.parse(window.__gmValues.get('bydaytm-piles-2026-10-01~BHD'))
  }));
  assert.equal(saved.fhn.areas.Sort['4'], 1100, 'the submitted night shift remains intact');
  assert.equal(saved.bhd.areas.Sort['1'], 1300, 'the day shift keeps its own SOS');

  await host.locator('#dayDate').evaluate(input => {
    input.value = '2026-09-29';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.equal(await host.locator('#shiftCode').inputValue(), 'FHD');
  await page.evaluate(() => {
    window.__setTestNow('2026-10-02T00:00:00.000Z'); // 7:00 PM Central
    window.__runPlannerMinute();
  });
  assert.equal(await host.locator('#dayDate').inputValue(), '2026-09-29',
    'viewing history does not get replaced at the next shift change');
  assert.equal(await host.locator('#shiftCode').inputValue(), 'FHD');
  await page.close();
}

async function verifyPriorNightHandoffOnDayShift(browser, source) {
  for (const hasPriorReport of [true, false]) {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.addInitScript(() => {
      const NativeDate = Date;
      const fixedNow = NativeDate.parse('2026-10-02T12:37:00.000Z'); // 7:37 AM Central
      window.Date = class extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [fixedNow])); }
        static now() { return fixedNow; }
      };
      const values = new Map([
        ['bydaytm-autopull', 'false'],
        // v1.12.11 could cache a zero-filled higher-number report as the EOS.
        ['bydaytm-piles-2026-10-01~BHN', JSON.stringify({
          config: { counts: 6 },
          areas: { 'Inbound Dock': { '6': 0 }, Sort: { '6': 0 } },
          historyReports: { '6': { areas: ['Inbound Dock', 'Sort'] } }
        })],
        ['bydaytm-piles-2026-10-02~BHD', JSON.stringify({
          config: { counts: 4 }, areas: { Sort: { '1': 3150 } }
        })]
      ]);
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
      window.confirm = () => true;
    });
    await page.route('https://count-portal.corp.example.com/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/report')) {
        const blankHigherSlot = url.searchParams.get('audit_date') === '2026-10-01' &&
          url.searchParams.get('audit_shift') === 'Nights' &&
          ['6', '4'].includes(url.searchParams.get('audit_number'));
        if (blankHigherSlot) return route.fulfill({ status: 200, contentType: 'text/html', body:
          '<html><body><table><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th></tr>' +
          '<tr><td>Inbound Dock</td><td>Inbound Dock</td><td>0</td></tr>' +
          '<tr><td>Sort</td><td>Sort</td><td>0</td></tr></table></body></html>' });
        const priorNightEos = url.searchParams.get('audit_date') === '2026-10-01' &&
          url.searchParams.get('audit_shift') === 'Nights' &&
          url.searchParams.get('audit_number') === '3';
        if (!hasPriorReport || !priorNightEos) return route.fulfill({ status: 404, body: 'Unavailable' });
        return route.fulfill({ status: 200, contentType: 'text/html', body:
          '<html><body><table><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th></tr>' +
          '<tr><td>Sort</td><td>Sort-1</td><td>2500</td></tr></table></body></html>' });
      }
      // Today's Reporting page has no link to yesterday's BH Nights audit.
      return route.fulfill({ status: 200, contentType: 'text/html',
        body: '<html><head></head><body>Piles</body></html>' });
    });
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: source });
    const host = page.locator('#pspiles-host');
    assert.equal(await host.locator('#shiftCode').inputValue(), 'BHD');
    await host.locator('#pageTabs button[data-page="handoff"]').click();
    const snapshot = host.locator('#handoffSnapshot');
    if (hasPriorReport) {
      await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
        .querySelector('#handoffSnapshot').textContent.includes('2,500'), null, { timeout: 5000 });
      assert.match(await snapshot.innerText(), /BH Nights.*EOS[\s\S]*2,500[\s\S]*BH Days.*SOS[\s\S]*3,150/,
        'day shift compares yesterday BH Nights EOS with today BH Days SOS');
      assert.match(await snapshot.innerText(), /\+650/);
      assert.match(await snapshot.innerText(), /2026-10-01[\s\S]*2026-10-02/,
        'handoff identifies the prior night date separately from the current day date');
    } else {
      assert.match(await snapshot.innerText(), /BH Nights.*EOS[\s\S]*not available[\s\S]*BH Days.*SOS[\s\S]*3,150/i,
        'day shift keeps the inbound comparison visible when yesterday EOS cannot be fetched');
      assert.doesNotMatch(await snapshot.innerText(), /Handing off to BH Nights/);
    }
    await page.close();
  }
}

async function verifyCrewScheduleRepair(browser, source) {
  // Sheets saved by v1.12.8 and earlier credited the whole week of 2026-09-20 to Back Half.
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  await page.addInitScript(() => {
    const NativeDate = Date;
    const fixedNow = NativeDate.parse('2026-09-28T03:00:00.000Z');
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [fixedNow])); }
      static now() { return fixedNow; }
    };
    const sheet = (sos, eos) => JSON.stringify({ config: { counts: 4 }, areas: { Sort: { '1': sos, '4': eos } } });
    const values = new Map([
      ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'false'], ['bydaytm-theme', '"dark"'],
      ['bydaytm-locrows-2026-09-20~BHD', JSON.stringify({ '1': { rows: [] } })],
      // Collision: both halves already saved for Monday 09-14, so neither may be overwritten.
      ['bydaytm-piles-2026-09-14~BHN', sheet(111, 11)], ['bydaytm-piles-2026-09-14~FHN', sheet(222, 22)]
    ]);
    for (let day = 20; day <= 26; day++) {
      for (const shift of ['D', 'N']) values.set(`bydaytm-piles-2026-09-${day}~BH${shift}`, sheet(1000, 900));
    }
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
  });
  await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
    status: 200, contentType: 'text/html', body: '<html><head></head><body>Piles</body></html>'
  }));
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  const keys = await page.evaluate(() => Array.from(window.__gmValues.keys())
    .filter(key => /piles-|locrows-/.test(key)).sort());
  assert.deepEqual(keys, [
    'bydaytm-locrows-2026-09-20~FHD',
    'bydaytm-piles-2026-09-14~BHN', 'bydaytm-piles-2026-09-14~FHN',
    'bydaytm-piles-2026-09-20~FHD', 'bydaytm-piles-2026-09-20~FHN',
    'bydaytm-piles-2026-09-21~FHD', 'bydaytm-piles-2026-09-21~FHN',
    'bydaytm-piles-2026-09-22~FHD', 'bydaytm-piles-2026-09-22~FHN',
    'bydaytm-piles-2026-09-23~BHD', 'bydaytm-piles-2026-09-23~BHN',
    'bydaytm-piles-2026-09-24~BHD', 'bydaytm-piles-2026-09-24~BHN',
    'bydaytm-piles-2026-09-25~BHD', 'bydaytm-piles-2026-09-25~BHN',
    'bydaytm-piles-2026-09-26~BHD', 'bydaytm-piles-2026-09-26~BHN'
  ], 'Sun-Tue sheets move to Front Half, BH Wednesday and Thu-Sat stay, collisions are untouched');
  assert.equal(await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-piles-2026-09-14~BHN')).areas.Sort['1']), 111,
    'an existing sheet is never overwritten by the repair');
  const host = page.locator('#pspiles-host');
  await host.locator('#pageTabs button[data-page="rank"]').click();
  await host.locator('#standingsDate').fill('2026-09-20');
  await host.locator('#standingsDate').dispatchEvent('change');
  assert.match(await host.locator('#standingsCoverage').innerText(), /4\/4 crews/,
    'the week of 2026-09-20 ranks all four crews after the repair');
  await page.close();
}

async function main() {
  const installable = SCRIPT;
  assert.equal(fs.existsSync(installable), true,
    'the distributable userscript is named PS Piles.user.js');
  const source = fs.readFileSync(installable, 'utf8');
  assert.match(source, /^\/\/ @name\s+PS Piles$/m,
    'Tampermonkey lists the script as PS Piles');
  const build = source.match(/^\/\/ @version\s+([^\s]+)$/m)[1];
  assert.match(build, /^[1-9]\d*\.(?:0[1-9]|1\d|20)\.(?:0[1-9]|10)$/,
    'build version uses MAJOR.01–20.01–10 with two-digit series and build');
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PS_PILES_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  activeBrowser = browser;
  await verifyNightToDayHandoff(browser, source);
  await verifyPriorNightHandoffOnDayShift(browser, source);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  let pullDate = '';
  let pullShift = '';
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.addInitScript(() => {
    const NativeDate = Date;
    let fixedNow = NativeDate.parse('2026-09-23T05:06:00.000Z');
    class FixedDate extends NativeDate {
      constructor(...args) {
        super(...(args.length ? args : [fixedNow]));
      }
      static now() { return fixedNow; }
    }
    window.Date = FixedDate;
    window.__setTestNow = value => { fixedNow = NativeDate.parse(value); };
    const nativeSetInterval = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 60000) window.__runPlannerMinute = () => callback(...args);
      return nativeSetInterval(callback, delay, ...args);
    };

    const values = new Map([
      ['bydaytm-autopull', JSON.stringify(false)],
      ['bydaytm-panel-open', JSON.stringify(false)],
      ['bydaytm-theme', JSON.stringify('dark')],
      ['bydaytm-minimized', JSON.stringify(true)],
      ['bydaytm-active-page', JSON.stringify('trend')],
      ['bydaytm-counts-collapsed', JSON.stringify(true)]
    ]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = text => { window.__clipboardText = String(text); };
    window.GM_registerMenuCommand = () => {};
    window.confirm = () => true;
  });

  await page.route('https://count-portal.corp.example.com/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/icqa/piles/report')) {
      const audit = Number(url.searchParams.get('audit_number'));
      const valid = url.searchParams.get('audit_date') === pullDate &&
        url.searchParams.get('audit_shift') === pullShift && (audit === 1 || audit === 2);
      if (!valid) return route.fulfill({ status: 404, body: 'wrong live-pull report URL' });
      const inbound = audit === 1 ? 100 : 150;
      const jackpot = audit === 1 ? 50 : 40;
      const total = inbound + jackpot;
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<html><body>Piles Total: ${total}<table>
          <tr><th>Physical Area</th><th>Physical Location</th><th>Totes</th><th>Cases</th><th>Carts</th><th>Pallets</th><th>Total</th></tr>
          <tr><td>Inbound Dock</td><td>Inbound Dock</td><td>0</td><td>0</td><td>0</td><td>0</td><td>${inbound}</td></tr>
          <tr><td>Jackpot</td><td>Jackpot</td><td>0</td><td>0</td><td>0</td><td>0</td><td>${jackpot}</td></tr>
        </table></body></html>`
      });
    }
    if (url.searchParams.get('locale') === 'en' && pullDate) {
      const base = `${url.origin}${url.pathname}/report`;
      const href = n => `${base}?audit_date=${pullDate}&audit_number=${n}&audit_shift=${pullShift}`;
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<html><body><a class="btn btn-success" href="${href(1)}">${pullShift} #1</a>
          <a class="btn btn-success" href="${href(2)}">${pullShift} #2</a></body></html>`
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<html><head></head><body><main>Piles</main></body></html>'
    });
  });
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.evaluate(() => {
    const marker = document.createElement('meta');
    marker.id = 'bydaytm-launcher-marker';
    document.head.appendChild(marker);
    const legacyHost = document.createElement('div');
    legacyHost.id = 'bydaytm-host';
    legacyHost.textContent = 'legacy By Day panel';
    document.body.appendChild(legacyHost);
    const legacyLauncher = document.createElement('button');
    legacyLauncher.textContent = 'By Day';
    legacyLauncher.title = 'Piles — By Day tracker (Alt+D)';
    document.body.appendChild(legacyLauncher);
  });
  await page.addScriptTag({ content: source });

  assert.equal(await page.locator('#pspiles-host').count(), 1,
    'PS Piles opens even when the legacy By Day marker is present');
  assert.equal(await page.locator('#bydaytm-host').evaluate(el => getComputedStyle(el).display), 'none',
    'the legacy full-page host is hidden when PS Piles starts');
  assert.equal(await page.getByTitle('Piles — By Day tracker (Alt+D)').isVisible(), false,
    'the legacy By Day launcher is hidden when PS Piles starts');
  await page.locator('#bydaytm-host').evaluate(el => {
    el.style.display = 'block';
  });
  await page.waitForTimeout(50);
  assert.equal(await page.locator('#bydaytm-host').evaluate(el => getComputedStyle(el).display), 'none',
    'the legacy full-page host cannot reopen after PS Piles starts');

  const host = page.locator('#pspiles-host');
  const wrap = host.locator('#wrap');
  const countsPage = host.locator('#countsPage');
  const handoffPage = host.locator('#handoffPage');
  const trendPage = host.locator('#trendPage');
  const trendForecast = host.locator('#trendForecast');
  const countsCollapse = host.locator('#countsCollapse');
  const compact = host.locator('#compactOverview');
  const dayTable = host.locator('#dayTable');
  const forecast = host.locator('#forecastSnapshot');
  const minimize = host.locator('#minimizePanel');
  const livePull = host.locator('#livePull');
  const opsPlanner = host.locator('#opsPlanner');
  const opsPlannerToggle = host.locator('#opsPlannerToggle');
  const opsPlannerBody = host.locator('#opsPlannerBody');

  assert.equal(await host.locator('#cfgMet').count(), 0,
    'the unused MET control is removed from the count settings');
  assert.deepEqual(await host.locator('#cfgCounts option').allTextContents(),
    ['2', '3', '4', '5', '6'],
    'count settings contain only regular pile counts');
  const initialShiftCode = await host.locator('#shiftCode').inputValue();
  for (const shiftCode of ['FHD', 'FHN', 'BHD', 'BHN']) {
    await host.locator('#shiftCode').selectOption(shiftCode);
    assert.equal(await host.locator('#cfgCounts').inputValue(), '4',
      `${shiftCode} starts new sheets with four pile counts`);
  }
  await host.locator('#shiftCode').selectOption(initialShiftCode);

  assert.equal(await opsPlanner.getAttribute('data-collapsed'), 'true',
    'the operations planner starts collapsed to keep the floating window compact');
  assert.equal(await opsPlannerBody.isVisible(), false,
    'collapsed operations planner hides its controls and suggestions');
  assert.equal(await opsPlannerToggle.getAttribute('aria-expanded'), 'false');
  assert.match(await opsPlannerToggle.innerText(), /Not set/i,
    'the collapsed planner header summarizes its current target');
  await opsPlannerToggle.click();
  assert.equal(await opsPlannerBody.isVisible(), true,
    'the operations target header expands the planner');
  assert.equal(await opsPlannerToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.evaluate(() => window.__gmValues.get('bydaytm-ops-collapsed')), 'false',
    'the planner expansion preference is saved');
  assert.equal(await host.locator('#opsHours').count(), 0,
    'the manual hours input is replaced by the shift countdown');
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '05h 24m',
    'the Nightshift planner counts down to the 05:30 standard EOS');
  assert.match(await host.locator('#opsTimerMeta').innerText(), /Night shift.*Standard EOS.*05:30/i,
    'the countdown identifies the active planning schedule and cutoff');
  const opsMetToggle = host.locator('#opsMetToggle');
  const headerMetToggle = host.locator('#headerMetToggle');
  const plannerDate = await host.locator('#dayDate').inputValue();
  const plannerCode = await host.locator('#shiftCode').inputValue();
  assert.equal(await headerMetToggle.isVisible(), true,
    'the compact header exposes the MET toggle beside the live pull control');
  assert.equal(await headerMetToggle.innerText(), 'MET: Off',
    'the header starts in the standard-EOS state');
  await headerMetToggle.click();
  assert.equal(await headerMetToggle.innerText(), 'MET: On',
    'the header can enable MET for the open shift');
  assert.equal(await opsMetToggle.innerText(), 'MET: On',
    'the operations planner mirrors MET enabled from the header');
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '06h 24m',
    'enabling header MET extends the Nightshift countdown by one hour');
  assert.equal(await page.evaluate(({ plannerDate, plannerCode }) => {
    const saved = JSON.parse(window.__gmValues.get(`bydaytm-piles-${plannerDate}~${plannerCode}`));
    return saved.opsPlan.met;
  }, { plannerDate, plannerCode }), true,
  'header MET is saved with the current shift sheet');
  await headerMetToggle.click();
  assert.equal(await headerMetToggle.innerText(), 'MET: Off',
    'the header can return the open shift to standard EOS');
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '05h 24m',
    'disabling header MET restores the standard countdown');
  assert.equal(await opsMetToggle.innerText(), 'MET: Off',
    'the operations planner mirrors MET disabled from the header');
  await opsMetToggle.click();
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '06h 24m',
    'Nightshift MET extends the countdown from 05:30 to 06:30');
  assert.match(await host.locator('#opsTimerMeta').innerText(), /Night shift.*MET EOS.*06:30/i,
    'the timer clearly labels the extended cutoff');
  assert.equal(await page.evaluate(({ plannerDate, plannerCode }) => {
    const saved = JSON.parse(window.__gmValues.get(`bydaytm-piles-${plannerDate}~${plannerCode}`));
    return saved.opsPlan.met;
  }, { plannerDate, plannerCode }), true,
  'the MET planning cutoff is saved with this sheet');
  await opsMetToggle.click();
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '05h 24m',
    'turning MET off restores the standard Nightshift cutoff');
  const opsShiftToggle = host.locator('#opsShiftToggle');
  assert.equal(await opsShiftToggle.innerText(), 'Dayshift',
    'the planner offers a compact switch to the opposite schedule');
  await opsShiftToggle.click();
  assert.equal(await opsShiftToggle.innerText(), 'Nightshift');
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '10h 30m',
    'before 07:00 the Dayshift planner exposes the full scheduled availability');
  assert.match(await host.locator('#opsTimerMeta').innerText(), /Day shift.*Standard EOS.*17:30.*starts 07:00/i,
    'the planner-only toggle uses the approved Dayshift schedule');
  assert.equal(await page.evaluate(({ plannerDate, plannerCode }) => {
    const saved = JSON.parse(window.__gmValues.get(`bydaytm-piles-${plannerDate}~${plannerCode}`));
    return saved.opsPlan.plannerShift;
  }, { plannerDate, plannerCode }), 'days',
  'the planner schedule override is saved without changing the actual sheet shift');
  await opsMetToggle.click();
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '11h 30m',
    'Dayshift MET extends the full planning window to 18:30');
  assert.match(await host.locator('#opsTimerMeta').innerText(), /Day shift.*MET EOS.*18:30/i);
  await opsMetToggle.click();
  await opsShiftToggle.click();
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '05h 24m',
    'switching back restores the sheet-matched Nightshift timer');
  await page.evaluate(() => {
    window.__setTestNow('2026-09-23T06:00:00.000Z');
    window.__runPlannerMinute();
  });
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), '04h 30m',
    'the live timer refreshes its remaining shift time every minute');
  await page.evaluate(() => {
    window.__setTestNow('2026-09-23T10:31:00.000Z');
    window.__runPlannerMinute();
  });
  assert.equal(await host.locator('#opsTimeRemaining').innerText(), 'Shift complete',
    'the timer ends cleanly instead of showing negative availability');
  await page.evaluate(() => {
    window.__setTestNow('2026-09-23T05:06:00.000Z');
    window.__runPlannerMinute();
  });

  assert.match(await host.locator('#brandSub').innerText(),
    new RegExp('build v' + build.replace(/\./g, '\\.') + ' beta · made by Jonathan Roa$'),
    'the visible title bar identifies the current beta release and credits Jonathan Roa');
  assert.equal(await host.locator('footer').innerText(), 'build v' + build + ' beta · Jonathan Roa',
    'the bottom of the window shows only the build number and Jonathan Roa');
  const readTitleLine = () => wrap.evaluate(el => {
    const box = selector => el.querySelector(selector).getBoundingClientRect();
    const frame = el.getBoundingClientRect(), title = box('#brandTitle'), clock = box('#headerClock');
    const controls = [...el.querySelectorAll('.topctl > *')].map(node => node.getBoundingClientRect());
    return { shared: clock.top < title.bottom && box('.window-ctl').top < title.bottom,
      controlsBelow: box('.topctl').top >= title.bottom,
      offCenter: Math.abs((clock.left + clock.right) / 2 - (frame.left + frame.right) / 2),
      oneRow: controls.every(control => Math.abs(control.top - controls[0].top) <= 4),
      leftGap: controls[0].left - frame.left, rightGap: frame.right - controls[controls.length - 1].right };
  });
  const titleLine = await readTitleLine();
  assert.equal(titleLine.shared, true, 'the countdown and the window buttons share the title line');
  assert.equal(titleLine.controlsBelow, true, 'Site, Shift, Pull live and MET sit under the title line');
  assert.ok(titleLine.offCenter <= 12, 'the countdown sits in the middle of the title line');
  assert.ok(titleLine.oneRow && titleLine.leftGap <= 16 && titleLine.rightGap <= 16,
    'Site, Shift, Pull live and MET spread across the full width of the window');
  // A window a little narrower than the default once pushed the countdown against the buttons.
  await wrap.evaluate(el => { el.style.width = '488px'; });
  const narrowerLine = await readTitleLine();
  await wrap.evaluate(el => { el.style.width = ''; });
  assert.ok(narrowerLine.offCenter <= 24, 'the countdown stays in the middle in a slightly narrower window');
  assert.ok(narrowerLine.oneRow && narrowerLine.rightGap <= 16, 'the controls still fill one row in that window');
  assert.deepEqual(await host.locator('#cfgSite').evaluate(el => [el.tagName, el.value, [...el.options].map(o => o.value)]),
    ['SELECT', 'SITE1', ['SITE1']], 'Site is a list that offers SITE1');
  assert.match(await host.locator('#brandTitle').innerText(), /^SITE1 — /, 'the listed site labels the title');
  assert.deepEqual(await host.locator('#pageTabs button').allTextContents(),
    ['Counts', 'Shift Handoff', 'Handoff Integrity', 'Rank', 'Discrepancies', 'Trend & Projection'],
    'Handoff Integrity has its own tab with Trend & Projection last');
  assert.equal(await countsPage.isVisible(), true, 'Counts is the default page');
  assert.equal(await handoffPage.isVisible(), false, 'Shift Handoff has its own hidden page');
  assert.equal(await trendPage.isVisible(), false, 'Trend & Projection is the last hidden page');
  assert.equal(await dayTable.isVisible(), false, 'the full count table stays hidden in the compact default');
  assert.equal(await compact.isVisible(), true, 'the compact Counts snapshot is the primary view');
  assert.equal(await countsCollapse.innerText(), 'Expand counts');
  assert.equal(await host.getByText(
    'Counts pull straight off this site. Manual corrections stick in Tampermonkey on this computer.',
    { exact: true }
  ).count(), 0, 'the compact header no longer includes the helper sentence');
  assert.equal(await host.getByText('Area Breakdown', { exact: true }).count(), 0,
    'the old Area Breakdown section is removed');
  assert.equal(await host.locator('#deptTables').count(), 0,
    'the old breakdown UI is not shipped');
  assert.equal(await host.locator('#areaChart').innerHTML(), '',
    'trend work is deferred until its page is opened');
  assert.equal(await page.locator('html').evaluate(el => el.style.overflow), '',
    'the floating window must not lock the host page');
  const initialBox = await wrap.boundingBox();
  assert.ok(initialBox.width <= 540, 'the main Piles page opens in the approved compact width');
  assert.equal(await host.locator('#pageTabs').evaluate(el => el.scrollWidth <= el.clientWidth), true,
    'all four tabs fit without horizontal overflow');
  assert.equal(await livePull.isVisible(), true, 'Pull Live stays visible in the compact title controls');
  assert.match(await livePull.innerText(), /Pull live/i);

  const titleBox = await host.locator('#brandTitle').boundingBox();
  await page.mouse.move(titleBox.x + 20, titleBox.y + 8);
  await page.mouse.down();
  await page.mouse.move(titleBox.x - 110, titleBox.y + 105, { steps: 6 });
  await page.mouse.up();
  const movedBox = await wrap.boundingBox();
  assert.ok(movedBox.x < initialBox.x - 50 && movedBox.y > initialBox.y + 60,
    'dragging the title bar moves the floating window');

  await minimize.click();
  assert.equal(await wrap.getAttribute('data-minimized'), 'true');
  assert.equal(await host.locator('main').isVisible(), false, 'minimize collapses to a floating title bar');
  const barBox = await wrap.boundingBox();
  assert.ok(barBox.height <= 64, 'the minimized floating bar stays slim');
  await host.locator('#brandTitle').dblclick();
  assert.equal(await wrap.getAttribute('data-minimized'), 'false');
  assert.equal(await countsPage.isVisible(), true, 'double-clicking the bar restores the active page');

  const restoredTitle = await host.locator('#brandTitle').boundingBox();
  await page.mouse.move(restoredTitle.x + 15, restoredTitle.y + 8);
  await page.mouse.down();
  await page.mouse.move(0, 0, { steps: 5 });
  await page.mouse.up();
  const clampedBox = await wrap.boundingBox();
  assert.ok(clampedBox.x >= 7 && clampedBox.y >= 7,
    'dragging beyond the viewport keeps the floating window onscreen');

  pullDate = await host.locator('#dayDate').inputValue();
  const liveCode = await host.locator('#shiftCode').inputValue();
  pullShift = liveCode.endsWith('N') ? 'Nights' : 'Days';
  await livePull.click();
  await host.locator('#livePull[data-state="ok"]').waitFor();
  assert.match(await livePull.innerText(), /Live/i, 'the button confirms the fresh pull');
  assert.match(await compact.innerText(), /150/);
  assert.match(await compact.innerText(), /190/);
  assert.match(await compact.innerText(), /\+40/,
    'the compact snapshot immediately shows the live count-over-count difference');
  assert.match(await compact.locator('.compact-row').first().innerText(), /Inbound Dock/);
  assert.match(await compact.locator('.compact-row').first().innerText(), /\+50/,
    'area-level live differences are recomputed from the pulled reports');

  const date = await host.locator('#dayDate').inputValue();
  const code = await host.locator('#shiftCode').inputValue();
  await page.evaluate(({ date, code }) => {
    const currentSheet = {
      config: { counts: 4, met: true },
      areas: {
        'Transfer Out Dock': { '1': 490, '2': 375, '3': 375, '4': 375 },
        EOL: { '1': 975, '2': 1245, '3': 1245, '4': 1245 },
        'Inbound Dock': { '1': 6225, '2': 6075, '3': 6075, '4': 6075, '5': 777 },
        Jackpot: { '1': 2325, '2': 2025, '3': 2025, '4': 2025 },
        'RME Amnesty': { '1': 300, '2': 300, '3': 300, '4': 300 },
        RPND: { '1': 1530, '2': 1050, '3': 1050, '4': 1050 },
        Sort: { '1': 1650, '2': 1875, '3': 1875, '4': 1875 }
      }
    };
    const rows = {
      '1': {
        ts: new Date().toISOString(),
        hasContainerCounts: true,
        rows: [{
          area: 'NPC', location: 'IB Dock North', total: 6225,
          totes: 3, cases: 1, carts: 1, pallets: 2
        }]
      },
      '2': {
        ts: new Date().toISOString(),
        hasContainerCounts: true,
        rows: [{
          area: 'NPC', location: 'IB Dock North', total: 6075,
          totes: 4, cases: 2, carts: 2, pallets: 3
        }]
      }
    };
    function addDays(iso, amount) {
      const bits = iso.split('-').map(Number);
      const d = new Date(Date.UTC(bits[0], bits[1] - 1, bits[2]));
      d.setUTCDate(d.getUTCDate() + amount);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    }
    function crewHalf(iso) { // Mirrors crewHalfFor: Sun-Tue FH, Thu-Sat BH, Wednesday alternates.
      const bits = iso.split('-').map(Number);
      const day = Date.UTC(bits[0], bits[1] - 1, bits[2]);
      const dow = new Date(day).getUTCDay();
      if (dow !== 3) return dow < 3 ? 'FH' : 'BH';
      const week = Math.floor((day - Date.UTC(2026, 8, 20)) / (7 * 86400000));
      return ((week % 2) + 2) % 2 === 0 ? 'BH' : 'FH';
    }
    const currentIsNight = code.endsWith('N');
    const previousDate = currentIsNight ? date : addDays(date, -1);
    const previousCode = crewHalf(previousDate) + (currentIsNight ? 'D' : 'N');
    const previousSheet = {
      config: { counts: 5, met: false },
      areas: {
        'Transfer Out Dock': { '5': 375 },
        EOL: { '5': 900 },
        'Inbound Dock': { '5': 4500 },
        Jackpot: { '5': 2850 },
        'RME Amnesty': { '5': 300 },
        RPND: { '5': 1575 },
        Sort: { '5': 825 }
      }
    };
    window.GM_setValue(`bydaytm-piles-${date}~${code}`, JSON.stringify(currentSheet));
    window.GM_setValue(`bydaytm-locrows-${date}~${code}`, JSON.stringify(rows));
    window.GM_setValue(`bydaytm-piles-${previousDate}~${previousCode}`, JSON.stringify(previousSheet));

    const targetIsNight = !currentIsNight;
    for (let i = 1; i <= 5; i++) {
      const targetDate = addDays(date, -i);
      const targetCode = crewHalf(targetDate) + (targetIsNight ? 'N' : 'D');
      const priorDate = targetIsNight ? targetDate : addDays(targetDate, -1);
      const priorCode = crewHalf(priorDate) + (targetIsNight ? 'D' : 'N');
      const base = { inbound: 1000 + (i * 5), jackpot: 500, sort: 500 };
      const prior = {
        config: { counts: 5 },
        areas: {
          'Inbound Dock': { '5': base.inbound },
          Jackpot: { '5': base.jackpot },
          Sort: { '5': base.sort }
        }
      };
      const target = {
        config: { counts: targetIsNight ? 2 : 5 },
        areas: {
          'Inbound Dock': { '1': base.inbound + 150, '2': base.inbound + 100, '3': base.inbound + 50, '4': base.inbound, '5': base.inbound - 50 },
          Jackpot: { '1': base.jackpot + 100, '2': base.jackpot + 50, '3': base.jackpot + 25, '4': base.jackpot, '5': base.jackpot - 25 },
          Sort: { '1': base.sort + 50, '2': base.sort, '3': base.sort - 25, '4': base.sort - 50, '5': base.sort - 75 }
        }
      };
      window.GM_setValue(`bydaytm-piles-${priorDate}~${priorCode}`, JSON.stringify(prior));
      window.GM_setValue(`bydaytm-piles-${targetDate}~${targetCode}`, JSON.stringify(target));
    }
  }, { date, code });
  const otherCode = (code.slice(0, 2) === 'FH' ? 'BH' : 'FH') + code.slice(-1);
  await host.locator('#shiftCode').selectOption(otherCode);
  await host.locator('#shiftCode').selectOption(code);

  await countsCollapse.click();
  assert.equal(await dayTable.isVisible(), true, 'Expand counts opens the full editable sheet');
  assert.equal(await countsCollapse.innerText(), 'Collapse counts');
  assert.deepEqual(await host.locator('#dayTable th').allTextContents(),
    ['Area', 'SOS', '2nd', '3rd', 'EOS'],
    'legacy MET sheets render only the regular count columns');
  assert.equal((await dayTable.innerText()).includes('777'), false,
    'legacy MET values are not carried into the regular count sheet');
  assert.ok((await wrap.boundingBox()).width > 900, 'the expanded Counts sheet uses the wide view');

  const firstCell = host.locator('#dayTable input[data-area="Inbound Dock"][data-slot="1"]').locator('..');
  const detailText = await firstCell.locator('.container-detail').innerText();
  assert.match(detailText, /2 Pallets/);
  assert.match(detailText, /1 Cart/);
  assert.match(detailText, /3 Totes/);
  assert.match(detailText, /1 Case/);

  await countsCollapse.click();
  assert.equal(await dayTable.isVisible(), false, 'Collapse counts swaps the full sheet for the summary');
  assert.equal(await compact.isVisible(), true, 'the compact progression summary appears');
  assert.equal(await countsCollapse.innerText(), 'Expand counts');
  const compactBox = await wrap.boundingBox();
  assert.ok(compactBox.width <= 540, 'compact mode uses the approved narrow floating window');
  const lastTabBox = await host.locator('#pageTabs button').last().boundingBox();
  assert.ok(lastTabBox.x + lastTabBox.width <= compactBox.x + compactBox.width,
    'all four tabs fit inside the compact window');
  const compactRow = host.locator('.compact-row').first();
  assert.match(await compactRow.innerText(), /Inbound Dock/);
  assert.match(await compactRow.innerText(), /6,075/);
  assert.match(await compactRow.innerText(), /-150|−150/);
  assert.equal(await compactRow.locator('svg polyline').count(), 1,
    'compact rows include progression sparklines');

  const dataHealth = host.locator('#dataHealthStrip');
  const opsSuggestions = host.locator('#opsSuggestions');
  assert.equal(await dataHealth.isVisible(), true,
    'Counts includes a compact live-data health strip');
  assert.match(await dataHealth.innerText(), /4\/4 counts/i);
  assert.match(await dataHealth.innerText(), /EOS complete/i);
  await host.locator('#opsTarget').fill('6000');
  await host.locator('#opsTiming').selectOption('eos');
  await host.locator('#opsThroughput').fill('750');
  await host.locator('#applyOpsTarget').click();
  assert.match(await opsSuggestions.innerText(), /6,000/,
    'the planner shows the operations target');
  assert.match(await opsSuggestions.innerText(), /12,945/,
    'the EOS plan uses the projected/latest EOS pile total');
  assert.match(await opsSuggestions.innerText(), /6,945/,
    'the planner calculates the required reduction');
  assert.match(await opsSuggestions.locator('.ops-staff > b').innerText(), /^13 PS$/i,
    'the staffing suggestion sums concurrent area posts with 5h 24m remaining in Nightshift');
  assert.match(await opsSuggestions.innerText(), /5h 24m remaining/i,
    'the staffing explanation shows the live shift time used');
  const locationPlan = opsSuggestions.locator('.ops-side-details');
  await locationPlan.locator('summary').click();
  await page.evaluate(() => window.__runPlannerMinute());
  assert.equal(await locationPlan.evaluate(el => el.open), true,
    'a live timer update keeps the opened location plan available');
  await page.evaluate(() => {
    window.__setTestNow('2026-09-23T06:00:00.000Z');
    window.__runPlannerMinute();
  });
  const laterPs = Number((await opsSuggestions.locator('.ops-staff > b').innerText()).match(/^\d+/)[0]);
  assert.ok(laterPs > 13,
    'PS staffing automatically rises as the countdown loses available time');
  assert.match(await opsSuggestions.innerText(), /4h 30m remaining/i);
  await page.evaluate(() => {
    window.__setTestNow('2026-09-23T05:06:00.000Z');
    window.__runPlannerMinute();
  });
  assert.match(await opsSuggestions.locator('.ops-staff > b').innerText(), /^13 PS$/i,
    'restoring the clock restores the matching staffing estimate');
  assert.match(await opsSuggestions.innerText(), /Inbound Dock/,
    'the suggestion ranks the highest-priority pile area');
  assert.match(await opsSuggestions.innerText(), /estimate only/i,
    'the staffing result is clearly labeled as an estimate');
  await host.locator('#copyOpsPlan').click();
  const copiedPlan = await page.evaluate(() => window.__clipboardText || '');
  assert.match(copiedPlan, /Target:\s*6,000/);
  assert.match(copiedPlan, /Required reduction:\s*6,945/);
  assert.match(copiedPlan, /Deploy:\s*13 PS/i);
  assert.match(copiedPlan, /5h 24m available/i);
  await wrap.screenshot({ path: screenshot(build, 'Operations-Timer') });
  await opsPlannerToggle.click();
  assert.equal(await opsPlannerBody.isVisible(), false,
    'the completed operations plan can be collapsed independently');
  assert.match(await opsPlannerToggle.innerText(), /6,000/,
    'the collapsed planner keeps the active target visible');

  await host.locator('#pageTabs button[data-page="handoff"]').click();
  assert.equal(await handoffPage.isVisible(), true, 'Shift Handoff opens as its own page');
  assert.equal(await countsPage.isVisible(), false);
  assert.ok((await wrap.boundingBox()).width <= 540, 'Shift Handoff stays in the compact window');
  assert.equal(await host.locator('#handoffSnapshot').isVisible(), true,
    'Shift Handoff shows its compact snapshot');
  assert.equal(await host.locator('#handoffTables').isVisible(), false,
    'the full handoff table stays hidden in compact mode');
  assert.match(await host.locator('#handoffSnapshot').innerText(), /11,325/);
  assert.match(await host.locator('#handoffSnapshot').innerText(), /13,495/);
  assert.match(await host.locator('#handoffSnapshot').innerText(), /\+2,170/);
  assert.match(await host.locator('#handoffSnapshot').innerText(), /Inbound Dock/);
  assert.equal(await forecast.isVisible(), true, 'Shift Handoff includes the next SOS forecast');
  assert.match(await forecast.innerText(), /Next shift handoff forecast/i);
  assert.match(await forecast.innerText(), /Current shift EOS[\s\S]*12,945/i,
    'the outbound forecast starts at the recorded EOS');
  assert.match(await forecast.innerText(), /Expected next SOS[\s\S]*13,245/i,
    'the next SOS uses the historical handoff change');
  assert.match(await forecast.innerText(), /Medium confidence/);
  assert.match(await forecast.innerText(), /5 matched shift pairs/);
  assert.match(await forecast.innerText(), /Previous shift EOS/i);
  assert.match(await forecast.innerText(), /Current shift SOS/i);
  assert.match(await forecast.innerText(), /Handoff gap/i);
  assert.match(await forecast.innerText(), /Operations target/i,
    'the handoff forecast carries the active operations target');
  assert.match(await forecast.innerText(), /13 PS/i,
    'the handoff forecast carries the staffing estimate');
  assert.equal(await host.locator('#handoffExpand').innerText(), 'Expand details');
  const compactForecast = await forecast.innerText();
  await host.locator('#handoffExpand').click();
  assert.equal(await forecast.isVisible(), true,
    'expanded Shift Handoff keeps the next-shift forecast visible');
  assert.equal(await forecast.innerText(), compactForecast,
    'expanding preserves the forecast and Operations Target information');
  assert.equal(await host.locator('#handoffTables').isVisible(), true,
    'expanded Shift Handoff also shows the full handoff table');
  await wrap.screenshot({ path: screenshot(build, 'Handoff-Expanded') });
  await host.locator('#handoffExpand').click();

  await host.locator('#pageTabs button[data-page="trend"]').click();
  assert.equal(await trendPage.isVisible(), true, 'Trend & Projection opens as the final page');
  assert.equal(await handoffPage.isVisible(), false);
  assert.ok((await wrap.boundingBox()).width <= 540, 'Trend & Projection stays in the compact window');
  assert.equal(await host.locator('#trendSnapshot').isVisible(), true,
    'Trend & Projection shows its compact snapshot');
  assert.equal(await trendForecast.isVisible(), true,
    'Trend & Projection shows the within-shift count forecast');
  assert.match(await trendForecast.innerText(), /Current shift count forecast/i);
  assert.match(await trendForecast.innerText(), /SOS[\s\S]*13,495[\s\S]*2nd[\s\S]*12,945[\s\S]*3rd[\s\S]*12,945[\s\S]*EOS[\s\S]*12,945/i,
    'the count forecast identifies actual totals in all four slots');
  assert.doesNotMatch(await trendForecast.innerText(), /Expected next SOS|Operations target/i,
    'next-shift planning stays in Shift Handoff');
  assert.equal(await host.locator('#dayChange').isVisible(), false,
    'the full progression table stays hidden in compact mode');
  assert.match(await host.locator('#trendSnapshot').innerText(), /Latest total/);
  assert.match(await host.locator('#trendSnapshot').innerText(), /Projected EOS/);
  assert.equal(await host.locator('#trendSnapshot svg').count(), 1,
    'the compact projection snapshot includes a trend chart');
  assert.equal(await host.locator('#trendExpand').innerText(), 'Expand details');

  await host.locator('#trendExpand').click();
  assert.ok((await wrap.boundingBox()).width > 900, 'Expand details opens the wide Trend view');
  assert.equal(await trendForecast.isVisible(), true,
    'the forecast remains visible in the expanded Trend view');
  assert.equal(await host.locator('#trendSnapshot').isVisible(), false);
  assert.equal(await host.locator('#dayChange').isVisible(), true,
    'the expanded Trend view includes count-over-count progression');
  assert.equal(await host.locator('#areaChart svg').count(), 1,
    'the expanded Trend view renders the full chart');

  const theme = host.locator('#themeToggle');
  assert.equal(await wrap.getAttribute('data-theme'), 'dark');
  await theme.click();
  assert.equal(await wrap.getAttribute('data-theme'), 'light');
  await host.locator('#pageTabs button[data-page="counts"]').click();
  await countsCollapse.click();
  assert.equal(await host.locator('.top #opsTimeRemaining').isVisible(), true,
    'the small header countdown remains visible when the planner is collapsed');
  const grip = host.locator('#resizeGrip');
  const beforeResize = await wrap.boundingBox();
  const gripBox = await grip.boundingBox();
  await page.mouse.move(gripBox.x + 12, gripBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(gripBox.x + 192, gripBox.y - 128, { steps: 8 });
  await page.mouse.up();
  const resized = await wrap.boundingBox();
  assert.ok(resized.width > beforeResize.width + 100, 'dragging the grip changes window width');
  assert.ok(resized.height < beforeResize.height - 80, 'dragging the grip changes window height');
  const savedSize = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-window-size')).compact);
  assert.ok(Math.abs(savedSize.width - resized.width) <= 1, 'custom width is persisted');
  assert.ok(Math.abs(savedSize.height - resized.height) <= 1, 'custom height is persisted');
  await countsCollapse.click();
  await countsCollapse.click();
  const remembered = await wrap.boundingBox();
  assert.ok(Math.abs(remembered.width - resized.width) <= 1 && Math.abs(remembered.height - resized.height) <= 1,
    'returning to the compact view restores its chosen dimensions');
  await minimize.click();
  assert.ok((await wrap.boundingBox()).height <= 64, 'custom size still minimizes to a slim bar');
  assert.equal(await host.locator('#opsTimeRemaining').isVisible(), true, 'the timer remains visible in the minimized bar');
  await minimize.click();
  assert.ok(Math.abs((await wrap.boundingBox()).height - resized.height) <= 1, 'restoring recovers the custom height');
  await page.setViewportSize({ width: 480, height: 640 });
  await page.waitForFunction(() => {
    const panel = document.querySelector('#pspiles-host')?.shadowRoot?.querySelector('#wrap');
    if (!panel) return false;
    const rect = panel.getBoundingClientRect();
    return rect.left >= 0 && rect.top >= 0 && rect.right <= 480 && rect.bottom <= 640;
  });
  const smallBox = await wrap.boundingBox();
  assert.ok(smallBox.x >= 0 && smallBox.y >= 0 && smallBox.x + smallBox.width <= 480 && smallBox.y + smallBox.height <= 640,
    'the resized window stays within a smaller viewport');
  assert.equal(await grip.isVisible(), true);
  await grip.dblclick();
  assert.equal(await wrap.getAttribute('data-sized'), null, 'double-click resets the custom dimensions');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await theme.click();
  await theme.click();
  await opsPlannerToggle.click();
  await wrap.screenshot({ path: screenshot(build, 'Header-Resize') });
  assert.deepEqual(pageErrors, [], 'the userscript runs without browser errors');

  await verifyFreshOpenPullsCurrentCounts(browser, source);
  await verifyLegacyPanelNeverPaints(browser, source);
  await verifyWeeklyCrewRotation(browser, source);
  await verifyCrewScheduleRepair(browser, source);
  await require('./shift-standings.spec.js').verifyShiftStandings(browser, source);
  await require('./discrepancies.spec.js').verifyDiscrepancies(browser, source);
  await require('./discrepancy-ledger.spec.js').verifyDiscrepancyLedger(browser, source);
  await require('./discrepancy-compact.spec.js').verifyDiscrepancyCompact(browser, source);
  await require('./discrepancy-source.spec.js').verifyDiscrepancySource(browser, source);
  await require('./discrepancy-months.spec.js').verifyDiscrepancyMonths(browser, source);
  await require('./history-pull.spec.js').verifyHistoryPull(browser, source);
  const controls = require('./met-history-controls.spec.js');
  await controls.verifyMetUrgency(browser, source);
  await controls.verifyHistoryPresets(browser, source);
  await require('./rank-navigation.spec.js').verifyRankNavigation(browser, source);
  await require('./palette-theme.spec.js').verifyPalettes(browser, source);
  await browser.close();
  console.log('PS Piles UI, live planner timer, refresh pull, and regression checks passed.');
}

main().catch(async error => {
  console.error(error);
  if (activeBrowser) await activeBrowser.close().catch(() => {});
  process.exitCode = 1;
});
