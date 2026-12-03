// The Slack test link: <Piles page>#ps-piles-slack-test asks, then sends the sample post.
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

const WORKFLOW = 'https://hooks.slack.com/triggers/T000/1234/abcd';

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PS_PILES_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    const pageErrors = [], dialogs = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('dialog', dialog => {
      dialogs.push([dialog.type(), dialog.message()]);
      dialog.accept();
    });
    await page.addInitScript(url => {
      const values = new Map([
        ['bydaytm-autopull', 'false'],
        ['bydaytm-panel-open', 'false'],
        ['bydaytm-slack-webhook', JSON.stringify(url)]
      ]);
      window.__menu = {};
      window.__requests = [];
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => Array.from(values.keys());
      window.GM_setClipboard = text => { window.__copied = text; };
      window.GM_registerMenuCommand = (name, fn) => { window.__menu[name] = fn; };
      window.GM_xmlhttpRequest = req => {
        window.__requests.push({ method: req.method, url: req.url, headers: req.headers, data: req.data });
        setTimeout(() => req.onload({ status: 200, responseText: '{"ok":true}' }), 0);
      };
    }, WORKFLOW);
    await page.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>'
    }));

    // Opening the link: PS Piles asks first, then posts the sample count to the workflow.
    await page.goto('https://count-portal.corp.example.com/en/SITE1/icqa/piles#ps-piles-slack-test');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await page.waitForFunction(() => window.__requests.length === 1);
    await page.waitForTimeout(100);
    assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
    assert.equal(dialogs[0][0], 'confirm');
    assert.match(dialogs[0][1], /send a Slack test post through your Slack workflow webhook/);
    assert.equal(page.url(), 'https://count-portal.corp.example.com/en/SITE1/icqa/piles',
      'the hash is cleared, so a reload does not ask again');
    const sent = await page.evaluate(() => window.__requests[0]);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, WORKFLOW);
    const vars = JSON.parse(sent.data);
    assert.equal(vars.title, 'SITE1 Piles · TEST · FH Nights · 3rd count (C3) · 2026-11-24');
    assert.match(vars.summary, /^Test post from PS Piles .+ Sample numbers, not a live count\.\nTotal 8,005 /);
    assert.equal(vars.pile_title, 'PILE COUNT');
    assert.match(vars.pile_count, /Sort {14}\| 2,065 \| 2,055 \| 1,605 \| {3}-450 🟢/);
    assert.equal(vars.areas_title, 'AREAS AT 3RD (change since 2nd)');
    assert.match(vars.areas, /Sort {14}\| {2}5 {9}\| 11 \(-5\) 🟢 \| {2}0 \(-4\) {2}🟢 \| {2}6 \(-7\) 🟢/);
    assert.equal(dialogs[1][0], 'alert');
    assert.match(dialogs[1][1], /Sent the Slack test post through your Slack workflow webhook/);

    // Clicking the link again while the page is open sends another one.
    await page.evaluate(() => { location.hash = 'ps-piles-slack-test'; });
    await page.waitForFunction(() => window.__requests.length === 2);

    // Any other hash is left alone.
    await page.evaluate(() => { location.hash = 'something-else'; });
    await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => window.__requests.length), 2);

    // The menu copies the link for this site.
    await page.evaluate(() => window.__menu['PS Piles: Copy Slack test link']());
    assert.equal(await page.evaluate(() => window.__copied),
      'https://count-portal.corp.example.com/en/SITE1/icqa/piles#ps-piles-slack-test');
    assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
    await page.close();
  } finally { await browser.close(); }
  console.log('Slack test link checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
