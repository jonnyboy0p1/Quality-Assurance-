// Demo screenshot: Trend & Projection forecast card with Ops target pacing.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const VARIANT = path.join(__dirname, '..', 'Variant Piles.user.js');
const OUT = path.join(__dirname, '..', 'docs', 'screenshots', 'Variant Piles');
const DEMO = path.join(OUT, 'Trend-Ops-Target-DEMO.png');

function sampleValues(options) {
  const areas = {
    'Transfer Out Dock': [1850, -0.18], EOL: [940, -0.30], 'Inbound Dock': [3900, -0.22],
    Jackpot: [2600, 0.06], 'RME Amnesty': [720, -0.12], RPND: [4800, -0.26], Sort: [1350, -0.34]
  };
  let seed = 7;
  const rand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const values = {
    'bydaytm-autopull': false,
    'bydaytm-panel-open': true,
    'bydaytm-theme': options.theme || 'dark',
    'bydaytm-palette': options.palette || 'classic',
    'bydaytm-counts-collapsed': options.collapsed !== false,
    'bydaytm-ops-collapsed': options.opsOpen ? false : true
  };
  const start = Date.UTC(2026, 9, 4);
  for (let d = 0; d <= 14; d++) {
    const date = new Date(start + d * 86400000).toISOString().slice(0, 10);
    for (const code of ['FHD', 'FHN', 'BHD', 'BHN']) {
      const today = date === '2026-10-18' && code === 'FHD';
      if (date === '2026-10-18' && code !== 'FHD') continue;
      const sheet = { config: { counts: 4 }, areas: {} };
      for (const [name, [base, trend]] of Object.entries(areas)) {
        const sos = Math.round(base * (0.85 + rand() * 0.3) / 5) * 5;
        const counts = {};
        const last = today ? 2 : 4;
        for (let n = 1; n <= last; n++) {
          const progress = (n - 1) / 3;
          counts[String(n)] = Math.max(0, Math.round(sos * (1 + trend * progress + (rand() - 0.5) * 0.06) / 5) * 5);
        }
        sheet.areas[name] = counts;
      }
      values[`bydaytm-piles-${date}~${code}`] = sheet;
    }
  }
  return values;
}

async function open(browser) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 1100 }, deviceScaleFactor: 2 });
  const values = sampleValues({ collapsed: false });
  await page.addInitScript(values => {
    const NativeDate = Date;
    const now = NativeDate.parse('2026-10-18T19:10:00.000Z');
    class FixedDate extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    }
    window.Date = FixedDate;
    const store = new Map(Object.entries(values).map(([k, v]) => [k, JSON.stringify(v)]));
    window.GM_info = { script: { version: '1.17.0.0' } };
    window.GM_getValue = (key, fallback) => store.has(key) ? store.get(key) : fallback;
    window.GM_setValue = (key, value) => store.set(key, value);
    window.GM_deleteValue = key => store.delete(key);
    window.GM_listValues = () => Array.from(store.keys());
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
  }, values);
  await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
    status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
  }));
  await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles/history');
  await page.addScriptTag({ content: fs.readFileSync(VARIANT, 'utf8') });
  const host = page.locator('#variantpiles-host');
  await host.locator('#pageTabs').waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  return { page, host };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PS_PILES_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const { page, host } = await open(browser);
    await host.locator('#opsTarget').fill('9000');
    await host.locator('#opsTiming').selectOption('eos');
    await host.locator('#applyOpsTarget').click();
    await page.waitForTimeout(200);
    await host.locator('#pageTabs button[data-page="trend"]').click();
    await page.waitForTimeout(400);
    await host.locator('#trendForecast .forecast-card').screenshot({ path: DEMO });
    console.log('saved', DEMO);
    await page.close();
  } finally {
    await browser.close();
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
