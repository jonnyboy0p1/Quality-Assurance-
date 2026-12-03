// Runs the real userscript UI; only the corporate server, clock and GM storage are simulated.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

async function openControls(browser, source, now = '2026-01-03T03:00:00Z') {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  const errors = [], requests = [];
  let activeDate = '2026-01-02';
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ now }) => {
    const NativeDate = Date;
    let time = NativeDate.parse(now);
    window.__setTestNow = value => { time = NativeDate.parse(value); };
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [time])); }
      static now() { return time; }
    };
    const timeout = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 250 ? 0 : ms, ...args);
    const values = new Map([
      ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'false'],
      ['bydaytm-theme', '"dark"'], ['bydaytm-counts-collapsed', 'true'],
      ['bydaytm-piles-2026-01-02~BHN', JSON.stringify({ config: { counts: 4 },
        areas: { 'Inbound Dock': { '1': 1000, '4': 700 }, Sort: { '1': 200, '4': 300 } } })]
    ]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
  }, { now });
  await page.route('https://count-portal.corp.example.com/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/report')) {
      requests.push({ date: url.searchParams.get('audit_date'), shift: url.searchParams.get('audit_shift'),
        n: url.searchParams.get('audit_number') });
      return route.fulfill({ status: 404, body: 'Report unavailable' });
    }
    const links = ['Days', 'Nights'].flatMap(shift => [1, 2, 3, 4].map(n =>
      `<a class="btn-success" href="/SITE1/icqa/piles/report?audit_date=${activeDate}&audit_number=${n}&audit_shift=${shift}">${shift} #${n}</a>`));
    return route.fulfill({ status: 200, contentType: 'text/html', body: `<html><body>${links.join('')}</body></html>` });
  });
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: source });
  return { page, host: page.locator('#pspiles-host'), errors, requests,
    setActiveDate: date => { activeDate = date; } };
}

