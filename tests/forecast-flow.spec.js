const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');

async function openScenario(browser, withSos, secondCount = null, eosCount = null) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.addInitScript(({ withSos, secondCount, eosCount }) => {
    const NativeDate = Date;
    const now = NativeDate.parse('2026-10-05T15:00:00.000Z');
    class FixedDate extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    }
    window.Date = FixedDate;
    const sheet = (counts) => ({ config: { counts: 4 }, areas: { Sort: counts } });
    const values = new Map([
      ['bydaytm-autopull', JSON.stringify(false)],
      ['bydaytm-panel-open', JSON.stringify(true)],
      ['bydaytm-theme', JSON.stringify('dark')],
      ['bydaytm-counts-collapsed', JSON.stringify(true)],
      ['bydaytm-piles-2026-10-04~FHN', JSON.stringify(sheet({ '4': 1000 }))],
      ['bydaytm-piles-2026-09-27~FHN', JSON.stringify(sheet({ '4': 1000 }))],
      ['bydaytm-piles-2026-09-28~FHD', JSON.stringify(sheet({ '1': 1100, '2': 1000, '3': 900, '4': 800 }))],
      ['bydaytm-piles-2026-09-28~FHN', JSON.stringify(sheet({ '1': 850, '4': 1000 }))],
      ['bydaytm-piles-2026-09-29~FHD', JSON.stringify(sheet({ '1': 1100, '2': 1000, '3': 900, '4': 800 }))],
      ['bydaytm-piles-2026-09-29~FHN', JSON.stringify(sheet({ '1': 850, '4': 1000 }))]
    ]);
    if (withSos) {
      const counts = { '1': 1100 };
      if (secondCount !== null) counts['2'] = secondCount;
      if (eosCount !== null) { counts['3'] = 800; counts['4'] = eosCount; }
      values.set('bydaytm-piles-2026-10-05~FHD', JSON.stringify(sheet(counts)));
    }
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => Array.from(values.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
  }, { withSos, secondCount, eosCount });
  await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
    status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
  }));
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
  await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
  return page;
}

async function main() {
  const build = fs.readFileSync(SCRIPT, 'utf8').match(/^\/\/ @version\s+(\S+)$/m)[1];
  const browser = await chromium.launch({ headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    const pending = await openScenario(browser, false);
    await pending.locator('#pageTabs button[data-page="handoff"]').click();
    assert.match(await pending.locator('#handoffSnapshot').innerText(), /Predicted SOS[\s\S]*1,100/i,
      'the prior night EOS predicts the day SOS before a count is recorded');
    await pending.close();

    const page = await openScenario(browser, true);
    await page.locator('#pageTabs button[data-page="handoff"]').click();
    const handoff = await page.locator('#forecastSnapshot').innerText();
    assert.match(handoff, /Projected current EOS[\s\S]*800/i,
      'the outbound handoff uses the projected last count of the current shift');
    assert.match(handoff, /Expected next SOS[\s\S]*850/i,
      'the next shift inherits the current EOS plus the historical handoff change');
    await page.locator('#pspiles-host #wrap').screenshot({ path: screenshot(build, 'Handoff-Forecast') });
    // Movers inside the bordered card keep the card's 12px inset instead of touching its edges.
    const mover = page.locator('#forecastSnapshot .forecast-card .snapshot-mover').first();
    const inset = await mover.evaluate(row => {
      const card = row.closest('.forecast-card').getBoundingClientRect();
      const name = row.querySelector('.name').getBoundingClientRect(), delta = row.querySelector('.delta').getBoundingClientRect();
      return [Math.round(name.left - card.left), Math.round(card.right - delta.right)];
    });
    assert.ok(inset[0] >= 12 && inset[1] >= 12, 'forecast movers are inset from the card edges: ' + inset);
    await page.locator('#forecastSnapshot .forecast-card').screenshot({ path: screenshot(build, 'Handoff-Forecast-Card') });
    await page.locator('#pageTabs button[data-page="trend"]').click();
    assert.doesNotMatch(await page.locator('#trendForecast').innerText(), /Next shift forecast/i);
    const counts = await page.locator('#trendForecast').innerText();
    assert.match(counts, /Piles inherited · current SOS[\s\S]*1,100/i,
      'the shift shows how many piles it received at SOS');
    assert.match(counts, /Piles passed on · projected EOS[\s\S]*800/i,
      'the projected final count is labeled as piles passed to the next shift');
    assert.match(counts, /Next shift expected SOS[\s\S]*850/i,
      'the next shift starting estimate remains separate from the count passed on');
    assert.match(counts, /SOS[\s\S]*1,100[\s\S]*2nd[\s\S]*1,000[\s\S]*3rd[\s\S]*900[\s\S]*EOS[\s\S]*800/i,
      'the SOS and historical within-shift changes predict the three remaining counts');
    await page.locator('#pspiles-host #wrap').screenshot({ path: screenshot(build, 'Count-Forecast') });
    await page.close();

    const updated = await openScenario(browser, true, 900);
    await updated.locator('#pageTabs button[data-page="trend"]').click();
    const revised = await updated.locator('#trendForecast').innerText();
    assert.match(revised, /Piles passed on · projected EOS[\s\S]*700[\s\S]*Next shift expected SOS[\s\S]*750/i,
      'both the passed-on and next-shift estimates update after a new count');
    assert.match(revised, /2nd · actual[\s\S]*900[\s\S]*3rd · predicted[\s\S]*800[\s\S]*EOS · predicted[\s\S]*700/i,
      'a new actual count recalibrates the remaining predictions');
    await updated.close();

    const complete = await openScenario(browser, true, 900, 650);
    await complete.locator('#pageTabs button[data-page="trend"]').click();
    assert.match(await complete.locator('#trendForecast').innerText(),
      /Piles passed on · actual EOS[\s\S]*650[\s\S]*Next shift expected SOS[\s\S]*700/i,
      'the recorded EOS replaces the passed-on projection when the shift finishes');
    await complete.close();
  } finally { await browser.close(); }
  console.log('Forecast flow checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
