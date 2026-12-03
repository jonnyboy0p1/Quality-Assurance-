// Exercises the real dashboard with controlled handoffs and source location rows.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const { openControls } = require('./met-history-controls.spec');

async function verifyDiscrepancies(browser, source) {
  const { page, host, errors, requests } = await openControls(browser, source, '2026-09-28T15:00:00Z');
  try {
    await page.evaluate(() => {
      window.__gmValues.clear();
      window.GM_setClipboard = text => { window.__recap = text; };
      const put = (date, code, areas) => window.GM_setValue(`bydaytm-piles-${date}~${code}`,
        JSON.stringify({ config: { counts: 4 }, areas }));
      put('2026-09-20', 'FHD', { 'Inbound Dock': { '1': 2000, '4': 1000 } });
      put('2026-09-20', 'FHN', { 'Inbound Dock': { '1': 2500, '4': 4000 } });
      put('2026-09-21', 'FHD', { 'Inbound Dock': { '1': 2000, '4': 1000 } });
      put('2026-09-21', 'FHN', { 'Inbound Dock': { '1': 2499, '4': 1000 } });
      put('2026-09-22', 'FHD', { Sort: { '4': 1000 }, RPND: { '4': 3000 } });
      put('2026-09-22', 'FHN', { Sort: { '1': 3000 }, RPND: { '1': 1000 } });
      put('2026-09-23', 'BHD', { Sort: { '1': 100, '3': 1000 } });
      put('2026-09-23', 'BHN', { Sort: { '1': 9000 } });
      put('2026-09-26', 'BHN', { Sort: { '4': 1000 } });
      put('2026-09-27', 'FHD', { Sort: { '1': 2600 } });
      for (const [code, slot, total] of [['FHD', '4', 1000], ['FHN', '1', 2500]]) {
        window.GM_setValue(`bydaytm-locrows-2026-09-20~${code}`, JSON.stringify({ [slot]: { rows: [
          { area: 'Inbound Dock', location: 'East IB Dock', total, rawTotal: total,
            totes: 7, cases: 8, packages: 9, carts: 1, cages: 2, pallets: 3, units: 4,
            psHc: 5, psRate: 6, adjusted: total }
        ] } }));
      }
    });
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    const review = host.locator('#discrepanciesPage'), ledger = host.locator('#discrepancyLedger');
    const item = id => ledger.locator(`.audit-item[data-record^="2026-09-${id}>"]`);
    const rowText = async id => (await item(id).locator('.audit-row').innerText()).replace(/\s+/g, ' ');
    const totals = async () => (await review.locator('.audit-stat').allInnerTexts()).map(text => text.replace(/\s+/g, ' '));
    assert.equal(await host.locator('#discrepancyDate').inputValue(), '2026-09-27',
      'opens on the week of the handoff the live shift just received');
    assert.equal(await ledger.locator('.audit-item').count(), 2, 'handoffs that have not happened yet stay out of the list');
    assert.equal(await host.locator('#discrepancyLater').isDisabled(), true, 'there is nothing to audit after the latest handoff');
    await host.locator('#discrepancyEarlier').click();
    assert.equal(await host.locator('#discrepancyDate').inputValue(), '2026-09-20');
    assert.equal(await host.locator('#discrepancyWeek').evaluate(el => el.selectedOptions[0].textContent), 'Week 4 · Sep 20–26',
      'the week picker follows the week on screen');
    assert.equal(await host.locator('#discrepancyLater').isDisabled(), false);
    assert.equal(await ledger.locator('.audit-item').count(), 14, 'one row per handoff');
    assert.equal(await ledger.locator('.audit-day').count(), 7);
    const chain = await ledger.locator('.audit-item').evaluateAll(els => els.map(el => [el.dataset.crew, el.dataset.toCrew]));
    assert.equal(chain.every((pair, i) => !i || chain[i - 1][1] === pair[0]), true,
      'each row’s incoming shift is the next row’s outgoing shift');
    assert.deepEqual(await totals(), ['14 Handoffs', '4 Need explanation', '0 Explained', '9 Waiting on count'],
      'both positive 1500 boundary and negative 2000 need an explanation');
    assert.match(await rowText('20~FHD'), /FH Days → FH Nights 1,000 → 2,500 \+1,500 Inbound Dock \/ East IB Dock \+1,500 Needs explanation/);
    assert.match(await rowText('20~FHN'), /FH Nights → FH Days 4,000 → 2,000 -2,000 .*Needs explanation/);
    assert.match(await rowText('21~FHD'), /1,000 → 2,499 \+1,499 Matches/, '1499 is below the threshold');
    assert.match(await rowText('22~FHD'), /4,000 → 4,000 0 RPND -2,000 · Sort \+2,000 Needs explanation/,
      'opposing area changes cannot hide a threshold exception behind a zero building gap');
    assert.match(await rowText('23~BHD'), /— → 9,000 — BH Days EOS missing Waiting on count/,
      'slot 3 cannot substitute for configured EOS');
    assert.match(await rowText('21~FHN'), /1,000 → — — FH Days SOS missing Waiting on count/, 'a row names the count it is waiting on');
    // The four totals filter the list; selecting one again shows every handoff.
    await review.locator('[data-audit-filter="open"]').click();
    assert.equal(await ledger.locator('.audit-item').count(), 4);
    assert.equal(await review.locator('[data-audit-filter="open"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await host.locator('#discrepancyLedgerNote').innerText(), 'Showing 4 of 14 handoffs.');
    await review.locator('[data-audit-filter="wait"]').click();
    assert.equal(await ledger.locator('.audit-item[data-status="wait"]').count(), 9);
    await review.locator('[data-audit-filter="wait"]').click();
    assert.equal(await ledger.locator('.audit-item').count(), 14);
    await host.locator('#discrepancyShiftFilter').selectOption('BHN');
    assert.deepEqual((await totals()).slice(0, 2), ['8 Handoffs', '1 Need explanation'], 'a shift sees what it received and what it handed off');
    await host.locator('#discrepancyShiftFilter').selectOption('all');
    // A row opens in place: the handoff in one sentence, then the explanation form.
    const first = item('20~FHD');
    assert.equal(await first.locator('.discrepancy-record').isVisible(), false, 'rows start closed');
    await first.locator('.audit-row').click();
    const tableOf = async row => row.locator('.audit-areas tr').evaluateAll(rows => rows.map(tr =>
      Array.from(tr.cells, cell => cell.textContent.replace(/(Handed off|Started with)/, '$1 ')).join(' | ')));
    assert.deepEqual(await tableOf(first), ['Area | Handed off FH Days EOS | Started with FH Nights SOS | Change',
      'Inbound Dock | 1,000 | 2,500 | +1,500', 'East IB Dock | 1,000 | 2,500 | +1,500', 'Building total | 1,000 | 2,500 | +1,500'],
      'one table: each area handed off and started with, its large location changes, and the building total');
    assert.equal(await first.locator('textarea').isVisible(), true, 'the explanation form is ready as soon as the row opens');
    assert.equal(await first.locator('[data-physical-area]').first().isVisible(), false, 'full source counts stay collapsed');
    await first.locator('.discrepancy-details > summary').click();
    assert.deepEqual(await first.locator('[data-physical-area="Inbound Dock"] td').allInnerTexts(),
      ['Inbound Dock', '1', '7', '8', '9', '1', '2', '3', '4', '1,000', '2,500', '+1,500', '5', '1,000', '2,500'],
      'locations are condensed to one row per physical area');
    await first.locator('.discrepancy-locations > summary').click();
    assert.match(await first.innerText(), /PS HC.*PS Rate.*Adjusted/s);
    await first.locator('textarea').fill('Late inbound recount. Verified at East IB Dock.');
    await first.locator('select').selectOption('FHN');
    await first.locator('.save-discrepancy').click();
    assert.equal(await first.getAttribute('data-status'), 'done');
    assert.match(await rowText('20~FHD'), /Cause: FH Nights · Late inbound recount.* Explained/);
    assert.match(await first.locator('.review-state').innerText(), /Explained.*FH Nights/s);
    assert.equal(await first.locator('.discrepancy-locations table').isVisible(), true, 'saving keeps the open row and its sections open');
    assert.match(await page.evaluate(() => window.GM_getValue('bydaytm-piles-2026-09-20~FHD')), /Late inbound recount/);
    assert.deepEqual(await totals(), ['14 Handoffs', '3 Need explanation', '1 Explained', '9 Waiting on count']);
    assert.equal(await review.locator('#discrepancyCrews').isVisible(), false, 'patterns by shift sit in their own sub-tab');
    await review.locator('.sub-tab[data-view="patterns"]').click();
    assert.match(await review.locator('[data-review-crew="FHN"]').innerText(), /1 named as cause/);
    await review.locator('.sub-tab[data-view="handoffs"]').click();
    await review.locator('#copyDiscrepancyRecap').click();
    const recap = await page.evaluate(() => window.__recap);
    assert.match(recap, /2026-09-20.*2026-09-26/s);
    assert.match(recap, /14 handoffs · 3 need explanation · 1 explained · 9 waiting on count/);
    assert.match(recap, /East IB Dock.*1,500/s);
    assert.match(recap, /Late inbound recount/);
    assert.match(recap, /2026-09-26.*BH Nights.*FH Days.*1,600/s,
      'Saturday night outgoing handoff belongs to Saturday even with next Sunday SOS');
    assert.match(recap, /Waiting on count: BH Days EOS missing/);
    const tuesday = item('22~FHD');
    await tuesday.locator('.audit-row').click();
    assert.deepEqual((await tableOf(tuesday)).slice(1), ['RPND | 3,000 | 1,000 | -2,000', 'Sort | 1,000 | 3,000 | +2,000',
      'Building total | 4,000 | 4,000 | 0']);
    assert.match(await tuesday.innerText(), /Area changes cancel out · building total matches/,
      'a zero building gap is not traced to either shift');
    const build = source.match(/@version\s+(\S+)/)[1];
    await first.locator('.discrepancy-locations > summary').click();
    await first.locator('.discrepancy-details > summary').click();
    await first.locator('.audit-row').click();
    await page.setViewportSize({ width: 1440, height: 1100 });
    for (let i = 0; i < 35; i++) await host.locator('#resizeGrip').press('ArrowRight');
    await host.locator('main').evaluate(el => { el.scrollTop = 0; });
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancies-Dark') });
    await host.locator('#themeToggle').click();
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancies-Light') });
    await page.setViewportSize({ width: 380, height: 1000 });
    const sizes = await host.locator('#pageTabs button').evaluateAll(els => els.map(el => [el.scrollWidth, el.clientWidth]));
    assert.equal(sizes.every(([scroll, width]) => scroll <= width), true, 'five tab labels remain readable in a narrow window');
    assert.equal(await ledger.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'handoff rows fit narrow panels');
    await host.locator('#pageTabs button[data-page="counts"]').click();
    await page.evaluate(() => {
      const key = 'bydaytm-piles-2026-09-20~FHN';
      const sheet = JSON.parse(window.GM_getValue(key)); sheet.areas['Inbound Dock']['1'] = 3000;
      window.GM_setValue(key, JSON.stringify(sheet));
    });
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    assert.equal(await first.getAttribute('data-status'), 'open', 'corrected counts return a handoff to Needs explanation');
    assert.match(await rowText('20~FHD'), /Counts changed since this was explained Needs explanation/);
    await review.locator('#discrepancyWeek').selectOption('month');
    assert.equal(await host.locator('#discrepancyEarlier').innerText(), '‹ Previous month');
    assert.equal(await ledger.locator('.audit-item').count(), 54, 'a month lists every handoff up to the live shift');
    assert.equal(await ledger.locator('.audit-day').count(), 27);
    await host.locator('#discrepancyOrder').selectOption('size');
    assert.equal(await ledger.locator('.audit-day').count(), 0, 'largest first drops the day groups and dates each row');
    assert.match(await ledger.locator('.audit-item').first().locator('.audit-row').innerText(), /FH Days → FH Nights\s+Sun, Sep 20/);
    await host.locator('#discrepancyOrder').selectOption('time');
    await review.locator('#discrepancyDate').fill('2026-12-01');
    await review.locator('#discrepancyDate').dispatchEvent('change');
    assert.deepEqual((await totals())[0], '0 Handoffs');
    assert.equal(await host.locator('#discrepancyLedgerNote').innerText(), 'No handoffs in this period yet.');
    assert.equal(await host.locator('#discrepancyWeek').inputValue(), '2026-11-29', 'a date jumps to its week');
    requests.length = 0;
    await review.locator('#pullDiscrepancies').click();
    await review.locator('#pullDiscrepancyMonth').click();
    assert.equal(requests.length, 0, 'future review periods never issue report requests');
    // Pull actual HTML shaped like the supplied Physical Area / Location report.
    await page.route('https://count-portal.corp.example.com/**/report?**', route => {
      const url = new URL(route.request().url());
      requests.push({ date: url.searchParams.get('audit_date'), shift: url.searchParams.get('audit_shift'), n: url.searchParams.get('audit_number') });
      return route.fulfill({ status: 200, contentType: 'text/html', body: `<table>
        <tr><th>Physical Area</th><th>Physical Location</th><th>Totes</th><th>Cases</th><th>Packages</th><th>Carts</th><th>Cages</th><th>Pallets</th><th>Units</th><th>Total</th><th>PS HC</th><th>PS Rate</th><th>Adjusted Total</th></tr>
        <tr><td rowspan="2">Inbound Dock</td><td>East IB Dock</td><td>11</td><td>22</td><td>33</td><td>44</td><td>55</td><td>66</td><td>77</td><td>600</td><td>88</td><td>99</td><td>650</td></tr>
        <tr><td>West IB Dock</td><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td><td>6</td><td>7</td><td>400</td><td>8</td><td>9</td><td>450</td></tr></table>` });
    });
    await review.locator('#discrepancyDate').fill('2026-09-20');
    await review.locator('#discrepancyDate').dispatchEvent('change');
    await page.evaluate(() => {
      window.GM_setValue('bydaytm-piles-2026-09-24~BHD', JSON.stringify({
        config: { counts: 6 }, areas: { 'Inbound Dock': { '1': 1000, '6': 500 } }
      }));
      // Reports 5 and 6 were saved blank, so the 4th count is this sheet's EOS.
      window.GM_setValue('bydaytm-piles-2026-09-25~BHD', JSON.stringify({
        config: { counts: 6 }, areas: { 'Inbound Dock': { '1': 900, '2': 900, '3': 900, '4': 800, '5': 0, '6': 0 } },
        historyReports: Object.fromEntries(['1', '2', '3', '4', '5', '6'].map(slot => [slot, { areas: ['Inbound Dock'] }]))
      }));
    });
    requests.length = 0;
    await review.locator('#pullDiscrepancies').click();
    await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
      .querySelector('#historyStatus').dataset.state === 'complete', null, { timeout: 60000 });
    assert.equal(requests.some(r => r.date === '2026-09-27' && r.shift === 'Days' && r.n === '1'), true,
      'pull includes next Sunday SOS for outgoing Saturday night');
    assert.equal(requests.some(r => r.date === '2026-09-24' && r.shift === 'Days' && r.n === '6'), true,
      'detail pull honors the configured EOS for a six-count sheet');
    assert.deepEqual(requests.filter(r => r.date === '2026-09-25' && r.shift === 'Days').map(r => r.n), ['1', '4', '6'],
      'past blank reports, location detail is also pulled for the count used as EOS');
    const stored = await page.evaluate(() => ({
      sheet: JSON.parse(window.GM_getValue('bydaytm-piles-2026-09-20~FHD')),
      detail: JSON.parse(window.GM_getValue('bydaytm-locrows-2026-09-20~FHD'))
    }));
    assert.equal(stored.sheet.areas['Inbound Dock']['4'], 1000, 'detail pulls preserve manual counts');
    assert.match(JSON.stringify(stored.sheet.discrepancyReviews), /Late inbound recount/, 'pulls preserve recorded explanations');
    const east = stored.detail['4'].rows.find(row => row.location === 'East IB Dock');
    assert.deepEqual([east.area, east.rawTotal, east.adjusted, east.packages, east.cages, east.units, east.psHc, east.psRate],
      ['Inbound Dock', 600, 650, 33, 55, 77, 88, 99], 'source columns survive scrape and storage separately');
    requests.length = 0;
    await review.locator('#pullDiscrepancies').click();
    await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
      .querySelector('#historyStatus').dataset.state === 'complete');
    assert.equal(requests.length, 0, 'repeat pulls reuse complete source detail');
    await host.locator('#pageTabs button[data-page="counts"]').click();
    await host.locator('#countsCollapse').click();
    const downloadPromise = page.waitForEvent('download');
    await host.locator('#exportAll').click();
    const snapshot = JSON.parse(fs.readFileSync(await (await downloadPromise).path(), 'utf8'));
    assert.match(JSON.stringify(snapshot.sheets.find(s => s.date === '2026-09-20' && s.shift === 'FHD').discrepancyReviews),
      /Late inbound recount/, 'real snapshot export includes saved explanations');
    await page.goto('about:blank');
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles#bydaytm=' + Buffer.from(JSON.stringify(snapshot)).toString('base64url'));
    await page.addScriptTag({ content: source });
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    assert.equal(await host.locator('#roBanner').isVisible(), true);
    await host.locator('#discrepancyEarlier').click();
    const shared = host.locator('.audit-item[data-record^="2026-09-20~FHD>"]');
    await shared.locator('.audit-row').click();
    assert.match(await shared.innerText(), /Late inbound recount/, 'shared read-only view retains the recorded explanation');
    assert.equal(await shared.locator('textarea').first().getAttribute('readonly'), '');
    assert.equal(await shared.locator('.save-discrepancy').first().isVisible(), false);
    await host.locator('#roMerge').click();
    assert.match(await page.evaluate(() => window.GM_getValue('bydaytm-piles-2026-09-20~FHD')), /Late inbound recount/,
      'merging a snapshot retains its explanation');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
module.exports = { verifyDiscrepancies };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try { await verifyDiscrepancies(browser, fs.readFileSync(SCRIPT, 'utf8')); console.log('Discrepancy review checks passed.'); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
