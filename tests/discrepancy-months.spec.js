// The By shift and month sub-tab: every saved month, flagged handoffs per shift, and the way back to the list.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const { openControls } = require('./met-history-controls.spec');

async function verifyDiscrepancyMonths(browser, source) {
  const { page, host, errors, requests } = await openControls(browser, source, '2026-10-05T15:00:00Z');
  try {
    await page.evaluate(() => {
      window.__gmValues.clear();
      window.GM_setValue('bydaytm-theme', '"dark"'); // keeps the theme button's next step at light
      const save =(date, code, sos, eos) => window.GM_setValue(`bydaytm-piles-${date}~${code}`, JSON.stringify({
        config: { counts: 4 }, areas: { Sort: { '1': sos, '4': eos } }
      }));
      // Days hands off 1,000; Nights starts `gap` higher and ends back at 1,000, so the next morning matches.
      const pair = (date, half, gap) => { save(date, half + 'D', 1000, 1000); save(date, half + 'N', 1000 + gap, 1000); };
      pair('2026-08-10', 'BH', 6000); pair('2026-08-11', 'BH', 5000); pair('2026-08-12', 'BH', 4500);
      save('2026-08-13', 'FHD', 4000, 4000); // BH Nights hands 1,000 to an FH Days SOS of 4,000
      pair('2026-09-01', 'FH', 10000); pair('2026-09-02', 'FH', 3000); pair('2026-09-03', 'BH', 2000);
      pair('2026-06-15', 'FH', 2000); // an older month, with July never pulled in between
      save('2026-10-05', 'FHD', 1000, 1000); // a saved month with no handoff compared yet
    });
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    const review = host.locator('#discrepanciesPage'), section = host.locator('#discrepancyMonthly');
    const table = host.locator('#discrepancyMonthlyTable'), ledger = host.locator('#discrepancyLedger');
    const view = name => review.locator(`.sub-tab[data-view="${name}"]`);
    assert.equal(await section.isVisible(), false, 'the list is the sub-tab shown first');
    assert.equal(await table.innerHTML(), '', 'saved months are only read once their sub-tab is opened');
    await view('months').click();
    assert.deepEqual([await view('months').getAttribute('aria-selected'), await section.isVisible(), await ledger.isVisible(),
      await host.locator('#discrepancyMonth').isVisible(), await host.locator('#discrepancyCoverage').isVisible()],
      ['true', true, false, false, false], 'the sub-tab covers every saved month, so the period controls step aside');
    const rows = () => table.locator('tr').evaluateAll(trs => trs.map(tr =>
      [...tr.cells].map(cell => cell.innerText.replace(/\s+/g, ' ').trim())));
    assert.deepEqual(await rows(), [
      ['Month', 'All shifts', 'FH Days', 'FH Nights', 'BH Days', 'BH Nights'],
      ['Sep 2026', '3 of 5 15,000 piles', '2 of 3 13,000 piles', '2 of 4 13,000 piles', '1 of 2 2,000 piles', '1 of 1 2,000 piles'],
      ['Aug 2026', '4 of 6 18,500 piles', '1 of 1 3,000 piles', '—', '3 of 5 15,500 piles', '4 of 6 18,500 piles'],
      ['Jul 2026: no counts saved to compare'],
      ['Jun 2026', '1 of 1 2,000 piles', '1 of 1 2,000 piles', '1 of 1 2,000 piles', '—', '—'],
      ['All months', '8 of 12 35,500 piles', '4 of 5 18,000 piles', '3 of 5 15,000 piles', '4 of 7 17,500 piles', '5 of 7 20,500 piles']
    ], 'each saved month lists flagged handoffs out of those compared for every shift, newest first, and names the months skipped');
    assert.deepEqual(await table.locator('tbody tr, tfoot tr').evaluateAll(trs => trs.map(tr =>
      [...tr.cells].slice(1).map(cell => cell.dataset.top || ''))), [
      ['', 'month', 'month', '', ''], ['all', '', '', '', 'all'], [], ['', 'month', 'month', '', ''], ['', '', '', '', 'all']
    ], 'the most that month is marked, and the most overall for a shift-month, a month and a shift');
    assert.equal((await host.locator('#discrepancyMonthlyVerdict').innerText()).replace(/\s+/g, ' '),
      'Most in one month: BH Nights in August 2026 · 4 flagged handoffs · 18,500 piles. ' +
      'Most overall: BH Nights · 5 flagged across 3 months. Biggest month: August 2026 · 4 flagged handoffs.');
    const colors = await table.evaluate(el => {
      const bg = selector => getComputedStyle(el.querySelector(selector)).backgroundColor;
      return [bg('td[data-top="all"]'), bg('td[data-top="month"]'), bg('tbody td:not([data-top])')];
    });
    assert.equal(new Set(colors).size, 3, 'the most overall, the most that month and the rest are told apart');
    assert.equal(await table.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'the table fits the default window');
    const build = source.match(/@version\s+(\S+)/)[1];
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancy-Months-Dark') });
    await host.locator('#themeToggle').click();
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancy-Months-Light') });

    // A figure opens its month and shift in the Handoffs sub-tab, largest change first.
    await table.locator('.monthly-cell[data-month="2026-08"][data-shift="BHN"]').click();
    assert.deepEqual([await host.locator('#discrepancyMonth').inputValue(), await host.locator('#discrepancyWeek').inputValue(),
      await host.locator('#discrepancyShiftFilter').inputValue(), await host.locator('#discrepancyOrder').inputValue()],
      ['2026-08', 'month', 'BHN', 'size']);
    const count = name => review.locator(`[data-audit-filter="${name}"]`).getAttribute('data-count');
    assert.deepEqual([await count('open'), await count('done')], ['4', '0'],
      'the figure equals Need explanation plus Explained for that month and shift');
    assert.deepEqual(await ledger.locator('.audit-item').evaluateAll(els => els.slice(0, 4).map(el => Number(el.dataset.magnitude))),
      [6000, 5000, 4500, 3000]);
    assert.deepEqual([await view('handoffs').getAttribute('aria-selected'), await ledger.isVisible(), await section.isVisible(),
      await host.locator('#discrepancyMonth').isVisible()], ['true', true, false, true], 'the list replaces the table');
    await view('months').click();
    await table.locator('.monthly-cell[data-month="2026-09"][data-shift="all"]').click();
    assert.deepEqual([await host.locator('#discrepancyMonth').inputValue(), await host.locator('#discrepancyShiftFilter').inputValue(),
      await count('open')], ['2026-09', 'all', '3']);

    // A corrected count is no longer a discrepancy the next time the tab is shown.
    await page.evaluate(() => {
      const key = 'bydaytm-piles-2026-09-02~FHN', sheet = JSON.parse(window.GM_getValue(key));
      sheet.areas.Sort['1'] = 1000;
      window.GM_setValue(key, JSON.stringify(sheet));
    });
    await host.locator('#pageTabs button[data-page="counts"]').click();
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    await view('months').click();
    assert.deepEqual((await rows())[1].slice(0, 3), ['Sep 2026', '2 of 5 12,000 piles', '1 of 3 10,000 piles'],
      'the figures follow the saved counts');

    // Quarter rank: places by discrepancies, each with the handoff that weighs most for that shift.
    await view('quarters').click();
    const quarter = host.locator('#discrepancyQuarterPick'), rank = host.locator('#discrepancyQuarterRank');
    assert.deepEqual(await quarter.locator('option').allInnerTexts(), ['Q4 2026 · Oct–Dec · so far', 'Q3 2026 · Jul–Sep',
      'Q2 2026 · Apr–Jun', 'Q1 2026 · Jan–Mar', 'Q4 2025 · Oct–Dec', 'Q3 2025 · Jul–Sep', 'Q2 2025 · Apr–Jun', 'Q1 2025 · Jan–Mar'],
      'the last eight quarters can be chosen, pulled or not');
    assert.equal(await quarter.inputValue(), '2026-Q3', 'opens on the newest quarter with a handoff compared');
    assert.equal(await host.locator('#discrepancyMonth').isVisible(), false, 'the period controls step aside here too');
    const places = () => rank.locator('li').evaluateAll(items => items.map(li => [li.dataset.code,
      li.querySelector('.severity-badge').textContent, li.querySelector('h4').textContent,
      li.querySelector('p') ? li.querySelector('p').textContent : '',
      li.querySelector('.quarter-biggest') ? li.querySelector('.quarter-biggest').textContent : '']));
    assert.deepEqual(await places(), [
      ['BHN', '1st', 'BH Nights 5 of 7 handoffs flagged · 20,500 piles', '1 handed off · 4 received',
        'Biggest: Sort +6,000 · Mon, Aug 10 · BH Days → BH Nights · Needs explanation'],
      ['BHD', '2nd', 'BH Days 4 of 7 handoffs flagged · 17,500 piles', '4 handed off · 0 received',
        'Biggest: Sort +6,000 · Mon, Aug 10 · BH Days → BH Nights · Needs explanation'],
      ['FHD', '3rd', 'FH Days 2 of 4 handoffs flagged · 13,000 piles', '1 handed off · 1 received',
        'Biggest: Sort +10,000 · Tue, Sep 1 · FH Days → FH Nights · Needs explanation'],
      ['FHN', '4th', 'FH Nights 1 of 4 handoffs flagged · 10,000 piles', '0 handed off · 1 received',
        'Biggest: Sort +10,000 · Tue, Sep 1 · FH Days → FH Nights · Needs explanation']
    ], 'most discrepancies first, by flagged handoffs and then piles, each with its biggest discrepancy');
    assert.deepEqual(await rank.locator('li').evaluateAll(items => items.map(li => li.dataset.severity)), ['red', 'orange', 'yellow', 'none']);
    assert.equal((await host.locator('#discrepancyQuarterVerdict').innerText()).replace(/\s+/g, ' '),
      'Q3 2026 · Jul–Sep: most discrepancies, BH Nights · 5 flagged handoffs · 20,500 piles. ' +
      'Not pulled yet: Jul. Use Pull quarter to fetch it.', 'a month of the quarter with no counts saved is named');
    assert.equal(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'the ranking fits the default window');
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancy-Quarter-Light') });
    await quarter.selectOption('2026-Q2');
    assert.deepEqual((await places()).map(place => place.slice(0, 2)), [['FHD', '1st'], ['FHN', '1st'], ['BHD', '—'], ['BHN', '—']],
      'equal figures share a place; a shift with no handoff compared is not placed');
    await quarter.selectOption('2026-Q4');
    assert.equal(await host.locator('#discrepancyQuarterVerdict').innerText(), 'No handoffs compared in Q4 2026 · Oct–Dec · so far.');
    await quarter.selectOption('2026-Q3');
    // The biggest discrepancy opens in Handoffs, expanded and in view.
    await rank.locator('li[data-code="BHN"] .quarter-biggest').click();
    const opened = ledger.locator('.audit-item[data-record="2026-08-10~BHD>2026-08-10~BHN"]');
    assert.deepEqual([await view('handoffs').getAttribute('aria-selected'), await host.locator('#discrepancyMonth').inputValue(),
      await host.locator('#discrepancyShiftFilter').inputValue(), await opened.evaluate(el => el.open)], ['true', '2026-08', 'BHN', true]);
    assert.equal(await opened.evaluate(el => {
      const box = el.getBoundingClientRect(), main = el.closest('main').getBoundingClientRect();
      return box.top >= main.top - 1 && box.top < main.bottom;
    }), true, 'the opened handoff is brought into view');
    await view('quarters').click();
    assert.equal(await quarter.inputValue(), '2026-Q3', 'the quarter chosen stays chosen');
    // Pull quarter fetches the quarter chosen, through the next morning for its last night handoff.
    await quarter.selectOption('2025-Q1');
    assert.equal((await host.locator('#discrepancyQuarterVerdict').innerText()).replace(/\s+/g, ' '),
      'No handoffs compared in Q1 2025 · Jan–Mar. Not pulled yet: Jan, Feb, Mar. Use Pull quarter to fetch them.');
    const pullQuarter = host.locator('#pullDiscrepancyQuarter'), cancelQuarter = host.locator('#cancelDiscrepancyQuarter');
    assert.deepEqual([await pullQuarter.isVisible(), await pullQuarter.isEnabled(), await cancelQuarter.isVisible()], [true, true, false]);
    requests.length = 0;
    await pullQuarter.click();
    for (let i = 0; i < 100 && !requests.length; i++) await page.waitForTimeout(50);
    assert.deepEqual(requests[0], { date: '2025-01-01', shift: 'Days', n: '1' }, 'the pull starts on the first day of the quarter');
    assert.match(await host.locator('#discrepancyPullStatus').innerText(), /^2025-01-01 → 2025-04-01 · /,
      'progress shows the quarter and the following morning');
    assert.deepEqual([await pullQuarter.isDisabled(), await cancelQuarter.isVisible(), await quarter.isDisabled()], [true, true, true]);
    await cancelQuarter.click();
    await host.locator('#discrepancyPullStatus').filter({ hasText: 'Cancelled' }).waitFor();
    assert.deepEqual([await pullQuarter.isEnabled(), await cancelQuarter.isVisible(), await quarter.inputValue()], [true, false, '2025-Q1'],
      'cancelling keeps the quarter on screen and allows another pull');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
module.exports = { verifyDiscrepancyMonths };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try { await verifyDiscrepancyMonths(browser, fs.readFileSync(SCRIPT, 'utf8')); console.log('Discrepancy month checks passed.'); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
