// Consumer-level checks for the shipped month -> week -> date controls and report requests.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');
const { openControls } = require('./met-history-controls.spec.js');

async function verifyRankNavigation(browser, source) {
  // Catches stale week lists, ambiguous boundary weeks, unsynchronized dates and wrong pull scopes.
  const { page, host, errors, requests, setActiveDate } = await openControls(browser, source, '2026-09-28T03:00:00Z');
  setActiveDate('2026-09-27');
  try {
    await host.locator('#pageTabs button[data-page="rank"]').click();
    assert.equal(await host.locator('#standingsMonth').count(), 1, 'Rank starts with the approved calendar-month dropdown');
    const month = host.locator('#standingsMonth'), week = host.locator('#standingsWeek');
    const date = host.locator('#standingsDate'), coverage = host.locator('#standingsCoverage');
    const pullWeek = host.locator('#pullStandingsWeek'), pullMonth = host.locator('#pullStandingsMonth');
    assert.equal(await month.inputValue(), '2026-09');
    assert.match(await month.locator('option:checked').innerText(), /September 2026/);
    assert.deepEqual(await week.locator('option').evaluateAll(elements => elements.map(el => el.value)),
      ['month', '2026-08-30', '2026-09-06', '2026-09-13', '2026-09-20', '2026-09-27'],
      'September lists all touching Sunday-Saturday weeks, not arbitrary seven-day month chunks');
    await week.selectOption('2026-09-20');
    assert.equal(await date.inputValue(), '2026-09-20', 'week selection moves Date into the selected week');
    await date.fill('2026-09-23');
    await date.dispatchEvent('change');
    assert.equal(await week.inputValue(), '2026-09-20', 'Date selects its calendar week');
    assert.equal(await month.inputValue(), '2026-09');
    assert.match(await coverage.innerText(), /2026-09-20.*2026-09-26/);
    await week.selectOption('2026-08-30');
    assert.equal(await date.inputValue(), '2026-09-01', 'a boundary week keeps Date inside the chosen month');
    assert.equal(await month.inputValue(), '2026-09', 'choosing September week 1 does not jump Month to August');
    assert.match(await coverage.innerText(), /2026-08-30.*2026-09-05/);
    await week.selectOption('month');
    assert.equal(await pullWeek.isEnabled(), false, 'All weeks is monthly mode, not an ambiguous weekly pull');
    assert.equal(await pullMonth.isEnabled(), true);
    assert.match(await coverage.innerText(), /2026-09-01.*2026-09-30/);

    await date.fill('2024-02-29');
    await date.dispatchEvent('change');
    assert.equal(await month.inputValue(), '2024-02', 'Date can navigate to an older month beyond the default choices');
    assert.equal(await week.inputValue(), '2024-02-25');
    assert.deepEqual(await week.locator('option').evaluateAll(elements => elements.map(el => el.value)),
      ['month', '2024-01-28', '2024-02-04', '2024-02-11', '2024-02-18', '2024-02-25']);
    await date.fill('2026-01-31');
    await date.dispatchEvent('change');
    await month.selectOption('2026-02');
    assert.equal(await date.inputValue(), '2026-02-28', 'month changes clamp a 31st to the last valid day');
    await month.selectOption('2026-05');
    assert.deepEqual(await week.locator('option').evaluateAll(elements => elements.map(el => el.value)),
      ['month', '2026-04-26', '2026-05-03', '2026-05-10', '2026-05-17', '2026-05-24', '2026-05-31'],
      'six-week months include the last boundary week');

    async function checkPull(button, start, end, total) {
      requests.length = 0;
      await button.click();
      await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
        .querySelector('#historyStatus').dataset.state === 'complete', null, { timeout: 60000 });
      assert.equal(requests.length, total, 'pull checks exactly both shifts and four counts in the available date range');
      assert.equal(requests[0].date, start);
      assert.equal(requests[requests.length - 1].date, end);
      assert.equal(requests.every(r => r.date >= start && r.date <= end), true, 'no reports outside the requested period');
    }
    await month.selectOption('2026-09');
    await week.selectOption('2026-09-20');
    await date.fill('2026-09-23');
    await date.dispatchEvent('change');
    await checkPull(pullWeek, '2026-09-20', '2026-09-26', 56);
    assert.equal(await week.inputValue(), '2026-09-20');
    assert.equal(await date.inputValue(), '2026-09-23', 'Pull week preserves the selected date');
    await checkPull(pullMonth, '2026-09-01', '2026-09-27', 216);
    assert.equal(await week.inputValue(), 'month', 'Pull month switches the comparison to All weeks');
    assert.equal(await date.inputValue(), '2026-09-23', 'Pull month preserves the date within that month');
    await week.selectOption('2026-08-30');
    await checkPull(pullWeek, '2026-08-30', '2026-09-05', 56);
    assert.equal(await month.inputValue(), '2026-09', 'pulling a boundary week keeps the requested month');
    await week.selectOption('2026-09-27');
    await checkPull(pullWeek, '2026-09-27', '2026-09-27', 8);
    await date.fill('2026-10-04');
    await date.dispatchEvent('change');
    requests.length = 0;
    await pullWeek.click();
    assert.equal(requests.length, 0, 'future weeks are not fetched');
    assert.match(await host.locator('#historyStatus').innerText(), /not started|future/i);
    await pullMonth.click();
    assert.equal(requests.length, 0, 'future months are not fetched');
    await date.fill('');
    await date.dispatchEvent('change');
    await pullWeek.click();
    assert.equal(await host.locator('#historyStatus').getAttribute('data-state'), 'error', 'blank Date is rejected before a weekly pull');
    assert.equal(requests.length, 0);

    await date.fill('2026-09-20');
    await date.dispatchEvent('change');
    await host.locator('#historyTools summary').click();
    assert.match(await host.locator('#historyTools summary').innerText(), /More history/);
    const presets = await host.locator('#historyPreset option').allTextContents();
    for (const label of ['This week', 'Last week', 'This month', 'Last 2 months', 'Last 3 months', 'Last 4 months']) {
      assert.equal(presets.includes(label), true, `${label} shortcut is preserved`);
    }
    await host.locator('#historyTools summary').click();
    await page.setViewportSize({ width: 380, height: 1000 });
    const bounds = await host.locator('#wrap').boundingBox();
    for (const selector of ['#standingsMonth', '#standingsWeek', '#standingsDate', '#pullStandingsWeek', '#pullStandingsMonth']) {
      const box = await host.locator(selector).boundingBox();
      assert.ok(box.x >= bounds.x && box.x + box.width <= bounds.x + bounds.width,
        `${selector} fits inside the small floating window`);
    }
    assert.equal(await pullMonth.isVisible(), true, 'both pull actions remain visible in compact mode');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

module.exports = { verifyRankNavigation };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    await verifyRankNavigation(browser, fs.readFileSync(SCRIPT, 'utf8'));
    console.log('Rank month, week, date and pull controls passed.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
