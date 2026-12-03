// Exercises the shipped UI with deterministic sheets; no live site access.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');

async function verifyShiftStandings(browser, source) {
  const build = source.match(/@version\s+(\S+)/)[1];
  const page = await browser.newPage({ viewport: { width: 1200, height: 2200 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeDate = Date;
    const now = NativeDate.parse('2026-09-28T03:00:00Z');
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    const values = new Map([
      ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'false'],
      ['bydaytm-theme', '"dark"'], ['bydaytm-counts-collapsed', 'true'],
      // These fixtures pick crews freely to exercise ranking math; skip the one-time schedule repair.
      ['bydaytm-crew-split-week-fixed', 'true']
    ]);
    function sheet(date, code, inbound, sort, extra) {
      values.set(`bydaytm-piles-${date}~${code}`, JSON.stringify({
        config: { counts: 4 }, areas: {
          'Inbound Dock': { '1': 5000, '4': inbound },
          Sort: { '1': 2000, '4': sort }, ...extra
        }
      }));
    }
    sheet('2026-09-20', 'FHN', 3000, 1500); // 2500 cleared per shift.
    sheet('2026-09-21', 'FHN', 3000, 1500);
    sheet('2026-09-22', 'FHN', 3000, 1500);
    sheet('2026-09-23', 'FHN', 3000, 1500);
    sheet('2026-09-24', 'BHD', 3000, 2200); // 1800 cleared, Sort grew 200.
    sheet('2026-09-20', 'FHD', 3500, 2500); // 1000 cleared, Sort grew 500.
    sheet('2026-09-21', 'FHD', 3500, 2500);
    sheet('2026-09-25', 'BHN', 4500, 2700); // -200 cleared: piles grew.
    sheet('2026-09-26', 'BHN', 0, 0, { // Mismatched endpoint coverage: excluded.
      Jackpot: { '1': 300 }
    });
    values.set('bydaytm-piles-2026-09-22~BHD', JSON.stringify({
      config: { counts: 4 }, areas: { 'Inbound Dock': { '1': 9000, '3': 100 } }
    })); // In progress: last available count is not EOS.
    sheet('2026-09-10', 'BHN', 0, 0); // Month changes the ranking: 6800 / 2 = 3400.
    sheet('2026-08-31', 'BHN', 0, 0); // Outside the month.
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
    status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
  }));
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  const host = page.locator('#pspiles-host');
  await host.locator('#pageTabs button[data-page="rank"]').click();
  const card = host.locator('#shiftStandings');
  assert.equal(await card.count(), 1, 'Rank includes the four-crew comparison');
  assert.equal(await host.locator('#rankPage').isVisible(), true);
  assert.equal(await host.locator('#trendPage').isVisible(), false);
  assert.equal(await host.locator('#trendPage #shiftStandings').count(), 0,
    'standings have moved out of Trend & Projection');
  await host.locator('#standingsDate').fill('2026-09-20');
  await host.locator('#standingsDate').dispatchEvent('change');
  assert.equal(await card.locator('#rankDashboard').isVisible(), true,
    'the redesigned dashboard is the default Rank view');
  await card.locator('#rankClassicDetails summary').click();
  const building = card.locator('#buildingStandings');
  assert.equal(await building.count(), 1, 'the period includes a building-wide rollup');
  assert.equal(await building.locator('[data-metric="sos"] b').innerText(), '7,000');
  assert.equal(await building.locator('[data-metric="eos"] b').innerText(), '5,300');
  assert.equal(await building.locator('[data-metric="average"] b').innerText(), '1,700',
    'building averages weight all eight completed records, rather than averaging four crew averages');
  assert.match(await building.innerText(), /13,600/);
  assert.match(await building.innerText(), /8 completed/);
  assert.deepEqual(await card.locator('.standing-row').evaluateAll(elements => elements.map(el => el.dataset.code)),
    ['FHN', 'FHD', 'BHD', 'BHN'], 'default scoring ranks total net clearance');
  assert.equal(await card.locator('#standingsRows').evaluate(el => getComputedStyle(el).display), 'grid',
    'the four shifts are tiles rather than long stacked rows');
  let boxes = await card.locator('.standing-row').evaluateAll(elements => elements.map(el => {
    const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, bottom: r.bottom };
  }));
  assert.equal(boxes[0].y, boxes[1].y, 'compact mode places two tiles side by side');
  assert.equal(boxes[2].y, boxes[3].y);
  assert.ok(boxes[2].y > boxes[0].y, 'all four shifts form two rows');
  assert.deepEqual(await card.locator('.podium-member').evaluateAll(elements => elements.map(el => el.dataset.crew)),
    ['FHD', 'FHN', 'BHD'], 'podium displays second, first, third by the selected scoring metric');
  await page.setViewportSize({ width: 1200, height: 900 });
  assert.equal(await card.locator('#rankClassicDetails').evaluate(el => el.open), true,
    'the legacy detail cards remain available when expanded');
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Tiles-Dark') });
  await page.setViewportSize({ width: 380, height: 1000 });
  const tabSizes = await host.locator('#pageTabs button').evaluateAll(elements => elements.map(element => ({
    label: element.textContent, scroll: element.scrollWidth, width: element.clientWidth
  })));
  assert.equal(tabSizes.every(tab => tab.scroll <= tab.width), true,
    'all four tab labels fit in the narrow floating window: ' + JSON.stringify(tabSizes));
  await page.setViewportSize({ width: 1200, height: 2200 });
  await host.locator('#standingsRankBy').selectOption('generated');
  assert.deepEqual(await card.locator('.standing-row').evaluateAll(elements => elements.map(el => el.dataset.code)),
    ['BHN', 'BHD', 'FHD', 'FHN'], 'generation ranks EOS minus SOS, highest first');
  assert.match(await card.locator('[data-code="BHN"] .standing-result').innerText(), /200.*PS generated/s);
  assert.match(await card.locator('[data-code="BHD"] .standing-result').innerText(), /1,800.*PS reduced/s,
    'net reductions keep their direction rather than appearing as generated piles');
  assert.match(await card.locator('[data-code="BHN"] .standing-drivers').innerText(), /Sort.*700/s);
  assert.match(await card.locator('[data-code="BHN"] .standing-sample').innerText(), /1 completed.*1 incomplete/s);
  assert.match(await building.locator('.standings-leader-generated').innerText(), /BH Nights.*200.*PS generated/s);
  assert.match(await card.locator('[data-code="BHN"] .standing-why').innerText(), /Why.*700.*500.*\+200/s,
    'the generation explanation reconciles growing areas, reductions, and net growth');
  const generationColors = () => card.evaluate(el => {
    const root = getComputedStyle(el);
    const resolve = value => {
      const probe = document.createElement('span'); probe.style.color = value; el.append(probe);
      const color = getComputedStyle(probe).color; probe.remove(); return color;
    };
    const expected = ['--bad-ink', '--warn-ink', '--ok-ink', '--good-ink']
      .map(name => resolve(root.getPropertyValue(name).trim()));
    const badges = [...el.querySelectorAll('#standingsRows .standing-row')]
      .map(row => getComputedStyle(row.querySelector('.standing-rank')).color);
    const podium = [1, 2, 3].map(place =>
      getComputedStyle(el.querySelector(`.podium-place[data-place="${place}"]`)).color);
    return { expected, badges, podium };
  });
  let colors = await generationColors();
  assert.deepEqual(colors.badges, colors.expected,
    'generated rank colors run red, orange, yellow, green even when some shifts reduced piles');
  assert.deepEqual(colors.podium, colors.expected.slice(0, 3),
    'the podium uses the same relative struggle colors');
  await card.locator('[data-code="BHN"] .standing-open').click();
  assert.match(await card.locator('#standingsDetail').innerText(), /Period net PS generated.*200/s);
  assert.match(await card.locator('#standingsDetail thead').innerText(), /Net PS generated/);
  assert.match(await card.locator('#standingsDetail .standing-why').innerText(), /Sort.*\+700.*500.*\+200/s);
  await card.locator('#rankReturn').click();
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Generated-Week') });
  await host.locator('#themeToggle').click();
  colors = await generationColors();
  assert.deepEqual(colors.badges, colors.expected, 'the same rank severity order works in light mode');
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Generated-Light') });
  await host.locator('#themeToggle').click();
  await host.locator('#themeToggle').click();
  await host.locator('#standingsWeek').selectOption('month');
  assert.deepEqual(await card.locator('.standing-row').evaluateAll(elements => elements.map(el => el.dataset.code)),
    ['BHD', 'FHD', 'BHN', 'FHN'], 'monthly net generation includes all completed dates, even earlier reductions');
  assert.match(await card.locator('[data-code="BHN"] .standing-result').innerText(), /6,800.*PS reduced/s);
  assert.match(await building.locator('.standings-leader-generated').innerText(), /No net PS growth/);
  colors = await generationColors();
  assert.deepEqual(colors.badges, colors.expected,
    'relative colors still distinguish the most struggling crew when every crew reduced piles');
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Generated-Month') });
  await host.locator('#standingsWeek').selectOption('2026-09-20');
  await host.locator('#standingsRankBy').selectOption('average');
  let rows = card.locator('.standing-row');
  assert.deepEqual(await rows.evaluateAll(elements => elements.map(el => el.dataset.code)),
    ['FHN', 'BHD', 'FHD', 'BHN'], 'rank uses average clearance, including both middle crews');
  assert.deepEqual(await card.locator('.podium-member').evaluateAll(elements => elements.map(el => el.dataset.crew)),
    ['BHD', 'FHN', 'FHD'], 'changing the scoring metric updates the podium too');
  const lead = card.locator('[data-code="FHN"]');
  assert.match(await lead.innerText(), /2,500/);
  assert.match(await lead.innerText(), /10,000/, 'period totals remain visible beside averages');
  assert.match(await lead.innerText(), /4 completed/);
  assert.match(await lead.innerText(), /Inbound Dock/);
  const second = card.locator('[data-code="BHD"]');
  assert.match(await second.innerText(), /Sort.*200/s, 'second place still explains its growing area');
  assert.match(await second.innerText(), /1 in progress/);
  const last = card.locator('[data-code="BHN"]');
  assert.match(await last.innerText(), /200.*added/s, 'negative clearance appears as accumulation');
  assert.match(await last.innerText(), /Sort.*700/s);
  assert.match(await last.innerText(), /1 incomplete/);
  await lead.locator('.standing-open').click();
  const detail = card.locator('#standingsDetail');
  assert.equal(await detail.isVisible(), true, 'clicking a tile opens its separate detail view');
  assert.equal(await card.locator('#standingsOverview').isVisible(), false,
    'full metrics replace the overview rather than making the tiles taller');
  assert.equal(await detail.locator('[data-metric="sos"] b').innerText(), '7,000');
  assert.equal(await detail.locator('[data-metric="eos"] b').innerText(), '4,500');
  assert.equal(await detail.locator('[data-metric="average"] b').innerText(), '2,500');
  assert.match(await detail.innerText(), /5,000/);
  assert.match(await detail.innerText(), /3,000/);
  assert.equal(await detail.locator('tbody tr').count(), 2, 'expanded rows show every measured area');
  assert.match(await detail.innerText(), /Handoff gap: \+1,000/,
    'handoff accumulation stays separate from ranked SOS-to-EOS clearance');
  await host.locator('#standingsRankBy').selectOption('total');
  assert.equal(await detail.isVisible(), true,
    'expanded shift metrics survive a standings refresh');
  assert.equal(await lead.locator('.standing-open').getAttribute('aria-expanded'), 'true');
  await host.locator('#standingsRankBy').selectOption('average');
  await card.screenshot({ path: screenshot(build, 'Rank-Detail') });
  await card.locator('#rankReturn').click();
  assert.equal(await detail.isVisible(), false, 'Back returns to all four tiles');
  assert.equal(await card.locator('#standingsOverview').isVisible(), true);
  assert.equal(await lead.locator('.standing-open').evaluate(el => el === el.getRootNode().activeElement), true,
    'Back restores keyboard focus to the selected tile');
  await card.locator('.podium-member[data-crew="FHN"]').click();
  assert.equal(await detail.isVisible(), true, 'podium entries also open shift metrics');
  await page.keyboard.press('Escape');
  assert.equal(await detail.isVisible(), false, 'Escape returns from the detail view');
  await host.locator('#standingsWeek').selectOption('month');
  assert.equal(await card.locator('.standing-row').first().getAttribute('data-code'), 'BHN',
    'monthly standings include September history and exclude August');
  assert.match(await card.locator('[data-code="BHN"]').innerText(), /3,400/);
  assert.match(await building.locator('.standings-leader-total').innerText(), /FH Nights.*10,000/s,
    'monthly total-clearance leader can differ from the best average');
  assert.match(await building.locator('.standings-leader-average').innerText(), /BH Nights.*3,400/s,
    'monthly average-clearance leader is stated separately');
  await host.locator('#standingsDate').fill('2026-10-04');
  await host.locator('#standingsDate').dispatchEvent('change');
  assert.equal(await card.locator('.standing-row').count(), 4, 'empty periods keep all four crews');
  assert.equal(await card.locator('.standing-rank').allTextContents().then(items => items.every(item => item === '—')), true,
    'crews without completed records get no fabricated rank');
  assert.match(await card.innerText(), /No completed shifts/);
  assert.equal(await building.locator('[data-metric="sos"] b').innerText(), '—',
    'an empty building period reports unknown averages, not zero piles');
  assert.equal(await card.locator('.podium-member').count(), 0, 'empty periods have no fabricated medal winners');
  await page.evaluate(() => {
    for (const code of ['FHD', 'FHN']) {
      window.GM_setValue(`bydaytm-piles-2026-10-11~${code}`, JSON.stringify({
        config: { counts: 4 }, areas: { Sort: { '1': 3000, '4': 1000 } }
      }));
    }
    window.GM_setValue('bydaytm-piles-2026-10-12~BHD', JSON.stringify({
      config: { counts: 4 }, areas: { Sort: { '1': 0, '4': 0 } }
    }));
  });
  await host.locator('#standingsDate').fill('2026-10-11');
  await host.locator('#standingsDate').dispatchEvent('change');
  assert.deepEqual(await card.locator('.standing-rank').allTextContents(), ['1', '1', '3', '—'],
    'equal average clearance shares a rank and missing crews remain unranked');
  assert.equal(await card.locator('.podium-place[data-place="1"] .podium-member').count(), 2,
    'tied first-place crews share the gold podium');
  assert.equal(await card.locator('.podium-place[data-place="2"] .podium-member').count(), 0,
    'a tie does not invent a second-place crew');
  assert.match(await card.locator('[data-code="BHD"]').innerText(), /Clearance % unavailable/,
    'recorded zero piles remain valid without dividing by zero');
  await host.locator('#pageTabs button[data-page="trend"]').click();
  assert.equal(await host.locator('#trendPage').isVisible(), true);
  assert.equal(await host.locator('#rankPage').isVisible(), false);
  await host.locator('#pageTabs button[data-page="rank"]').click();
  assert.equal(await host.locator('#rankPage').isVisible(), true,
    'returning from Trend restores the independent Rank page');
  await host.locator('#standingsDate').fill('2026-09-20');
  await host.locator('#standingsDate').dispatchEvent('change');
  await page.setViewportSize({ width: 1440, height: 900 });
  for (let i = 0; i < 22; i++) await host.locator('#resizeGrip').press('ArrowRight');
  boxes = await card.locator('.standing-row').evaluateAll(elements => elements.map(el => el.getBoundingClientRect().y));
  assert.equal(boxes.every(y => y === boxes[0]), true,
    'widening the actual floating window puts all four shift tiles on one row');
  assert.equal(await host.locator('main').evaluate(el => el.scrollHeight <= el.clientHeight + 1), true);
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Tiles-Wide') });
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Navigation-Wide') });
  await host.locator('#resizeGrip').dblclick();
  await host.locator('#themeToggle').click();
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Tiles-Light') });
  await host.locator('#standingsRankBy').selectOption('total');
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Navigation-Light') });
  // Preview the shipped layout with test data, not AI-generated or live corporate counts.
  await host.locator('#standingsRankBy').selectOption('total');
  await host.locator('#headerMetToggle').click();
  await host.locator('#historyTools summary').click();
  await host.locator('#historyPreset').selectOption('lastWeek');
  await host.locator('#historyPreset').blur();
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'MET-History-Light') });
  await host.locator('#themeToggle').click();
  await host.locator('#themeToggle').click(); // Light -> System -> Dark.
  assert.equal(await host.locator('#wrap').getAttribute('data-theme'), 'dark');
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'MET-History-Dark') });
  await host.locator('#historyTools summary').click();
  await host.locator('#wrap').screenshot({ path: screenshot(build, 'Rank-Navigation-Dark') });
  // A growing shift and a reducing shift within the same period must offset,
  // and zero/incomplete records must not invent growth or a completed sample.
  await page.evaluate(() => {
    const put = (date, code, from, to) => window.GM_setValue(`bydaytm-piles-${date}~${code}`,
      JSON.stringify({ config: { counts: 4 }, areas: { Sort: { '1': from, '4': to } } }));
    put('2026-11-15', 'FHD', 1000, 3000); // +2000
    put('2026-11-16', 'FHD', 3000, 1500); // -1500: net +500
    put('2026-11-17', 'BHD', 1000, 1500); // tied +500
    put('2026-11-18', 'FHN', 0, 0);
    put('2026-11-01', 'FHD', 1000, 2000); // monthly-only +1000
    window.GM_setValue('bydaytm-piles-2026-11-19~BHN', JSON.stringify({
      config: { counts: 4 }, areas: { Sort: { '1': 1000, '3': 8000 } }
    }));
  });
  await host.locator('#standingsDate').fill('2026-11-15');
  await host.locator('#standingsDate').dispatchEvent('change');
  await host.locator('#standingsRankBy').selectOption('generated');
  assert.deepEqual(await card.locator('.standing-rank').allTextContents(), ['1', '1', '3', '—']);
  assert.match(await card.locator('[data-code="FHD"] .standing-result').innerText(), /500.*PS generated/s,
    'within-period reductions offset growth');
  assert.match(await card.locator('[data-code="FHN"] .standing-result').innerText(), /0.*net PS generated/s);
  assert.match(await card.locator('[data-code="BHN"]').innerText(), /No completed shifts/);
  assert.match(await building.locator('.standings-leader-generated').innerText(), /FH Days.*BH Days.*500/s);
  await host.locator('#standingsWeek').selectOption('month');
  assert.match(await card.locator('[data-code="FHD"] .standing-result').innerText(), /1,500.*PS generated/s);
  assert.equal(await card.locator('.standing-row').first().getAttribute('data-code'), 'FHD');
  await host.locator('#standingsDate').fill('2027-01-03');
  await host.locator('#standingsDate').dispatchEvent('change');
  assert.deepEqual(await card.locator('.standing-rank').allTextContents(), ['—', '—', '—', '—']);
  assert.equal(await card.locator('.podium-member').count(), 0);
  assert.match(await building.locator('.standings-leader-generated').innerText(), /No completed shifts/);
  assert.deepEqual(errors, []);
  await page.close();
}

module.exports = { verifyShiftStandings };

if (require.main === module) {
  (async () => {
    const browser = await chromium.launch({ headless: true,
      executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
    try {
      await verifyShiftStandings(browser, fs.readFileSync(SCRIPT, 'utf8'));
      console.log('Weekly and monthly shift standings checks passed.');
    } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
