// The audit list: period controls, status totals as filters, ordering, and reviewing a handoff in place.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const { openControls } = require('./met-history-controls.spec');

async function verifyDiscrepancyLedger(browser, source) {
  const { page, host, errors } = await openControls(browser, source, '2026-10-05T15:00:00Z');
  try {
    await page.evaluate(() => {
      window.__gmValues.clear();
      function pair(day, shift, gap) {
        const date = '2026-09-' + String(day).padStart(2, '0');
        const from = gap < 0 ? 10000 : 1000;
        for (const [code, sos, eos] of [[shift + 'D', 1000, from], [shift + 'N', from + gap, 1000]]) {
          window.GM_setValue(`bydaytm-piles-${date}~${code}`, JSON.stringify({
            config: { counts: 4 }, areas: { Sort: { '1': sos, '4': eos } }
          }));
        }
      }
      [10000, 9000, 8000, 7000, 6000, 5000, 4999, 3000, 2999, 1500, 1499].forEach((gap, i) => pair(i + 1, 'FH', gap));
      pair(12, 'BH', 10000); pair(13, 'FH', -5000);
      window.GM_setValue('bydaytm-piles-2023-04-15~FHD', JSON.stringify({
        config: { counts: 4 }, areas: { Sort: { '1': 1000, '4': 1000 } }
      }));
    });
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    const review = host.locator('#discrepanciesPage'), ledger = host.locator('#discrepancyLedger');
    const items = ledger.locator('.audit-item');
    const item = id => ledger.locator(`.audit-item[data-record^="2026-09-${id}>"]`);
    const totals = async () => (await review.locator('.audit-stat').allInnerTexts()).map(text => text.replace(/\s+/g, ' '));
    const tile = name => review.locator(`[data-audit-filter="${name}"]`);
    const month = host.locator('#discrepancyMonth');
    assert.equal(await month.count(), 1, 'discrepancies provides a named month picker like Rank');
    assert.equal(await month.locator('option[value="2023-04"]').innerText(), 'April 2023', 'older saved months remain selectable');
    const monthOptions = await month.locator('option').evaluateAll(els => els.map(el => [el.value, el.textContent]));
    await host.locator('#pageTabs button[data-page="rank"]').click();
    assert.deepEqual(await host.locator('#standingsMonth option').evaluateAll(els => els.map(el => [el.value, el.textContent])),
      monthOptions, 'Rank and Discrepancies share the same labeled month choices');
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    // Opens on the latest handoff; the two step buttons walk back and forward one period at a time.
    assert.match(await host.locator('#discrepancyCoverage').innerText(), /2026-10-04 → 2026-10-10/);
    assert.equal(await host.locator('#discrepancyLater').isDisabled(), true);
    await host.locator('#discrepancyEarlier').click();
    assert.match(await host.locator('#discrepancyCoverage').innerText(), /2026-09-27 → 2026-10-03/);
    assert.equal(await month.inputValue(), '2026-09');
    await host.locator('#discrepancyLater').click();
    assert.equal(await host.locator('#discrepancyDate').inputValue(), '2026-10-04');
    // Month, Week and Date work as on Rank: pick a month, then go through it week by week.
    const week = host.locator('#discrepancyWeek'), coverage = host.locator('#discrepancyCoverage');
    assert.deepEqual(await week.locator('option').evaluateAll(els => els.map(el => [el.value, el.textContent])),
      await (async () => {
        await host.locator('#pageTabs button[data-page="rank"]').click();
        await host.locator('#standingsDate').fill('2026-10-04');
        await host.locator('#standingsDate').dispatchEvent('change');
        const rank = await host.locator('#standingsWeek option').evaluateAll(els => els.map(el => [el.value, el.textContent]));
        await host.locator('#pageTabs button[data-page="discrepancies"]').click();
        return rank;
      })(), 'Rank and Discrepancies list the same weeks for a month');
    assert.equal(await week.evaluate(el => el.selectedOptions[0].textContent), 'Week 2 · Oct 4–10');
    await week.selectOption('2026-09-27');
    assert.match(await coverage.innerText(), /2026-09-27 → 2026-10-03/);
    assert.deepEqual([await month.inputValue(), await host.locator('#discrepancyDate').inputValue()], ['2026-10', '2026-10-01'],
      'a first week that starts in the previous month stays in the chosen month');
    assert.equal(await host.locator('#pullDiscrepancies').isEnabled(), true);
    await week.selectOption('month');
    assert.match(await coverage.innerText(), /2026-10-01 → 2026-10-31/);
    await month.selectOption('2026-09');
    assert.equal(await week.inputValue(), 'month', 'choosing a month shows all of its weeks');
    assert.match(await coverage.innerText(), /2026-09-01 → 2026-09-30/);
    assert.deepEqual([await host.locator('#pullDiscrepancies').isDisabled(), await host.locator('#pullDiscrepancyMonth').isEnabled()], [true, true],
      'Pull week needs a week selected; Pull month takes the month shown');
    assert.equal(await host.locator('#discrepancyLater').innerText(), 'Next month ›');
    const weekly = [];
    for (const start of ['2026-08-30', '2026-09-06', '2026-09-13', '2026-09-20', '2026-09-27']) {
      await week.selectOption(start);
      weekly.push([(await coverage.innerText()).slice(0, 23), await month.inputValue(), await items.count(),
        await review.locator('[data-audit-filter="open"]').getAttribute('data-count')]);
    }
    assert.deepEqual(weekly, [['2026-08-30 → 2026-09-05', '2026-09', 14, '5'], ['2026-09-06 → 2026-09-12', '2026-09', 14, '6'],
      ['2026-09-13 → 2026-09-19', '2026-09', 14, '1'], ['2026-09-20 → 2026-09-26', '2026-09', 14, '0'],
      ['2026-09-27 → 2026-10-03', '2026-09', 14, '0']], 'each week of the month is one selection away, without leaving the month');
    assert.equal(await host.locator('#discrepancyEarlier').innerText(), '‹ Previous week');
    await host.locator('#discrepancyDate').fill('2026-01-31');
    await host.locator('#discrepancyDate').dispatchEvent('change');
    assert.deepEqual([await month.inputValue(), await week.inputValue()], ['2026-01', '2026-01-25'], 'a date jumps to its month and week');
    await month.selectOption('2026-02');
    assert.equal(await host.locator('#discrepancyDate').inputValue(), '2026-02-28', 'month changes clamp dates to the last valid day');
    await host.locator('#discrepancyEarlier').click();
    assert.equal(await host.locator('#discrepancyDate').inputValue(), '2026-01-01', 'stepping moves a whole month in month view');
    await month.selectOption('2026-09');
    assert.deepEqual(await totals(), ['60 Handoffs', '12 Need explanation', '0 Explained', '35 Waiting on count']);
    // The Gap heading sorts like a spreadsheet column: highest to lowest, lowest to highest, then back to shift order.
    const gaps = () => items.evaluateAll(els => els.map(el => el.dataset.gap === '' ? null : Number(el.dataset.gap)));
    const sort = ledger.locator('.audit-sort'), order = host.locator('#discrepancyOrder');
    assert.equal(await sort.isVisible(), false, 'the default-size window has no column headings; Order sorts there');
    await order.selectOption('gap-desc');
    assert.deepEqual((await gaps()).slice(0, 2), [10000, 10000]);
    await order.selectOption('time');
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (let i = 0; i < 35; i++) await host.locator('#resizeGrip').press('ArrowRight');
    assert.equal((await sort.innerText()).replace(/\s+/g, ' '), 'Gap ▾');
    await sort.click();
    assert.equal(await order.inputValue(), 'gap-desc');
    assert.equal((await sort.innerText()).replace(/\s+/g, ' '), 'Gap ▼');
    let listed = await gaps();
    assert.deepEqual(listed.slice(0, 13), [10000, 10000, 9000, 8000, 7000, 6000, 5000, 4999, 3000, 2999, 1500, 1499, 0],
      'highest to lowest by the gap itself');
    assert.deepEqual(listed.slice(24, 26), [-5000, null], 'a drop sorts below zero');
    assert.equal(listed.slice(25).every(gap => gap === null), true, 'handoffs with no gap yet stay last');
    assert.equal(await ledger.locator('.audit-day').count(), 0, 'sorted rows carry their own date');
    await sort.click();
    listed = await gaps();
    assert.deepEqual([await order.inputValue(), listed[0], listed[1], listed[24], listed[25]], ['gap-asc', -5000, 0, 10000, null],
      'lowest to highest still keeps unknown gaps last');
    await sort.click();
    assert.deepEqual([await order.inputValue(), await ledger.locator('.audit-day').count()], ['time', 30], 'a third selection returns to shift order');
    await order.selectOption('gap-desc');
    assert.equal(await sort.getAttribute('data-gap-order'), 'gap-desc', 'the Order dropdown and the heading stay in step');
    // Largest change first ranks by the biggest total, area or location change instead.
    await host.locator('#discrepancyOrder').selectOption('size');
    assert.deepEqual(await items.evaluateAll(els => els.slice(0, 13).map(el => [Number(el.dataset.magnitude), el.dataset.severity, el.dataset.status])),
      [[10000, 'red', 'open'], [10000, 'red', 'open'], [9000, 'red', 'open'], [8000, 'red', 'open'], [7000, 'red', 'open'], [6000, 'red', 'open'],
        [5000, 'red', 'open'], [5000, 'red', 'open'], [4999, 'yellow', 'open'], [3000, 'yellow', 'open'], [2999, 'orange', 'open'],
        [1500, 'orange', 'open'], [1499, 'none', 'ok']], 'red starts at 5000, yellow at 3000, orange at 1500; 1499 matches');
    assert.match(await items.nth(7).locator('.audit-row').innerText(), /FH Days → FH Nights\s+Sun, Sep 13\s+10,000 → 5,000\s+-5,000/,
      'a drop ranks by its size and keeps its sign');
    assert.equal(await items.nth(7).locator('.audit-bar i').evaluate(el => el.style.right), '50%', 'fewer piles draw left of the center line');
    assert.equal(await items.nth(0).locator('.audit-bar i').evaluate(el => el.style.left + ' ' + el.style.width), '50% 50%');
    await tile('open').click();
    await host.locator('#discrepancyShiftFilter').selectOption('BHD');
    assert.equal(await items.count(), 1);
    assert.match(await host.locator('#discrepancyLedgerNote').innerText(), /^Showing 1 of \d+ handoffs\.$/);
    await host.locator('#discrepancyShiftFilter').selectOption('FHD');
    assert.equal(await items.count(), 11);
    assert.equal(await ledger.locator('.audit-item:not([data-crew="FHD"]):not([data-to-crew="FHD"])').count(), 0);
    // A row opens underneath itself; nothing else moves.
    const target = item('07~FHD'), row = target.locator('.audit-row'), record = target.locator('.discrepancy-record');
    await row.scrollIntoViewIfNeeded();
    const scrollBefore = await host.locator('main').evaluate(el => el.scrollTop);
    await row.click();
    assert.equal(await host.locator('main').evaluate(el => el.scrollTop), scrollBefore, 'the list keeps its scroll position');
    assert.equal(await record.isVisible(), true);
    assert.equal(await ledger.locator('.audit-item[open]').count(), 1, 'each handoff is on screen once');
    assert.equal(await record.locator('textarea').isVisible(), true, 'the explanation form is ready');
    await row.click();
    assert.equal(await record.isVisible(), false, 'selecting the row again closes it');
    await row.focus();
    await page.keyboard.press('Enter');
    assert.equal(await record.isVisible(), true, 'rows open from the keyboard');
    await record.locator('textarea').fill('Draft kept across filters.');
    await tile('wait').click();
    assert.equal(await target.count(), 0);
    await tile('open').click();
    assert.equal(await record.isVisible(), true, 'an open row survives filter changes');
    assert.equal(await record.locator('textarea').inputValue(), 'Draft kept across filters.', 'and so does its unsaved explanation');
    await record.locator('textarea').fill('Confirmed recount in Sort.');
    await record.locator('select').selectOption('FHD');
    await record.locator('.save-discrepancy').click();
    assert.equal(await items.count(), 10, 'explained handoffs drop out of Needs explanation');
    await tile('done').click();
    assert.equal(await items.count(), 1);
    assert.match(await items.first().innerText(), /Cause: FH Days · Confirmed recount in Sort\.\s+Explained/);
    await tile('done').click();
    await host.locator('#discrepancyShiftFilter').selectOption('all');
    await target.locator('.audit-row').click();
    await host.locator('main').evaluate(el => { el.scrollTop = 0; });
    const build = source.match(/@version\s+(\S+)/)[1];
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (let i = 0; i < 35; i++) await host.locator('#resizeGrip').press('ArrowRight');
    await order.selectOption('gap-desc');
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancy-Ledger-Dark') });
    await host.locator('#themeToggle').click();
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancy-Ledger-Light') });
    await order.selectOption('size');
    await page.setViewportSize({ width: 380, height: 1000 });
    assert.equal(await ledger.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'handoff rows fit narrow panels');
    assert.equal(await review.locator('#discrepancySummary').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    // A source-location change can outrank the building total. Corrected counts
    // also invalidate an earlier explanation and return it to Needs explanation.
    await page.evaluate(() => {
      const key = 'bydaytm-piles-2026-09-07~FHN';
      const sheet = JSON.parse(window.GM_getValue(key)); sheet.areas.Sort['1'] = 5998;
      window.GM_setValue(key, JSON.stringify(sheet));
      for (const [code, slot, total] of [['FHD', '4', 1000], ['FHN', '1', 6100]]) {
        window.GM_setValue(`bydaytm-locrows-2026-09-08~${code}`, JSON.stringify({ [slot]: { rows: [
          { area: 'Sort', location: 'Sort Station 1', rawTotal: total, total }
        ] } }));
      }
    });
    await host.locator('#pageTabs button[data-page="counts"]').click();
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    assert.equal(await target.getAttribute('data-status'), 'open');
    assert.match(await target.locator('.audit-row').innerText(), /Counts changed since this was explained/);
    await target.locator('.audit-row').click();
    assert.match(await target.locator('.review-state').innerText(), /Explain again\. Previous explanation: Confirmed recount in Sort\./);
    const located = item('08~FHD');
    assert.deepEqual([await located.getAttribute('data-magnitude'), await located.getAttribute('data-severity'),
      await located.locator('.audit-gap').getAttribute('data-severity')], ['5100', 'red', 'yellow'],
      'the row ranks by its largest change while the gap keeps the building total’s color');
    assert.match(await located.locator('.audit-where').innerText(), /Sort \/ Sort Station 1 \+5,100 · Sort \+3,000/);
    assert.deepEqual(await items.evaluateAll(els => els.slice(5, 7).map(el => Number(el.dataset.magnitude))), [6000, 5100]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
module.exports = { verifyDiscrepancyLedger };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try { await verifyDiscrepancyLedger(browser, fs.readFileSync(SCRIPT, 'utf8')); console.log('Discrepancy ledger checks passed.'); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
