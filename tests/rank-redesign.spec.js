// The live Rank dashboard and chat export must use saved completed shifts, not mock numbers.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');

async function main() {
  const browser = await chromium.launch({ headless: true, acceptDownloads: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1100 }, acceptDownloads: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const NativeDate = Date;
      const now = NativeDate.parse('2026-10-12T15:00:00Z');
      window.Date = class extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      };
      const values = new Map([
        ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'true'],
        ['bydaytm-theme', '"dark"'], ['bydaytm-crew-split-week-fixed', 'true']
      ]);
      function put(date, code, eolFrom, eolTo, jpFrom, jpTo) {
        values.set(`bydaytm-piles-${date}~${code}`, JSON.stringify({ config: { counts: 4 }, areas: {
          EOL: { '1': eolFrom, '4': eolTo }, Jackpot: { '1': jpFrom, '4': jpTo }
        } }));
      }
      // Selected week: FHD/BHN tie at 450 cleared; BHD has +400 net growth.
      put('2026-10-04', 'FHD', 1000, 500, 100, 150); // EOL +500, Jackpot -50.
      put('2026-10-05', 'FHN', 1000, 800, 100, 100); // +200.
      put('2026-10-06', 'BHD', 1000, 1100, 100, 400); // EOL -100, Jackpot -300.
      put('2026-10-07', 'BHN', 1000, 600, 100, 50);  // +450.
      // Previous completed month: BHN has the best average, 400 / shift.
      put('2026-09-05', 'FHD', 1000, 700, 100, 100);
      put('2026-09-06', 'FHN', 1000, 800, 100, 100);
      put('2026-09-07', 'BHD', 1000, 900, 100, 100);
      put('2026-09-08', 'BHN', 1000, 600, 100, 100);
      put('2026-09-09', 'BHN', 1000, 600, 100, 100);
      // Every November crew clears overall, but Jackpot grows on three of
      // them. Clearance elsewhere must not erase measured generation.
      put('2026-11-01', 'FHD', 1000, 500, 100, 150);
      put('2026-11-02', 'FHN', 1000, 600, 100, 300);
      put('2026-11-03', 'BHD', 1000, 900, 100, 100);
      put('2026-11-04', 'BHN', 1000, 700, 100, 180);
      put('2026-11-09', 'FHN', 1000, 1600, 100, 100); // Building ends +600.
      put('2026-11-16', 'FHN', 1000, 700, 100, 100);  // Clears with no growing area.
      values.set('bydaytm-piles-2026-10-08~FHD', JSON.stringify({ config: { counts: 4 }, areas: {
        EOL: { '1': 500, '3': 100 }
      } })); // In progress; must not change the winner or main area.
      window.__copiedRank = null;
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => [...values.keys()];
      window.GM_setClipboard = text => { window.__copiedRank = text; };
      window.GM_registerMenuCommand = () => {};
    });
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
    }));
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    const source = fs.readFileSync(SCRIPT, 'utf8');
    const build = source.match(/@version\s+(\S+)/)[1];
    await page.addScriptTag({ content: source });
    const host = page.locator('#pspiles-host');
    await host.locator('#pageTabs button[data-page="rank"]').click();
    await host.locator('#standingsDate').fill('2026-10-05');
    await host.locator('#standingsDate').dispatchEvent('change');

    assert.match(await host.locator('#rankWeekLeader').innerText(), /FH Days.*BH Nights.*450/s,
      'tied weekly clearance leaders share the spotlight');
    assert.match(await host.locator('#rankMonthLeader').innerText(), /BH Nights.*400.*2 completed/s,
      'the monthly leader uses total clearance divided by complete shifts');
    assert.match(await host.locator('#rankGeneratedLeader').innerText(), /Piles decreased.*-700.*4 completed/s,
      'the building change is EOS minus SOS across every completed shift');
    assert.equal(await host.locator('#rankGeneratedLeader').getAttribute('data-tone'), 'good');
    assert.match(await host.locator('#rankGeneratedLeader').innerText(), /Area of concern.*Jackpot.*2 of 4 crews.*\+350/s,
      'the area of concern is the area growing on the most crews');
    assert.match(await host.locator('#rankGrowthDriver').innerText(), /Jackpot.*2 of 4 crews.*\+350/s);
    assert.match(await host.locator('#rankShareCard').innerText(), /Net PS change.*-700.*decreased/s);
    assert.match(await host.locator('#rankMainArea').innerText(), /EOL.*1,000/s,
      'main area sums net clearance across every completed crew shift');
    assert.match(await host.locator('#rankShareCard').innerText(), /4 completed weekly shifts.*5 completed monthly shifts/s);
    assert.equal(await host.locator('#rankCrewRows .rank-crew-open').count(), 4);
    await host.locator('#rankCrewRows .rank-crew-open[data-crew="BHD"]').click();
    assert.match(await host.locator('#standingsDetail').innerText(), /BH Days.*Shift metrics/s,
      'the redesigned crew row keeps the existing detail view');
    await host.locator('#rankReturn').click();
    await host.locator('#rankDashboard').screenshot({ path: screenshot(build, 'Rank-Redesign') });
    await host.locator('#rankShare').screenshot({ path: screenshot(build, 'Rank-Share') });

    await host.locator('#copyRankShare').click();
    const copied = await page.evaluate(() => window.__copiedRank);
    assert.match(copied, /FH Days \/ BH Nights.*450.*BH Nights.*400.*-700.*decreased.*Jackpot.*\+350.*EOL.*1,000/s);
    assert.doesNotMatch(copied, /illustrative|mock|associate name/i);
    const downloadPromise = page.waitForEvent('download');
    await host.locator('#saveRankSharePng').click();
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /PS-Piles-Rank-.*\.png$/);
    const bytes = fs.readFileSync(await download.path());
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'share image is a PNG');

    await host.locator('#rankShareMonth').selectOption('2026-10');
    assert.match(await host.locator('#rankMonthLeader').innerText(), /FH Days.*BH Nights.*450/s,
      'the independent monthly selector updates the average leader');
    await host.locator('#standingsDate').fill('2026-11-02');
    await host.locator('#standingsDate').dispatchEvent('change');
    assert.match(await host.locator('#rankGeneratedLeader').innerText(), /Piles decreased.*-970.*Jackpot.*3 of 4 crews.*\+330/s,
      'positive area growth is reported even when every crew clears overall');
    assert.doesNotMatch(await host.locator('#rankGeneratedLeader').innerText(), /No net|FH |BH /,
      'the change card reports the building, not a crew');
    assert.match(await host.locator('#rankShareCard').innerText(), /Net PS change.*-970.*decreased/s);
    assert.match(await host.locator('#rankGrowthDriver').innerText(), /Jackpot.*3 of 4 crews.*\+330/s);
    await host.locator('#copyRankShare').click();
    assert.match(await page.evaluate(() => window.__copiedRank), /-970.*decreased.*Jackpot.*\+330/s);
    await host.locator('#standingsDate').fill('2026-11-09');
    await host.locator('#standingsDate').dispatchEvent('change');
    assert.match(await host.locator('#rankGeneratedLeader').innerText(), /Piles increased.*\+600.*EOL.*1 of 1 crew .*\+600/s,
      'a week that ends with more piles reads as an increase');
    assert.equal(await host.locator('#rankGeneratedLeader').getAttribute('data-tone'), 'bad');
    await host.locator('#standingsDate').fill('2026-11-16');
    await host.locator('#standingsDate').dispatchEvent('change');
    assert.match(await host.locator('#rankGeneratedLeader').innerText(), /Piles decreased.*-300.*No area grew/s);
    assert.match(await host.locator('#rankGrowthDriver').innerText(), /No area grew/);
    await host.locator('#standingsDate').fill('2026-10-18');
    await host.locator('#standingsDate').dispatchEvent('change');
    assert.match(await host.locator('#rankWeekLeader').innerText(), /No completed shifts/i);
    assert.match(await host.locator('#rankMainArea').innerText(), /No completed shifts/i);
    assert.match(await host.locator('#rankShareCard').innerText(), /No completed shifts/i);

    // All weeks (month) keeps the redesigned dashboard as the face of Rank.
    await host.locator('#standingsDate').fill('2026-11-16');
    await host.locator('#standingsDate').dispatchEvent('change');
    await host.locator('#standingsWeek').selectOption('month');
    assert.equal(await host.locator('#rankClassicDetails').evaluate(el => el.open), false,
      'the monthly view no longer opens the legacy cards');
    assert.equal(await host.locator('#rankDashboard').isVisible(), true);
    assert.equal(await host.locator('#rankGlanceTitle').innerText(), 'Month at a glance');
    assert.equal(await host.locator('#rankAxisTitle').innerText(), 'Monthly net pile movement');
    assert.match(await host.locator('#rankWeekRange').innerText(), /2026-11-01.*2026-11-30.*6 completed/s);
    assert.match(await host.locator('#rankWeekLeader').innerText(), /most cleared · month.*FH Days.*450/si);
    assert.match(await host.locator('#rankMonthLeader').innerText(), /November 2026.*FH Days.*450/si,
      'the month view compares the selected month first');
    assert.match(await host.locator('#rankGeneratedLeader').innerText(),
      /net ps change · month.*Piles decreased.*-670.*6 completed.*Jackpot.*3 of 4 crews.*\+330/si);
    assert.match(await host.locator('#rankWeekAxis').innerText(), /FH Nights.*-100/s,
      'crew movement covers every completed shift in the month');
    assert.match(await host.locator('#rankCrewRows').innerText(), /FH Nights.*-100.*3 completed/s);
    assert.match(await host.locator('#rankShareCard').innerText(),
      /monthly recognition.*November 2026 rank recap.*Month cleared.*FH Days.*450.*-670.*6 completed monthly shifts/si);
    await host.locator('#copyRankShare').click();
    assert.match(await page.evaluate(() => window.__copiedRank),
      /Monthly rank update\nNovember 2026\nMost cleared this month: FH Days.*-670.*Main area of the month: EOL/s);
    await host.locator('#rankDashboard').screenshot({ path: screenshot(build, 'Rank-Redesign-Month') });
    await host.locator('#rankShareMonth').selectOption('2026-09');
    await host.locator('#standingsRankBy').selectOption('average');
    assert.match(await host.locator('#rankMonthLeader').innerText(), /September 2026.*BH Nights.*400/si,
      'a chosen comparison month survives re-ranking the same month');
    assert.match(await host.locator('#rankShareCard').innerText(), /6 completed monthly shifts · 5 in September 2026/);
    await host.locator('#rankCrewRows .rank-crew-open[data-crew="FHN"]').click();
    assert.match(await host.locator('#standingsDetail').innerText(), /FH Nights.*Shift metrics/s);
    await host.locator('#rankReturn').click();
    await host.locator('#standingsWeek').selectOption('2026-11-15');
    assert.equal(await host.locator('#rankGlanceTitle').innerText(), 'Week at a glance');
    assert.match(await host.locator('#rankGeneratedLeader').innerText(), /net ps change · week.*-300/si);
    assert.deepEqual(errors, []);
    await page.close();
  } finally { await browser.close(); }
  console.log('Rank redesign and group chat export checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