async function verifyMetUrgency(browser, source) {
  // Catches a toggle that extends EOS but leaves stale/green urgency cues, or recolors pile results.
  const { page, host, errors } = await openControls(browser, source);
  try {
    const wrap = host.locator('#wrap'), met = host.locator('#headerMetToggle');
    const readColors = () => host.locator('#wrap').evaluate(el => {
      const style = selector => getComputedStyle(el.querySelector(selector));
      return { border: getComputedStyle(el).borderTopColor, header: style('.top').backgroundColor,
        clock: style('#headerClock').borderTopColor, button: style('#headerMetToggle').backgroundColor,
        good: style('.compact-row.down small').color, bad: style('.compact-row.up small').color,
        body: style('main').backgroundColor };
    });
    for (const theme of ['dark', 'light']) {
      if (await wrap.getAttribute('data-theme') !== theme) await host.locator('#themeToggle').click();
      const off = await readColors();
      const count = await host.locator('#opsTimeRemaining').innerText();
      await met.click();
      const on = await readColors();
      const rgb = on.button.match(/\d+/g).map(Number);
      assert.ok(rgb[0] > rgb[1] * 1.5 && rgb[0] > rgb[2] * 1.5,
        'MET: On has a red urgency button, not the green successful-pull treatment');
      assert.notEqual(on.border, off.border, 'MET highlights the floating frame');
      assert.notEqual(on.header, off.header, 'MET adds a subtle header hue');
      assert.notEqual(on.clock, off.clock, 'MET highlights the EOS countdown');
      assert.equal(on.good, off.good, 'MET never changes cleared-pile colors');
      assert.equal(on.bad, off.bad, 'MET never changes growing-pile colors');
      assert.equal(on.body, off.body, 'MET does not tint the dashboard body');
      assert.match(await host.locator('#clockCutoffLabel').innerText(), /MET EOS/,
        'the urgency timer includes a text cue, not just color');
      assert.equal(await host.locator('#opsTimeRemaining').innerText(), '09h 30m');
      await host.locator('#pageTabs button[data-page="rank"]').click();
      assert.notEqual((await readHeaderColors(host)).border, off.border, 'MET remains highlighted on Rank');
      await host.locator('#pageTabs button[data-page="counts"]').click();
      await host.locator('#minimizePanel').click();
      assert.equal(await host.locator('#headerClock').isVisible(), true, 'minimized MET still shows urgency and time');
      await host.locator('#minimizePanel').click();
      await met.click();
      assert.deepEqual(await readColors(), off, 'MET: Off restores every normal color in either theme');
      assert.equal(await host.locator('#opsTimeRemaining').innerText(), count, 'standard cutoff is restored');
    }
    await host.locator('#opsPlannerToggle').click();
    await host.locator('#opsMetToggle').click();
    assert.equal(await met.getAttribute('aria-pressed'), 'true', 'planner MET and header MET stay synchronized');
    assert.match(await host.locator('#clockCutoffLabel').innerText(), /MET EOS/);
    const onBorder = (await readHeaderColors(host)).border;
    await host.locator('#shiftCode').selectOption('BHD');
    assert.notEqual((await readHeaderColors(host)).border, onBorder, 'another saved shift does not inherit MET urgency');
    await host.locator('#shiftCode').selectOption('BHN');
    assert.equal((await readHeaderColors(host)).border, onBorder, 'returning to the MET sheet restores urgency');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

async function readHeaderColors(host) {
  return host.locator('#wrap').evaluate(el => ({ border: getComputedStyle(el).borderTopColor }));
}

async function verifyHistoryPresets(browser, source) {
  // Catches missing presets, calendar/operational-date drift, wrong month count, and week/month view mismatches.
  const { page, host, errors, requests, setActiveDate } = await openControls(browser, source);
  try {
    // Remove the MET fixture so every expected historical report is uncached.
    await page.evaluate(() => window.__gmValues.delete('bydaytm-piles-2026-01-02~BHN'));
    await host.locator('#pageTabs button[data-page="rank"]').click();
    await host.locator('#historyTools summary').click();
    assert.equal(await host.locator('#historyPreset').count(), 1, 'history provides the approved compact range selector');
    const headingBox = await host.locator('#rankPage h2').boundingBox();
    const disclosureBox = await host.locator('#historyTools summary').boundingBox();
    assert.ok(Math.abs(headingBox.y - disclosureBox.y) < 10,
      'expanded history keeps its disclosure beside Rank, without a wasted full-width heading row');
    const rangeBackground = await host.locator('#historyPreset').evaluate(el => getComputedStyle(el).backgroundColor);
    assert.equal(rangeBackground.match(/\d+/g).slice(0, 3).every(channel => Number(channel) < 128), true,
      'the dark history selector does not fall back to a bright browser-default field');
    assert.deepEqual(await host.locator('#historyPreset option').allTextContents(), [
      'This week', 'Last week', 'Selected week', 'This month', 'Last 2 months', 'Last 3 months', 'Last 4 months', 'Selected month'
    ]);
    async function pull(preset, input, start, end, total, period, anchor) {
      await host.locator('#historyPreset').selectOption(preset);
      if (input) {
        const field = host.locator(preset === 'selectedWeek' ? '#historyWeek' : '#historyMonth');
        await field.fill(input);
        await field.dispatchEvent('change');
      }
      assert.match(await host.locator('#historyRangeLabel').innerText(), new RegExp(`${start}.*${end}`),
        'the preview names the exact range that will be checked');
      requests.length = 0;
      await host.locator('#pullHistoryRange').click();
      await page.waitForFunction(() => document.querySelector('#pspiles-host').shadowRoot
        .querySelector('#historyStatus').dataset.state === 'complete', null, { timeout: 60000 });
      assert.equal(requests.length, total, `${preset} checks only its range, both shifts and four counts`);
      assert.equal(requests[0].date, start);
      assert.equal(requests[requests.length - 1].date, end);
      assert.equal(requests.every(r => r.date >= start && r.date <= end), true, `${preset} excludes future/outside dates`);
      assert.deepEqual([...new Set(requests.map(r => `${r.shift} ${r.n}`))].sort(),
        ['Days 1', 'Days 2', 'Days 3', 'Days 4', 'Nights 1', 'Nights 2', 'Nights 3', 'Nights 4']);
      assert.equal(await host.locator('#standingsWeek').inputValue(), period === 'month' ? 'month' : anchor,
        'Rank follows the imported week or monthly All weeks view');
      assert.equal(await host.locator('#standingsDate').inputValue(), anchor, 'Rank follows the imported week or ending month');
    }
    await pull('thisWeek', null, '2025-12-28', '2026-01-02', 48, 'week', '2025-12-28');
    await pull('lastWeek', null, '2025-12-21', '2025-12-27', 56, 'week', '2025-12-21');
    await pull('selectedWeek', '2025-12-09', '2025-12-07', '2025-12-13', 56, 'week', '2025-12-07');
    assert.equal(await host.locator('#historyWeek').isVisible(), true);
    assert.equal(await host.locator('#historyMonth').isVisible(), false);
    await pull('thisMonth', null, '2026-01-01', '2026-01-02', 16, 'month', '2026-01-01');
    await pull('months2', null, '2025-12-01', '2026-01-02', 264, 'month', '2026-01-01');
    await pull('months3', null, '2025-11-01', '2026-01-02', 504, 'month', '2026-01-01');
    await pull('months4', null, '2025-10-01', '2026-01-02', 752, 'month', '2026-01-01');
    await pull('selectedMonth', '2024-02', '2024-02-01', '2024-02-29', 232, 'month', '2024-02-01');
    assert.equal(await host.locator('#historyWeek').isVisible(), false);
    assert.equal(await host.locator('#historyMonth').isVisible(), true);
    await host.locator('#historyPreset').selectOption('selectedWeek');
    await host.locator('#historyWeek').fill('2026-01-10');
    requests.length = 0;
    await host.locator('#pullHistoryRange').click();
    assert.equal(requests.length, 0, 'a future selected week makes no report requests');
    assert.match(await host.locator('#historyStatus').innerText(), /not started|future/i);
    await host.locator('#historyWeek').fill('');
    await host.locator('#pullHistoryRange').click();
    assert.equal(await host.locator('#historyStatus').getAttribute('data-state'), 'error');
    assert.equal(requests.length, 0, 'an empty week is rejected before fetching');

    await page.evaluate(() => window.__setTestNow('2026-01-04T06:00:00Z')); // Sunday midnight: Saturday Nights.
    setActiveDate('2026-01-03');
    await pull('thisWeek', null, '2025-12-28', '2026-01-03', 56, 'week', '2025-12-28');
    await page.evaluate(() => window.__setTestNow('2026-01-04T13:00:00Z')); // Sunday 07:00 starts the new week.
    setActiveDate('2026-01-04');
    await pull('thisWeek', null, '2026-01-04', '2026-01-04', 8, 'week', '2026-01-04');
    await page.evaluate(() => window.__setTestNow('2026-01-01T06:00:00Z')); // New calendar month, previous operational date.
    setActiveDate('2025-12-31');
    await host.locator('#historyPreset').selectOption('thisMonth');
    requests.length = 0;
    await host.locator('#pullHistoryRange').click();
    assert.equal(requests.length, 0, 'a month starting before 07:00 never imports unfinished future operational dates');
    assert.match(await host.locator('#historyStatus').innerText(), /not started|future/i);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

module.exports = { openControls, verifyMetUrgency, verifyHistoryPresets };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  const source = fs.readFileSync(SCRIPT, 'utf8');
  let failed = false;
  try {
    for (const check of [verifyMetUrgency, verifyHistoryPresets]) {
      try { await check(browser, source); console.log(`${check.name} passed.`); }
      catch (error) { failed = true; console.error(error); }
    }
  } finally { await browser.close(); }
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
