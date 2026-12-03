// Real planner behavior with recent EOS history, within-shift progress, and area goals.
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.addInitScript(() => {
      const NativeDate = Date;
      const now = NativeDate.parse('2026-10-05T15:00:00.000Z');
      class FixedDate extends NativeDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
      }
      window.Date = FixedDate;
      const sheet = (first, last) => ({
        config: { counts: 4 },
        areas: {
          RPND: { '1': first[0], '4': last[0] },
          Jackpot: { '1': first[1], '4': last[1] },
          'Inbound Dock': { '1': first[2], '4': last[2] }
        }
      });
      const values = new Map([
        ['bydaytm-autopull', 'false'],
        ['bydaytm-panel-open', 'true'],
        ['bydaytm-theme', JSON.stringify('dark')],
        ['bydaytm-counts-collapsed', 'true'],
        ['bydaytm-ops-collapsed', 'false'],
        ['bydaytm-piles-2026-10-05~FHD', JSON.stringify(sheet([5000, 3000, 4000], [3500, 3200, 4300]))],
        ['bydaytm-locrows-2026-10-05~FHD', JSON.stringify({
          '4': { rows: [
            { area: 'Jackpot', location: 'West Jackpot', total: 2200, psHc: 2 },
            { area: 'Jackpot', location: 'Mystery Jackpot', total: 1000, psHc: 1 },
            { area: 'Inbound Dock', location: 'East IB Dock', total: 1300, psHc: 0 },
            { area: 'Inbound Dock', location: 'West IB Dock', total: 3000, psHc: 1 }
          ] }
        })]
      ]);
      for (const [date, code] of [
        ['2026-10-04', 'FHN'], ['2026-10-04', 'FHD'],
        ['2026-10-03', 'BHN'], ['2026-10-03', 'BHD'],
        ['2026-10-02', 'BHN'], ['2026-10-02', 'BHD']
      ]) {
        values.set(`bydaytm-piles-${date}~${code}`,
          JSON.stringify(sheet([4000, 2000, 4000], [4000, 2000, 4000])));
      }
      window.__gmValues = values;
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_setClipboard = text => { window.__copiedPlan = text; };
      window.GM_registerMenuCommand = () => {};
    });
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
    }));
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await page.waitForLoadState('networkidle');
    const host = page.locator('#pspiles-host');
    await host.locator('#opsTarget').fill('9000');
    await host.locator('#opsTiming').selectOption('now');
    await host.locator('#applyOpsTarget').click();
    assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
    assert.match(await host.locator('#opsSuggestions').innerText(), /Required reduction/i);

    const focus = host.locator('#opsSuggestions .ops-focus-row[data-area]');
    assert.equal(await focus.first().getAttribute('data-area'), 'Inbound Dock',
      'IB labor demand takes priority even when its pile reduction is smaller');
    assert.match(await focus.first().locator('.priority-label').innerText(), /start here/i,
      'the first staffing focus is explicit');
    assert.equal(await focus.first().evaluate(el => getComputedStyle(el).boxShadow.includes('rgba')), true,
      'the first remaining reduction has a visible red glow');
    assert.notEqual(await host.locator('#opsSuggestions .ops-result.bad').evaluate(el => getComputedStyle(el).boxShadow), 'none',
      'the unmet operations target glows red as well');
    assert.match(await host.locator('#opsSuggestions').innerText(), /6 completed shifts/i,
      'the plan explains its recent EOS comparison');
    assert.match(await host.locator('#opsSuggestions').innerText(), /RPND[\s\S]*1,500 since SOS[\s\S]*500 vs recent EOS/i,
      'the plan credits an area that improved both this shift and across recent shifts');
    assert.match(await host.locator('#opsSuggestions').innerText(), /2,000/,
      'the overall operations target still defines the required reduction');
    assert.match(await focus.first().locator('.area-staff').innerText(), /1 IB PS/i,
      'the red area recommendation uses the IB PS rate');
    assert.equal(await host.locator('#opsIbThroughput').inputValue(), '108',
      'IB PS rate defaults to 108 piles per hour');
    const sideSummary = host.locator('#opsSuggestions .ops-side-summary');
    assert.equal(await sideSummary.locator('details summary').isVisible(), true,
      'the location-level plan is available on demand');
    assert.equal(await sideSummary.locator('.ops-location-detail').first().isVisible(), false,
      'location rows stay collapsed by default to keep Operations Target concise');
    assert.match(await sideSummary.innerText(), /West[\s\S]*3 reported PS[\s\S]*2 planned PS[\s\S]*Reassign 1/i,
      'west shows a possible pull based on the latest reported PS HC');
    assert.match(await sideSummary.innerText(), /East[\s\S]*0 reported PS[\s\S]*1 planned PS[\s\S]*Add 1/i,
      'east shows the PS upstaff needed');
    await sideSummary.locator('details summary').click();
    assert.match(await sideSummary.innerText(), /West[\s\S]*more[\s\S]*West Jackpot[\s\S]*West IB Dock[\s\S]*East IB Dock/i,
      'expanding restores the location-level staffing plan');
    assert.match(await sideSummary.innerText(), /Other locations[\s\S]*Mystery Jackpot/i,
      'locations without a verified side stay out of East and West');
    await host.locator('#opsIbThroughput').fill('54');
    await host.locator('#applyOpsTarget').click();
    assert.match(await focus.first().locator('.area-staff').innerText(), /2 IB PS/i,
      'IB PS count responds to the IB throughput control');
    assert.equal(JSON.parse(await page.evaluate(() => window.__gmValues.get('bydaytm-piles-2026-10-05~FHD'))).opsPlan.ibThroughput, 54,
      'the IB throughput setting is saved with the operations plan');
    await host.locator('#opsIbThroughput').fill('108');
    await host.locator('#applyOpsTarget').click();
    await host.locator('#opsThroughput').fill('100');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('.ops-focus-row[data-area="Jackpot"] .area-staff').innerText(), /2 OB PS/i,
      'OB PS count responds to the OB throughput control');
    assert.equal(await host.locator('.ops-area-role[data-area="Jackpot"]').count(), 1,
      'Jackpot exposes a PS team assignment');
    await host.locator('#copyOpsPlan').click();
    assert.match(await page.evaluate(() => window.__copiedPlan), /Jackpot: 2 OB PS/i,
      'the copied plan names the per-area PS requirement');
    assert.match(await page.evaluate(() => window.__copiedPlan), /West[\s\S]*West Jackpot/i,
      'the copied plan includes the side and location breakdown');
    await host.locator('#opsThroughput').fill('750');
    await host.locator('#applyOpsTarget').click();

    await host.locator('#opsAreaGoals summary').click();
    const jackpotGoal = host.locator('.ops-area-goal[data-area="Jackpot"]');
    await jackpotGoal.fill('2600');
    await host.locator('#applyOpsTarget').click();
    assert.equal(await focus.first().getAttribute('data-area'), 'Inbound Dock',
      'a fixed Jackpot goal changes the remaining-area allocation and first priority');
    assert.equal(await jackpotGoal.inputValue(), '2600', 'the area goal remains editable after building');
    const saved = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-piles-2026-10-05~FHD')));
    assert.equal(saved.opsPlan.areaTargets.Jackpot, 2600,
      'the fixed area goal is saved with the operations plan');
    assert.match(await host.locator('.ops-focus-row[data-area="RPND"] .area-staff').innerText(), /IB PS/i,
      'RPND and its locations use the IB PS rate');
    assert.equal(await host.locator('#opsSuggestions .ops-staff > b').innerText(), '4 PS',
      'the headline adds the PS posts required to staff every red area at once');
    assert.match(await host.locator('#opsSuggestions .ops-staff').innerText(), /3 PS if rotated/i,
      'the smaller rotating minimum is labeled separately');
    assert.match(await host.locator('#opsSuggestions .ops-side-summary').innerText(), /West · 2 planned PS \(1 IB, 1 OB\)/i,
      'each side states how many IB and OB PS it needs');
    await host.locator('.ops-area-role[data-area="Jackpot"]').selectOption('IB');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('.ops-focus-row[data-area="Jackpot"] .area-staff').innerText(), /IB PS/i,
      'Jackpot can be staffed with IB PS');
    await sideSummary.locator('details summary').click();
    assert.match(await host.locator('#opsSuggestions .ops-side-summary').innerText(), /West Jackpot · \d+ IB PS/i,
      'the side breakdown uses the selected Jackpot team');
    assert.equal(JSON.parse(await page.evaluate(() => window.__gmValues.get('bydaytm-piles-2026-10-05~FHD'))).opsPlan.areaRoles.Jackpot, 'IB',
      'the flexible area team choice persists');
    await host.locator('.ops-area-role[data-area="Jackpot"]').selectOption('OB');
    await host.locator('#applyOpsTarget').click();
    await host.locator('#opsAreaGoals summary').click();
    await page.setViewportSize({ width: 1000, height: 1100 });
    const build = fs.readFileSync(SCRIPT, 'utf8').match(/^\/\/ @version\s+(\S+)$/m)[1];
    await host.locator('#wrap').screenshot({ path: screenshot(build, 'Operations-Priority') });
    await host.locator('#opsTarget').fill('11000');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions').innerText(), /Area goals require 600 more piles cleared/i,
      'a fixed area ceiling still asks for work when the overall pile target is met');
    await host.locator('#opsAreaGoals summary').click();
    await jackpotGoal.fill('');
    await host.locator('#opsTarget').fill('12000');
    await host.locator('#applyOpsTarget').click();
    assert.equal(await host.locator('#opsSuggestions .ops-focus-row.urgent').count(), 0,
      'no area glows red when no reduction is required');
    assert.match(await host.locator('#opsSuggestions').innerText(), /Target met/i);
    await page.evaluate(() => {
      const key = 'bydaytm-locrows-2026-10-05~FHD';
      const detail = JSON.parse(window.__gmValues.get(key));
      detail['4'].rows = [
        { area: 'Jackpot', location: 'West Jackpot', total: 3200, psHc: 2 },
        { area: 'Inbound Dock', location: 'East IB Dock', total: 4300, psHc: 0 }
      ];
      window.__gmValues.set(key, JSON.stringify(detail));
    });
    await host.locator('#opsTarget').fill('9000');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions .ops-side-summary').innerText(), /East needs more PS time/i,
      'the side priority follows PS labor time rather than raw pile count');
    await page.evaluate(() => {
      const key = 'bydaytm-locrows-2026-10-05~FHD';
      const detail = JSON.parse(window.__gmValues.get(key));
      delete detail['4'].rows[1].psHc;
      window.__gmValues.set(key, JSON.stringify(detail));
    });
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions .ops-side-summary').innerText(), /East[\s\S]*Reported PS HC unavailable/i,
      'the plan does not invent a staffing move when reported PS HC is missing');
    const setNow = iso => page.evaluate(value => {
      const OriginalDate = window.Date;
      const fixed = OriginalDate.parse(value);
      window.Date = class extends OriginalDate {
        constructor(...args) { super(...(args.length ? args : [fixed])); }
        static now() { return fixed; }
      };
    }, iso);
    const staffHeadline = host.locator('#opsSuggestions .ops-staff');
    await setNow('2026-10-05T21:30:00.000Z');
    await host.locator('#applyOpsTarget').click();
    assert.match(await staffHeadline.locator('> b').innerText(), /^\d+ PS$/,
      'a PS headcount is still given with a full hour left');
    assert.equal(await focus.first().getAttribute('data-area'), 'Inbound Dock',
      'the headcount plan keeps ranking by PS labor time');
    assert.match(await focus.first().locator('.progress').innerText(), /\+300 since SOS · \+300 vs recent EOS/,
      'a red area shows how much it has grown');
    await setNow('2026-10-05T22:29:00.000Z');
    await host.locator('#applyOpsTarget').click();
    assert.equal(await staffHeadline.locator('> b').innerText(), 'Staff first',
      'with a minute left the headline recommends areas instead of a headcount');
    assert.match(await staffHeadline.innerText(), /Jackpot, Inbound Dock[\s\S]*00h 01m left is too short for a PS headcount/,
      'the recommendation names the areas and says why no headcount is given');
    assert.doesNotMatch(await host.locator('#opsSuggestions .ops-staff, #opsSuggestions .ops-focus').allInnerTexts().then(t => t.join('\n')),
      /\d PS\b/, 'no PS headcount is printed when the clock cannot support one');
    assert.equal(await focus.first().getAttribute('data-area'), 'Jackpot',
      'the area that has grown most leads when there is no headcount');
    assert.match(await focus.first().locator('.area-staff').innerText(), /Send OB PS/i,
      'each area still names the PS team to send');
    await host.locator('#copyOpsPlan').click();
    assert.match(await page.evaluate(() => window.__copiedPlan), /Staff first: Jackpot, Inbound Dock[\s\S]*- Jackpot: OB PS, reduce about/,
      'the copied plan carries the area recommendation');
    assert.doesNotMatch(await page.evaluate(() => window.__copiedPlan), /Deploy:|Rotating minimum:/,
      'the copied plan drops the headcount lines');
    await page.evaluate(() => {
      const OriginalDate = window.Date;
      const future = OriginalDate.parse('2026-10-06T00:00:00.000Z');
      window.Date = class extends OriginalDate {
        constructor(...args) { super(...(args.length ? args : [future])); }
        static now() { return future; }
      };
    });
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions .ops-side-summary').innerText(), /staffing deadline elapsed/i,
      'an elapsed deadline suppresses redeployment advice');
    assert.doesNotMatch(await host.locator('#opsSuggestions .ops-side-summary').innerText(), /Hold HC/i);
    assert.match(await staffHeadline.innerText(), /Staff first[\s\S]*Shift time has elapsed/i,
      'after the cutoff the headline still recommends areas');
    await page.evaluate(() => window.__gmValues.delete('bydaytm-locrows-2026-10-05~FHD'));
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions .ops-side-summary').innerText(),
      /East\/west detail unavailable[\s\S]*Other locations/i,
      'manual-only area counts do not invent a building side');
    assert.deepEqual(await host.locator('#opsTiming option').allTextContents(),
      ['Now', 'Current EOS', 'Next-shift SOS', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6'],
      'target timing offers every supported count');
    await host.locator('#opsTiming').selectOption('c1');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions .ops-result-grid').innerText(),
      /C1 baseline[\s\S]*12,000[\s\S]*Required reduction[\s\S]*3,000/i,
      'C1 uses its recorded total instead of the latest C4 total');
    assert.equal(JSON.parse(await page.evaluate(() => window.__gmValues.get('bydaytm-piles-2026-10-05~FHD'))).opsPlan.timing, 'c1',
      'the selected count is saved with the operations plan');
    await host.locator('#opsTiming').selectOption('c2');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions').innerText(), /C2 count unavailable/i,
      'an unrecorded selected count does not silently use another count');
    await host.locator('#opsTiming').selectOption('c5');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions').innerText(), /C5 count unavailable[\s\S]*Counts to 5/i,
      'a count beyond the configured shift explains how to enable it');
    await host.locator('#opsTiming').selectOption('c4');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions .ops-result-grid').innerText(),
      /C4 baseline[\s\S]*11,000[\s\S]*Required reduction[\s\S]*2,000/i,
      'C4 uses the C4 recorded count');
    const rpndGoal = host.locator('.ops-area-goal[data-area="RPND"]');
    await rpndGoal.fill('2000');
    await host.locator('#opsTiming').selectOption('c1');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('.ops-focus-row[data-area="RPND"] .pile-cut').innerText(), /−3,000/,
      'C1 staffing uses the RPND piles recorded at C1');
    await host.locator('#opsTiming').selectOption('c4');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('.ops-focus-row[data-area="RPND"] .pile-cut').innerText(), /−1,500/,
      'switching to C4 uses the RPND piles recorded at C4');
    await rpndGoal.fill('');
    await host.locator('#applyOpsTarget').click();
    await host.locator('#countsCollapse').click();
    await host.locator('#cfgCounts').selectOption('5');
    await host.locator('#dayTable input[data-area="RPND"][data-slot="5"]').fill('2500');
    await host.locator('#dayTable input[data-area="Jackpot"][data-slot="5"]').fill('3000');
    await host.locator('#dayTable input[data-area="Inbound Dock"][data-slot="5"]').fill('3500');
    await host.locator('#opsTiming').selectOption('c5');
    await host.locator('#applyOpsTarget').click();
    assert.match(await host.locator('#opsSuggestions .ops-result-grid').innerText(),
      /C5 baseline[\s\S]*9,000[\s\S]*Target met/i,
      'a newly recorded C5 becomes the exact plan baseline');
    await host.locator('#opsPlanner').screenshot({ path: screenshot(build, 'Operations-Count-Timing') });
    await page.close();
  } finally { await browser.close(); }
  console.log('Operations priority checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
