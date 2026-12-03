const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { SCRIPT } = require('./paths');

const source = fs.readFileSync(SCRIPT, 'utf8');
const build = source.match(/@version\s+(\S+)/)[1];
const browserPath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
async function main() {
const browser = await chromium.launch({ headless: true, executablePath: browserPath });
try {
  const page = await browser.newPage({ viewport: { width: 1260, height: 880 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const BaseDate = Date;
    const now = BaseDate.parse('2026-10-05T15:00:00Z');
    class FixedDate extends BaseDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    }
    window.Date = FixedDate;
    const out = { 'Fluid Load': 375, 'Inbound Dock': 3225, Jackpot: 2100,
      'RME Amnesty Pallets': 300, RPND: 3450, Sort: 825, 'Transfer Out Dock': 825 };
    const incoming = { 'Fluid Load': 500, 'Inbound Dock': 4350, Jackpot: 2100,
      'RME Amnesty Pallets': 450, RPND: 3525, Sort: 1745, 'Transfer Out Dock': 1425 };
    const audit = (date, shift, number, timestamp, areas, total) => {
      const auditId = `${date}~${shift}~${number}`;
      return { auditId, createdAt: timestamp, updatedAt: timestamp, revisions: [{
        auditId, date, shift, auditNumber: number, timestamp, completed: true,
        areas, total, issues: [], capturedAt: timestamp, owner: 'count-portal', reason: 'Original source report'
      }] };
    };
    const values = new Map([
      ['bydaytm-autopull', JSON.stringify(false)],
      ['bydaytm-integrity-audit-2026-10-04~FHN~4', JSON.stringify(audit('2026-10-04', 'FHN', '4', '2026-10-05T10:26:00Z', out, 11100))],
      ['bydaytm-integrity-audit-2026-10-05~FHD~1', JSON.stringify(audit('2026-10-05', 'FHD', '1', '2026-10-05T14:31:00Z', incoming, 14095))]
    ]);
    window.__gmValues = values;
    window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM_deleteValue = key => values.delete(key);
    window.GM_listValues = () => [...values.keys()];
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
  await host.locator('#pageTabs button[data-page="integrity"]').click();
  const summary = host.locator('#integritySummary');
  await summary.getByText('+2,995 (26.98%)').waitFor();
  assert.match(await summary.innerText(), /245 min/);
  assert.deepEqual(await summary.locator('[data-integrity-handoff]').allInnerTexts(),
    ['Received: FH Nights → FH Days', 'Handed off: FH Days → FH Nights'], 'each handoff is named by its direction');
  assert.match(await summary.innerText(), /FH Nights count 4 · 2026-10-04[\s\S]*FH Days count 1 · 2026-10-05/,
    'source audits are named, not shown as storage keys');
  assert.doesNotMatch(await summary.innerText(), /~FHN~|~FHD~|Time unavailable/);
  await summary.locator('[data-integrity-handoff]').nth(1).click();
  assert.match(await summary.innerText(), /Waiting for the first completed FH Nights audit/,
    'a handoff the next shift has not counted yet says what it is waiting for');
  assert.doesNotMatch(await summary.innerText(), /Time between audits|Observed rate|does not show when/);
  await summary.locator('[data-integrity-handoff]').nth(0).click();
  assert.match(await summary.innerText(), /FH Days started with\s+\+2,995 \(26\.98%\)\s+more piles than FH Nights handed off/,
    'the headline says who started with how much more');
  assert.match(await summary.locator('.integrity-verdict').innerText(), /Critical\s+Unexplained gap is over both limits: 1,500 piles and 10%/);
  assert.deepEqual(await summary.locator('.integrity-area-row').evaluateAll(els => els.map(el =>
    [el.dataset.area, el.querySelector('.counts').textContent, el.querySelector('.delta').textContent, el.dataset.direction].join(' | '))),
    ['Inbound Dock | 3,225 → 4,350 | +1,125 | up', 'Sort | 825 → 1,745 | +920 | up', 'Transfer Out Dock | 825 → 1,425 | +600 | up',
      'RME Amnesty Pallets | 300 → 450 | +150 | up', 'Fluid Load | 375 → 500 | +125 | up', 'RPND | 3,450 → 3,525 | +75 | up',
      'Jackpot | 2,100 → 2,100 | 0 | flat'], 'areas are listed largest change first with both counts');
  assert.deepEqual(await summary.locator('.integrity-area-row .bar').evaluateAll(els => els.slice(0, 2).map(el => el.style.width)),
    ['100%', '81.78%'], 'bars show the change, scaled to the largest one');
  assert.equal(await summary.locator('.integrity-area-row').count(), 7,
    'the familiar outgoing-to-incoming chart shows all seven areas');
  assert.equal(await host.locator('#integrityReviewChart svg').count(), 1,
    'the week discrepancy chart is visible');
  assert.match(await host.locator('#integrityReviewSummary').innerText(), /\+2,995/);
  assert.match(await host.locator('#integrityReviewDaily').innerText(), /2026-10-04/);
  assert.match(await host.locator('#integrityReviewWeekly').innerText(), /2026-10-04 → 2026-10-10/);
  assert.match(await host.locator('#integrityReviewShifts').innerText(), /FH Nights/);
  if (process.env.CAPTURE_INTEGRITY) {
    const shotDir = path.join(__dirname, '..', 'docs', 'screenshots');
    await summary.locator('.integrity-section').first().screenshot({
      path: path.join(shotDir, `PS-Piles-v${build}-Handoff-Chart.png`)
    });
    await host.locator('#integrityReviewChart').screenshot({ path: path.join(shotDir, `PS-Piles-v${build}-Discrepancy-Chart.png`) });
  }
  await host.locator('#integrityReviewPeriod').selectOption('day');
  assert.match(await host.locator('#integrityReviewRecords').innerText(), /2026-10-05.*Insufficient data/);
  await host.locator('#integrityReviewDate').fill('2026-10-04');
  await host.locator('#integrityReviewDate').dispatchEvent('change');
  assert.match(await host.locator('#integrityReviewRecords').innerText(), /FH Nights → FH Days/);
  await host.locator('#integrityReviewShift').selectOption('FHD');
  await host.locator('#integrityReviewRole').selectOption('outgoing');
  assert.match(await host.locator('#integrityReviewRecords').innerText(), /No handoff records match/);
  await host.locator('#integrityReviewRole').selectOption('incoming');
  assert.match(await host.locator('#integrityReviewRecords').innerText(), /FH Nights → FH Days/);

  await host.locator('#integrityEventTime').fill('2026-10-05T07:00');
  await host.locator('#integrityEventArea').selectOption('Inbound Dock');
  await host.locator('#integrityEventAmount').fill('1200');
  await host.locator('#integrityEventOwner').fill('Joña');
  await host.locator('#integrityEventNotes').fill('Verified downstack');
  await host.locator('#integrityAddEvent').click();
  assert.match(await summary.innerText(), /Expected at start\s+12,300/);
  assert.match(await summary.innerText(), /Unexplained\s+\+1,795/);
  const savedEvent = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-integrity-handoff-2026-10-04~FHN')).events[0]);
  assert.equal(savedEvent.amount, 1200);
  assert.equal(savedEvent.timestamp, '2026-10-05T12:00:00.000Z');

  await host.locator('#integrityCorrectionAudit').selectOption('2026-10-05~FHD~1');
  await host.locator('#integrityCorrectionArea').selectOption('Sort');
  await host.locator('#integrityCorrectionValue').fill('945');
  await host.locator('#integrityCorrectionOwner').fill('Joña');
  await host.locator('#integrityCorrectionReason').fill('Verified recount');
  await host.locator('#integritySaveCorrection').click();
  const revisions = await page.evaluate(() => JSON.parse(window.__gmValues.get('bydaytm-integrity-audit-2026-10-05~FHD~1')).revisions);
  assert.equal(revisions.length, 2);
  assert.equal(revisions[0].total, 14095);
  assert.equal(revisions[1].total, 13295);
  assert.deepEqual(errors, []);
  console.log('Handoff integrity browser workflow passed.');
} finally {
  await browser.close();
}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
