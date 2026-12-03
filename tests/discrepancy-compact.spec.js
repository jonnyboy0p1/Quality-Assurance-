const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const { openControls } = require('./met-history-controls.spec');

async function verifyDiscrepancyCompact(browser, source) {
  const { page, host, errors } = await openControls(browser, source, '2026-10-05T15:00:00Z');
  try {
    await page.evaluate(() => {
      window.__gmValues.clear();
      const put = (date, code, areas) => window.GM_setValue(`bydaytm-piles-${date}~${code}`,
        JSON.stringify({ config: { counts: 4 }, areas }));
      put('2026-09-01', 'FHD', { Sort: { '1': 1000, '4': 1000 }, 'Inbound Dock': { '1': 1000, '4': 1000 }, RPND: { '1': 5000, '4': 5000 } });
      put('2026-09-01', 'FHN', { Sort: { '1': 6100, '4': 1000 }, 'Inbound Dock': { '1': 5000, '4': 1000 }, RPND: { '1': 1800, '4': 5000 } });
      for (const [code, slot, totals] of [['FHD', '4', [1000, 1000, 0, 100]], ['FHN', '1', [6100, 5000, 0, 200]]]) {
        window.GM_setValue(`bydaytm-locrows-2026-09-01~${code}`, JSON.stringify({ [slot]: { rows:
          ['Sort Station 1', 'East IB Dock', 'Unchanged station', 'Small change station'].map((location, i) => ({
            area: i === 0 ? 'Sort' : 'Inbound Dock', location, rawTotal: totals[i], total: totals[i],
            totes: 1, cases: 2, packages: 3, carts: 4, cages: 5, pallets: 6, units: 7, psHc: 8, psRate: 9
          }))
        } }));
      }
      put('2026-09-02', 'BHD', { Sort: { '1': 1000, '4': 1000 } });
      put('2026-09-02', 'BHN', { Sort: { '1': 3000, '4': 1000 } });
      put('2026-09-03', 'FHD', { Sort: { '1': 1000, '4': 1000 } });
      put('2026-09-03', 'FHN', { Sort: { '1': 4500, '4': 1000 } });
      // History pulls saved unsubmitted reports 5 and 6 as all-zero counts on a six-count sheet.
      window.GM_setValue('bydaytm-piles-2026-09-05~BHD', JSON.stringify({ config: { counts: 6 },
        areas: { Sort: { '1': 4000, '2': 4100, '3': 4200, '4': 4300, '5': 0, '6': 0 } },
        historyReports: { '5': { areas: ['Sort'] }, '6': { areas: ['Sort'] } } }));
      put('2026-09-05', 'BHN', { Sort: { '1': 4350, '4': 4000 } });
    });
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    await host.locator('#discrepancyMonth').selectOption('2026-09');
    await page.setViewportSize({ width: 1440, height: 1100 });
    for (let i = 0; i < 35; i++) await host.locator('#resizeGrip').press('ArrowRight');
    const ledger = host.locator('#discrepancyLedger');
    await host.locator('#discrepancyOrder').selectOption('size');
    assert.deepEqual(await ledger.locator('.audit-item').evaluateAll(els => els.slice(0, 3).map(el => [Number(el.dataset.magnitude), el.dataset.severity])),
      [[5900, 'red'], [3500, 'yellow'], [2000, 'orange']], 'largest first ranks every shift’s handoffs together');
    const first = ledger.locator('.audit-item').first();
    assert.match((await first.locator('.audit-row').innerText()).replace(/\s+/g, ' '),
      /FH Days → FH Nights Tue, Sep 1 7,000 → 12,900 \+5,900 Sort \/ Sort Station 1 \+5,100 · Inbound Dock \/ East IB Dock \+4,000 · \+1 more Needs explanation/,
      'the row names the two largest changes and counts the rest');
    await first.locator('.audit-row').click();
    const record = ledger.locator('.discrepancy-record[data-record^="2026-09-01~FHD>"]');
    assert.equal(await record.locator('.discrepancy-details').getAttribute('open'), null, 'full source counts stay collapsed');
    assert.equal(await record.locator('.save-discrepancy').isVisible(), true, 'the explanation form does not need the source counts open');
    // One table says where the gap is: every area, largest change first, adding up to the building total.
    const cellsOf = selector => record.locator(selector).evaluateAll(rows => rows.map(tr => Array.from(tr.cells, td => td.textContent)));
    assert.deepEqual((await record.locator('.audit-areas thead th').allInnerTexts()).map(text => text.replace(/\s+/g, ' ')),
      ['Area', 'Handed off FH Days EOS', 'Started with FH Nights SOS', 'Change']);
    assert.deepEqual(await cellsOf('.audit-areas tbody tr'), [
      ['Sort', '1,000', '6,100', '+5,100'], ['Sort Station 1', '1,000', '6,100', '+5,100'],
      ['Inbound Dock', '1,000', '5,000', '+4,000'], ['East IB Dock', '1,000', '5,000', '+4,000'],
      ['RPND', '5,000', '1,800', '-3,200']], 'areas sort by size; a location that moved 1,500 or more sits under its area');
    assert.deepEqual(await cellsOf('.audit-areas tfoot tr'), [['Building total', '7,000', '12,900', '+5,900']]);
    assert.deepEqual(await record.locator('.audit-areas tr.audit-location').evaluateAll(rows => rows.map(tr => tr.dataset.location)),
      ['Sort Station 1', 'East IB Dock'], 'unchanged and small locations stay out of the summary');
    assert.deepEqual(await record.locator('.audit-areas td[data-severity]').evaluateAll(cells => cells.map(td => td.dataset.severity)),
      ['red', 'red', 'yellow', 'yellow', 'yellow', 'red'], 'size shows as the color of the change, nothing else');
    assert.equal(await record.locator('.severity-badge, .discrepancy-change, .audit-sentence').count(), 0,
      'no badges, per-change tiles or repeated summary');
    assert.equal(await record.locator('.review-state').innerText(), '', 'nothing repeats the row’s status');
    assert.deepEqual(await record.locator('.discrepancy-audits a').evaluateAll(els => els.map(el => [el.textContent, el.target,
      ['audit_date', 'audit_shift', 'audit_number'].map(key => new URL(el.href).searchParams.get(key)).join(' ')])),
      [['FH Days EOS · 2026-09-01 ↗', '_blank', '2026-09-01 Days 4'], ['FH Nights SOS · 2026-09-01 ↗', '_blank', '2026-09-01 Nights 1']],
      'both source reports are linked once');
    // A blank report saved as zeros is not an EOS of zero: the last count with piles recorded is used.
    const blank = ledger.locator('.audit-item[data-record^="2026-09-05~BHD>"]');
    assert.match((await blank.locator('.audit-row').innerText()).replace(/\s+/g, ' '), /BH Days → BH Nights Sat, Sep 5 4,300 → 4,350 \+50 Matches/);
    assert.equal(await blank.locator('[data-eos-note]').evaluate(el => el.textContent),
      'BH Days 5th and 6th reports are blank (all zeros), so its 4th count is used as EOS.');
    assert.equal(await blank.locator('.discrepancy-audits a').first().evaluate(el => new URL(el.href).searchParams.get('audit_number')), '4');
    await record.locator('.discrepancy-details > summary').click();
    assert.deepEqual(await record.locator('.discrepancy-details table').first().locator('tbody tr').evaluateAll(rows => rows.map(tr => Array.from(tr.cells, td => td.textContent))),
      [['Inbound Dock', '—', '1,000', '5,000', '—', '+4,000'], ['RPND', '—', '5,000', '1,800', '—', '-3,200'], ['Sort', '—', '1,000', '6,100', '—', '+5,100']],
      'the full table adds the counts either side of each area');
    const physical = async area => (await record.locator(`[data-physical-area="${area}"] td`).allInnerTexts()).slice(1);
    assert.deepEqual(await physical('Inbound Dock'), ['3', '3', '6', '9', '12', '15', '18', '21', '1,100', '5,200', '+4,100', '24', '—', '—'],
      'three locations sum into one physical area row; unknown adjusted totals stay unknown');
    assert.deepEqual((await physical('Sort')).slice(8, 11), ['1,000', '6,100', '+5,100']);
    assert.equal(await record.locator('.discrepancy-locations table').isVisible(), false, 'individual locations stay collapsed');
    await record.locator('.discrepancy-locations > summary').click();
    assert.match(await record.locator('.discrepancy-details').innerText(), /Unchanged station/, 'full source rows are retained');
    assert.match(await record.locator('.discrepancy-details').innerText(), /Small change station/);
    await record.locator('textarea').fill('Verified compact review.');
    await record.locator('select').selectOption('FHD');
    await record.locator('.save-discrepancy').click();
    assert.match(await record.locator('.review-state').innerText(), /Verified compact review/);
    assert.equal(await record.locator('.discrepancy-locations table').isVisible(), true, 'saving keeps the opened sections open');
    await record.locator('.discrepancy-details > summary').click();
    await host.locator('main').evaluate(el => { el.scrollTop = 0; });
    const build = source.match(/@version\s+(\S+)/)[1];
    await page.setViewportSize({ width: 1440, height: 1100 });
    for (let i = 0; i < 35; i++) await host.locator('#resizeGrip').press('ArrowRight');
    await first.scrollIntoViewIfNeeded();
    await first.screenshot({ path: screenshot(build, 'Discrepancy-Compact-Dark') });
    await host.locator('#themeToggle').click();
    await first.screenshot({ path: screenshot(build, 'Discrepancy-Compact-Light') });
    await page.setViewportSize({ width: 380, height: 1000 });
    assert.equal(await ledger.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'open rows and their changes fit narrow panels');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
module.exports = { verifyDiscrepancyCompact };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try { await verifyDiscrepancyCompact(browser, fs.readFileSync(SCRIPT, 'utf8')); console.log('Compact discrepancy checks passed.'); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
