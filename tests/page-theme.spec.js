// Host-page theme regression: PS Piles must theme the Count Portal page around its panel.
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

const fixture = `<!doctype html><html><head><style>
  body { background:#dcdfe3; color:#333; }
  .navbar { background:#212532; color:#ddd; border:1px solid #333; }
  .well, .modal-content { background:#fff; border:1px solid #ddd; }
  .form-control, .btn-default, .dropdown-menu { background:#fff; color:#333; border:1px solid #ccc; }
  .btn-primary { background:#337ab7; color:#fff; border:1px solid #2e6da4; }
  .btn-info { background:#5bc0de; color:#fff; border:1px solid #46b8da; }
  .btn-success { background:#5cb85c; color:#fff; }
  .table-striped tbody tr:nth-child(odd) { background:#f9f9f9; }
  .sub-table { background:#fff; }
  .sub-table th { background:#555; color:#fff; }
</style></head><body><nav class="navbar">Piles navigation</nav>
  <div class="container-fluid"><div class="well"><h1>Piles</h1>
    <input class="form-control" aria-label="Date">
    <button class="btn btn-default">Choose shift</button>
    <div class="dropdown-menu"><a href="#">First shift</a></div>
    <a class="btn btn-primary" href="#">Home</a>
    <a class="btn btn-info" href="#">Piles Definition</a>
    <a class="btn btn-success" href="#">Days #1</a>
    <table class="table table-striped"><tbody><tr><td>Count</td></tr></tbody></table>
    <table class="table table-bordered" id="area-breakdown"><tbody><tr class="subrow collapse in"><td>
      <div class="card card-body"><table class="table sub-table">
        <thead><tr><th>PS Rate</th><th>Adjusted Total</th></tr></thead>
        <tbody><tr><td>0</td><td>450</td></tr></tbody>
      </table></div>
    </td></tr></tbody></table>
  </div></div>
  <div class="modal-content">Definition</div>
</body></html>`;

async function colors(page) {
  return page.evaluate(() => {
    const color = selector => {
      const style = getComputedStyle(document.querySelector(selector));
      return { background: style.backgroundColor, gradient: style.backgroundImage,
        border: style.borderTopColor, text: style.color };
    };
    return {
      active: document.documentElement.getAttribute('data-pspiles-page-theme'),
      body: color('body'), nav: color('.navbar'), well: color('.well'), input: color('.form-control'),
      button: color('.btn-default'), menu: color('.dropdown-menu'),
      row: color('.table-striped tbody tr'), modal: color('.modal-content'),
      expandedTable: color('#area-breakdown .sub-table'),
      expandedHeader: color('#area-breakdown .sub-table th'),
      expandedCell: color('#area-breakdown .sub-table td'),
      primary: color('.btn-primary'), info: color('.btn-info'), completed: color('.btn-success')
    };
  });
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.PS_PILES_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true
  });
  try {
    const page = await browser.newPage({ colorScheme: 'light' });
    await page.addInitScript(() => {
      const values = new Map([['bydaytm-theme', JSON.stringify('dark')],
        ['bydaytm-palette', JSON.stringify('prismatic')], ['bydaytm-autopull', 'false']]);
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => [...values.keys()];
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
    });
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: fixture
    }));
    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await page.locator('#pspiles-host').waitFor({ state: 'attached' });
    const dark = await colors(page);
    assert.equal(dark.active, 'dark', 'saved dark theme also applies to the host page');
    for (const key of ['body', 'well', 'input', 'button', 'menu', 'row', 'modal']) {
      assert.notEqual(dark[key].background, 'rgb(255, 255, 255)', `${key} is dark`);
    }
    assert.equal(dark.completed.background, 'rgb(92, 184, 92)', 'completed audit status keeps its green');
    assert.equal(dark.nav.background, 'rgb(28, 25, 43)', 'the navigation uses FC+ Prismatic panel');
    assert.equal(dark.nav.text, 'rgb(244, 239, 251)', 'navigation text uses FC+ Prismatic ink');
    assert.equal(dark.input.background, 'rgb(23, 21, 40)', 'form fields use FC+ Prismatic field');
    assert.equal(dark.button.background, 'rgb(43, 36, 65)', 'neutral actions use FC+ Prismatic raised');
    assert.equal(dark.expandedTable.background, 'rgb(28, 25, 43)',
      'the expanded Area Breakdown table uses the Prismatic panel surface');
    assert.equal(dark.expandedHeader.background, 'rgb(39, 32, 57)',
      'its header uses the Prismatic header surface');
    assert.equal(dark.expandedCell.text, 'rgb(244, 239, 251)',
      'expanded count text remains readable');
    for (const key of ['primary', 'info']) {
      assert.match(dark[key].gradient, /linear-gradient.*rgb\(125, 60, 159\).*rgb\(104, 49, 135\)/,
        `${key} action uses FC+ Prismatic gradient`);
      assert.equal(dark[key].border, 'rgb(125, 60, 159)', `${key} action uses FC+ Prismatic border`);
      assert.equal(dark[key].text, 'rgb(255, 255, 255)', `${key} action stays readable`);
    }

    const palette = page.locator('#pspiles-host').locator('#paletteToggle');
    await palette.click();
    await page.locator('#pspiles-host').locator('.palette-item[data-palette="classic"]').click();
    const classic = await colors(page);
    assert.equal(classic.nav.background, 'rgb(33, 37, 50)', 'leaving Prismatic removes its navigation style');
    assert.equal(classic.primary.background, 'rgb(51, 122, 183)', 'leaving Prismatic restores native action colors');
    await palette.click();
    await page.locator('#pspiles-host').locator('.palette-item[data-palette="prismatic"]').click();

    const theme = page.locator('#pspiles-host').locator('#themeToggle');
    await theme.click(); // dark -> light
    const light = await colors(page);
    assert.equal(light.active, null, 'light restores the native host page');
    assert.equal(light.well.background, 'rgb(255, 255, 255)');
    assert.equal(light.nav.background, 'rgb(33, 37, 50)', 'light restores the native navigation');
    assert.equal(light.primary.background, 'rgb(51, 122, 183)', 'light restores native action colors');
    assert.equal(light.expandedTable.background, 'rgb(255, 255, 255)',
      'light restores the native expanded table');

    await theme.click(); // light -> system
    assert.equal((await colors(page)).active, null, 'system uses light when the OS is light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-pspiles-page-theme') === 'dark');
    assert.notEqual((await colors(page)).well.background, 'rgb(255, 255, 255)',
      'system updates the host page when the OS switches to dark');
    await theme.click(); // system -> dark
    await theme.click(); // dark -> light
    assert.equal((await colors(page)).active, null, 'forced light overrides a dark OS setting');
    assert.equal((await colors(page)).well.background, 'rgb(255, 255, 255)');
    await theme.click(); // light -> system
    assert.equal((await colors(page)).active, 'dark', 'system returns to the dark OS setting');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-pspiles-page-theme'));

    await page.goto('https://count-portal.corp.example.com/SITE1/icqa/piles/report');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    assert.equal((await colors(page)).active, 'dark',
      'the saved theme also applies to report routes when the panel is closed');
    await page.close();
    console.log('Count Portal host-page theme checks passed.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
