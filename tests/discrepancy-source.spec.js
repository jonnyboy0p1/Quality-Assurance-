// Traces each flagged handoff to the outgoing or incoming shift from the counts either side.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const { openControls } = require('./met-history-controls.spec');

async function verifyDiscrepancySource(browser, source) {
  const { page, host, errors } = await openControls(browser, source, '2026-10-05T15:00:00Z');
  try {
    await page.evaluate(() => {
      window.__gmValues.clear();
      window.GM_setClipboard = text => { window.__recap = text; };
      // One area, four counts: [SOS, 2nd, 3rd, EOS].
      const put = (day, code, counts) => window.GM_setValue(`bydaytm-piles-2026-09-${day}~${code}`, JSON.stringify({
        config: { counts: 4 }, areas: { Sort: { '1': counts[0], '2': counts[1], '3': counts[2], '4': counts[3] } }
      }));
      put('06', 'FHD', [6000, 6000, 6000, 1000]); // EOS drops 5,000 ...
      put('06', 'FHN', [6100, 6000, 5000, 2000]); // ... and the piles are back and stay: FH Days EOS low
      put('07', 'FHD', [2000, 2000, 2000, 2000]);
      put('07', 'FHN', [6000, 2100, 2000, 2000]); // SOS jumps 4,000 and is gone by 2nd: FH Nights SOS high
      put('08', 'FHD', [2000, 2000, 2000, 2000]);
      put('08', 'FHN', [5000, 5000, 5000, 5000]); // both shifts steady either side: undetermined
      put('10', 'BHD', [3000, 3000, 3000, 6000]); // EOS rises, next shift never finds it: against itself
      put('10', 'BHN', [3000, 3000, 3000, 3000]);
      put('11', 'BHD', [3000, 3000, 3000, 3000]);
      put('11', 'BHN', [3000, 3000, 3000, 3000]);
      put('12', 'BHD', [3000, 5000, 5000, 1000]); // EOS drops and ...
      put('12', 'BHN', [5000, 1000, 1000, 1000]); // ... SOS falls straight back: either shift
      put('13', 'FHN', [4000, 4000, 4000, 1000]); // night EOS drops before a steady day shift: FH Nights EOS low
      put('14', 'FHD', [4000, 4000, 4000, 4000]);
      put('14', 'FHN', [9000, 0, 0, 4000]);       // zero-only 2nd count proves nothing: undetermined
    });
    await host.locator('#pageTabs button[data-page="discrepancies"]').click();
    await host.locator('#discrepancyMonth').selectOption('2026-09');
    const review = host.locator('#discrepanciesPage');
    const sourceOf = async id => {
      const el = review.locator(`.discrepancy-record[data-record^="2026-09-${id}>"] .discrepancy-source`);
      return [await el.getAttribute('data-source'), await el.getAttribute('data-gain'), await el.evaluate(node => node.textContent)];
    };
    let [who, gain, text] = await sourceOf('06~FHD');
    assert.deepEqual([who, gain], ['out', 'true']);
    assert.match(text, /Points to FH Days · EOS low.*FH Days 3rd 6,000 → EOS 1,000 · FH Nights SOS 6,100 → 2nd 6,000/s);
    [who, gain, text] = await sourceOf('07~FHD');
    assert.deepEqual([who, gain], ['in', 'true']);
    assert.match(text, /Points to FH Nights · SOS high.*gone again by 2nd/s);
    assert.deepEqual((await sourceOf('08~FHD')).slice(0, 2), ['unclear', 'true'], 'steady counts on both sides trace to neither shift');
    [who, gain, text] = await sourceOf('10~BHD');
    assert.deepEqual([who, gain], ['out', 'false']);
    assert.match(text, /BH Days EOS high · against itself.*count error/s);
    assert.deepEqual((await sourceOf('12~BHD')).slice(0, 2), ['both', 'true']);
    [who, gain, text] = await sourceOf('13~FHN');
    assert.deepEqual([who, gain], ['out', 'true'], 'night to day handoffs trace the same way');
    assert.match(text, /Points to FH Nights · EOS low/);
    [who, gain, text] = await sourceOf('14~FHD');
    assert.deepEqual([who, gain], ['unclear', 'true'], 'a zero-only neighbor count is not evidence');
    assert.match(text, /Can’t tell which shift yet · counts either side missing\. It needs the FH Days 3rd count and the FH Nights 2nd count\./);

    // Patterns sit in their own sub-tab; the list stays the first thing shown.
    const view = name => review.locator(`.sub-tab[data-view="${name}"]`);
    assert.deepEqual(await review.locator('.sub-tab').allInnerTexts(), ['Handoffs', 'Patterns by shift', 'By shift and month', 'Quarter rank']);
    assert.deepEqual([await view('handoffs').getAttribute('aria-selected'), await review.locator('#discrepancyLedger').isVisible(),
      await review.locator('#discrepancyVerdict').isVisible()], ['true', true, false]);
    await view('patterns').click();
    assert.deepEqual([await view('patterns').getAttribute('aria-selected'), await view('handoffs').getAttribute('aria-selected'),
      await review.locator('#discrepancyLedger').isVisible(), await review.locator('#discrepancyMonth').isVisible()],
      ['true', 'false', false, true], 'the sub-tab replaces the list and keeps the period controls');
    assert.match(await review.locator('#discrepancyVerdict').innerText(),
      /Most likely source: FH Nights\. 2 flagged handoffs worth 7,000 piles.*Next: FH Days \(1 · 5,100\)/s);
    // One card per shift: what it handed off, what it received, what traces to it, what is left to explain.
    const crew = async code => review.locator(`.shift-card[data-review-crew="${code}"] dd`).allInnerTexts();
    assert.deepEqual(await crew('FHN'), ['+3,000 · 1 of 3 flagged', '+17,100 · 4 of 4 flagged', '2 in its favor · +7,000', '5 to explain · 0 named as cause']);
    assert.deepEqual(await crew('FHD'), ['+17,100 · 4 of 4 flagged', '+3,000 · 1 of 3 flagged', '1 in its favor · +5,100', '5 to explain · 0 named as cause']);
    assert.deepEqual(await crew('BHD'), ['+1,000 · 2 of 3 flagged', '0 · 0 of 2 flagged', '1 against itself', '2 to explain · 0 named as cause']);
    assert.deepEqual(await crew('BHN'), ['0 · 0 of 2 flagged', '+1,000 · 2 of 3 flagged', 'None', '2 to explain · 0 named as cause']);
    assert.deepEqual(await review.locator('.shift-card dt').evaluateAll(els => els.slice(0, 4).map(el => el.textContent)),
      ['Gaps it handed off', 'Gaps it received', 'Traced to its counts', 'Explanations']);
    assert.deepEqual(await review.locator('.shift-card').evaluateAll(els => els.map(el => el.dataset.reviewCrew)), ['FHD', 'FHN', 'BHD', 'BHN'],
      'each shift keeps its own place');
    assert.deepEqual(await review.locator('.shift-card[data-lead="true"]').evaluateAll(els => els.map(el => el.dataset.reviewCrew)), ['FHN'],
      'the shift with the most piles traced in its favor is marked');
    assert.match(await review.locator('.shift-card[data-review-crew="FHN"] h4').innerText(), /FH Nights\s*Check first/);
    assert.equal(await review.locator('#discrepancyDirections').isVisible(), true, 'the direction breakdown is part of the sub-tab');
    assert.equal(await review.locator('#discrepancyDirectionSummary').innerText(),
      'Net gap by direction: Days → Nights +18,100 · Nights → Days +3,000');
    const direction = async from => (await review.locator(`[data-direction="${from}"] td`).allInnerTexts()).slice(1);
    assert.deepEqual(await direction('Days'), ['7', '6', '+18,100', '+2,586', '1', '1', '4'],
      'compared, flagged, net, average, traced to Days, traced to Nights, other');
    assert.deepEqual(await direction('Nights'), ['5', '1', '+3,000', '+600', '0', '1', '0']);
    await view('handoffs').click();

    const record = review.locator('.discrepancy-record[data-record^="2026-09-06~FHD>"]');
    await review.locator('.audit-item[data-record^="2026-09-06~FHD>"] > .audit-row').click();
    assert.match(await record.locator('.discrepancy-source').innerText(), /Points to FH Days · EOS low/,
      'an open row says which shift its gap points to');
    await record.locator('.discrepancy-details > summary').click();
    assert.deepEqual(await record.locator('.discrepancy-details table').first().locator('th').allInnerTexts(),
      ['Area', 'FH DS 3rd', 'FH DS EOS', 'FH NS SOS', 'FH NS 2nd', 'Difference']);
    assert.deepEqual(await record.locator('.discrepancy-details table').first().locator('tbody td').allInnerTexts(),
      ['Sort', '6,000', '1,000', '6,100', '6,000', '+5,100']);
    await review.locator('#copyDiscrepancyRecap').click();
    const recap = await page.evaluate(() => window.__recap);
    assert.match(recap, /Most likely source: FH Nights/);
    assert.match(recap, /FH Nights: gaps it handed off \+3,000 \(1 of 3 flagged\) · gaps it received \+17,100 \(4 of 4 flagged\) · traced to its counts: 2 in its favor \(7,000 piles\), 0 against itself · 5 to explain · 0 named as cause/);
    assert.match(recap, /Days EOS → Nights SOS: 7 compared · 6 flagged · net gap \+18,100/);
    assert.match(recap, /Points to FH Days · EOS low — Building total/);

    const build = source.match(/@version\s+(\S+)/)[1];
    await page.setViewportSize({ width: 1440, height: 1100 });
    for (let i = 0; i < 35; i++) await host.locator('#resizeGrip').press('ArrowRight');
    await view('patterns').click();
    await host.locator('main').evaluate(el => { el.scrollTop = 0; });
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancy-Source-Dark') });
    await host.locator('#themeToggle').click();
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Discrepancy-Source-Light') });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
module.exports = { verifyDiscrepancySource };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try { await verifyDiscrepancySource(browser, fs.readFileSync(SCRIPT, 'utf8')); console.log('Discrepancy source checks passed.'); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
