// Piles Ledger: pull a range from count-portal, read Crews and Areas, log Roster staffing, skip saved
// counts on a re-pull, export the Excel workbook, catch up missed days on open, and read the Outlook
// (Rising / Easing areas, weekday patterns, replay check) from six weeks of counts.
// XLSX_PATH points at xlsx.full.min.js (npm xlsx@0.18.5); without it the CSV fallback is checked.
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { screenshot } = require('./paths');

const LEDGER = path.join(__dirname, '..', 'piles-ledger', 'Piles Ledger.user.js');
const XLSX_PATH = process.env.XLSX_PATH || '';
const shot = (build, name) => screenshot(build, name).replace('PS-Piles', 'Piles-Ledger');

/* ---------- part 1 fixture: three days, 25 counts ---------- */
// Days clears 1,000 a count from 10,000 (+1,000 a day); Nights starts 100 above Days EOS and
// clears 2,000. Each Nights → next Days handoff jumps +5,900 (red). 03-04 Days has a blank count 5.
function smallTotal(date, shift, n) {
  const day = Number(date.slice(8)) - 3, daysSos = 10000 + day * 1000;
  if (shift === 'Days') return n === 5 ? 0 : daysSos - (n - 1) * 1000;
  return daysSos - 3000 + 100 - (n - 1) * (2000 / 3);
}
function smallAreas(date, shift, n) {
  const t = Math.round(smallTotal(date, shift, n));
  return [['Transfer Out', 'West Fluid Load', Math.round(t * 0.2), 0], ['Transfer Out', 'OB Dock 1', Math.round(t * 0.4), 2],
    ['Jackpot', 'Jackpot 1', t - Math.round(t * 0.2) - Math.round(t * 0.4), 1]];
}

/* ---------- part 1 Roster staffing history ---------- */
// Each day: Days has 2 PS AAs in Transfer Out Fluid (one staffed twice), 1 in RPND JP (Jackpot) and one
// picker in an unmatched location; Nights has 1 in Transfer Out Fluid and 2 in RPND JP (one after
// midnight, still that night). The mock answers whole windows, refuses pages over 500 (so the
// Ledger falls back to 200) and serves 10 records a page; a move from before the window is ignored.
function zrRecords(date) {
  const next = new Date(Date.parse(date + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10);
  const r = (who, loc, sec, when) => ({ associate: who + date.slice(8), associate_name: 'Name ' + who, location: loc, section: sec, zone: 'Z1',
    start_time: when, is_active: false, staffed_by: 'lead' });
  return [r('a1', 'Transfer Out Fluid', 'Problem Solve', `${date}T07:05:00-06:00`), r('a2', 'Transfer Out Fluid', 'Problem Solve', `${date}T07:10:00-06:00`),
    r('a2', 'Transfer Out Fluid', 'Problem Solve', `${date}T09:00:00-06:00`), r('a3', 'RPND', 'JP', `${date}T07:20:00-06:00`),
    r('a4', 'Pick Mod A', 'Pick', `${date}T07:30:00-06:00`), r('a5', 'Transfer Out Fluid', 'Problem Solve', `${date}T19:10:00-06:00`),
    r('a6', 'RPND', 'JP', `${date}T19:15:00-06:00`), r('a7', 'RPND', 'JP', `${next}T02:00:00-06:00`)];
}

/* ---------- part 2 fixture: Jan 1 → Feb 15, counts 1 and 4 ---------- */
// Jackpot grows every Tuesday Days. RPND jumps 500 → 1,200 and UIS drops 800 → 300 from Feb 11.
function bigEos(date) {
  const late = date >= '2026-02-11';
  return { Jackpot: 1000, NPC: 1500, RPND: late ? 1200 : 500, UIS: late ? 300 : 800 };
}
function bigAreas(date, shift, n) {
  const eos = bigEos(date), tueDays = new Date(date + 'T00:00:00Z').getUTCDay() === 2 && shift === 'Days';
  return Object.keys(eos).map(area => {
    const sos = area === 'Jackpot' && tueDays ? Math.round(eos[area] * 0.7) : Math.round(eos[area] * 1.3);
    return [area, area + ' 1', n === 1 ? sos : eos[area], 1];
  });
}
function bigDates(from, to) {
  const out = [];
  for (let d = Date.parse(from + 'T00:00:00Z'); d <= Date.parse(to + 'T00:00:00Z'); d += 864e5) out.push(new Date(d).toISOString().slice(0, 10));
  return out;
}

function reportHtml(rows, date) {
  return `<html><head><title>Piles</title></head><body><p>Audit Is Complete by tester</p>
    <img data-title="${date} 08:00:00"><img data-title="${date} 08:40:00">
    <table><tr><th>Physical Area</th><th>Physical Location</th><th>Total</th><th>PS HC</th></tr>
    ${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td><td>${r[2].toLocaleString('en-US')}</td><td>${r[3]}</td></tr>`).join('')}</table></body></html>`;
}
function availableJs(date, counts) {
  const links = counts.map(([shift, n]) =>
    `<a class=\\"btn btn-success\\" href=\\"\\/en\\/SITE1\\/icqa\\/piles\\/report?audit_date=${date}&audit_number=${n}&audit_shift=${shift}\\">${n}<\\/a>`);
  return `$("#reports").html("${links.join('')}");`;
}

async function newContext(browser, now, seed) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 2, acceptDownloads: true });
  await context.addInitScript(({ now, seed }) => {
    const NativeDate = Date, fixed = NativeDate.parse(now);
    window.Date = class extends NativeDate {
      constructor(...a) { super(...(a.length ? a : [fixed])); }
      static now() { return fixed; }
    };
    const values = new Map(Object.entries(seed));
    window.__gm = values;
    window.GM_getValue = (k, d) => values.has(k) ? values.get(k) : d;
    window.GM_setValue = (k, v) => values.set(k, v);
    window.GM_xmlhttpRequest = o => {
      const c = new AbortController();
      fetch(o.url, { signal: c.signal }).then(async r => o.onload({ status: r.status, responseText: await r.text(), finalUrl: r.url }))
        .catch(() => o.onerror && o.onerror());
      return { abort: () => c.abort() };
    };
  }, { now, seed });
  return context;
}
async function openLedger(page, source) {
  if (XLSX_PATH) await page.addScriptTag({ path: XLSX_PATH });
  await page.addScriptTag({ content: source });
  await page.locator('#piles-ledger-launcher').click();
  return page.locator('#piles-ledger-host');
}

async function main() {
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  const source = fs.readFileSync(LEDGER, 'utf8');
  const build = source.match(/@version\s+(\S+)/)[1];
  try {
    /* ===== part 1: pull, crews, areas, staffing, re-pull, export ===== */
    const gm = {};
    let context = await newContext(browser, '2026-03-08T15:00:00Z', gm);
    const requests = { list: 0, report: 0 };
    await context.route('https://count-portal.corp.example.com/**', route => {
      const url = new URL(route.request().url()), q = url.searchParams, date = q.get('audit_date');
      if (url.pathname.endsWith('/available_reports')) {
        requests.list++;
        const counts = ['Days', 'Nights'].flatMap(s => Array.from({ length: s === 'Days' && date === '2026-03-04' ? 5 : 4 }, (_, i) => [s, i + 1]));
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: availableJs(date, counts) });
      }
      if (url.pathname.endsWith('/report')) {
        requests.report++;
        return route.fulfill({ status: 200, contentType: 'text/html', body: reportHtml(smallAreas(date, q.get('audit_shift'), Number(q.get('audit_number'))), date) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>' });
    });
    const zr = { api: 0, windows: [] };
    await context.route('https://roster.example.net/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/staffing-history/site1/api/data/') {
        zr.api++;
        const q = url.searchParams, first = q.get('start_time').slice(0, 10), endDay = q.get('end_time').slice(0, 10);
        zr.windows.push(q.get('start_time') + '→' + q.get('end_time') + ' ×' + q.get('page_size'));
        const cors = { 'Access-Control-Allow-Origin': '*' };
        if (Number(q.get('page_size')) > 500) return route.fulfill({ status: 400, headers: cors, body: 'page_size too large' });
        const all = [{ associate: 'a9', location: 'RPND', section: 'JP', zone: 'Z1', start_time: '2026-03-02T20:00:00-06:00' }];
        for (let d = Date.parse(first + 'T00:00:00Z'); d < Date.parse(endDay + 'T00:00:00Z'); d += 864e5) all.push(...zrRecords(new Date(d).toISOString().slice(0, 10)));
        const page = Number(q.get('page')), per = 10;
        return route.fulfill({ status: 200, contentType: 'application/json', headers: cors,
          body: JSON.stringify({ results: all.slice((page - 1) * per, page * per), total: all.length, total_pages: Math.ceil(all.length / per) }) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body:
        `<html><body>${[['Problem Solve', 3, 4], ['JP', 1, 2], ['Pick', 9, 9]].map(([n, s, p]) =>
          `<div class="section-header"><span class="section-name">${n}</span><span class="section-staffed">${s}</span><span class="section-planned">${p}</span></div>`).join('')}</body></html>` });
    });

    const zrPage = await context.newPage();
    await zrPage.goto('https://roster.example.net/roster/site1/ib/rpnd');
    await zrPage.addScriptTag({ content: source });
    await zrPage.waitForFunction(() => window.__gm.has('ledger-roster-log'), null, { timeout: 5000 });
    const log = await zrPage.evaluate(() => window.__gm.get('ledger-roster-log'));
    assert.deepEqual(log.map(r => [r.board, r.section, r.area, r.staffed, r.planned, r.date, r.shift]), [
      ['ib-rpnd', 'Problem Solve', 'RPND', 3, 4, '2026-03-08', 'Days'],
      ['ib-rpnd', 'JP', 'Jackpot', 1, 2, '2026-03-08', 'Days'],
      ['ib-rpnd', 'Pick', '', 9, 9, '2026-03-08', 'Days']]);
    await zrPage.close();
    await context.addInitScript(l => window.__gm.set('ledger-roster-log', l), log);

    let page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('https://count-portal.corp.example.com/en/SITE1/icqa/piles');
    let app = await openLedger(page, source);
    await app.locator('#coverage').getByText('Nothing saved yet').waitFor();
    assert.match(await app.locator('#view').innerText(), /Press Update to pull everything since October 2025/);
    await app.locator('#rangeToggle').click();
    assert.equal(await app.locator('#year option').first().innerText(), 'Oct 2025 → yesterday');
    await app.locator('#year').selectOption('custom');
    await app.locator('#from').fill('2026-03-03');
    await app.locator('#to').fill('2026-03-05');
    await app.locator('#pull').click();
    assert.equal(await app.locator('#detail').inputValue(), 'fast', 'SOS & EOS is the default');
    await app.locator('#status').getByText(/^Up to date\. 13 new counts/).waitFor({ timeout: 30000 });
    // Fast: count 1 and the top count per shift; 03-04 Days' top count (5) is blank, so 4 is read too.
    assert.deepEqual(requests, { list: 3, report: 13 });
    assert.deepEqual(zr.windows, ['2026-03-03T06:00→2026-03-06T05:59 ×1000', '2026-03-03T06:00→2026-03-06T05:59 ×200',
      '2026-03-03T06:00→2026-03-06T05:59 ×200', '2026-03-03T06:00→2026-03-06T05:59 ×200'],
      'one window for the three days; page size falls back to 200; 22 records come in 3 pages');
    assert.match(await app.locator('#status').innerText(), /Roster staffing for 3 days\./);
    assert.match(await app.locator('#coverage').innerText(), /2026-03-03 → 2026-03-05 · 6 shifts/);
    assert.match(await app.locator('#view').innerText(), /needs about two weeks/, 'three days is too little for an Outlook');

    // Crews: 3 × (3,000 Days + 2,000 Nights); the blank count 5 is not EOS.
    await app.locator('button[data-tab="crews"]').click();
    const crews = await app.locator('#view').innerText();
    assert.match(crews, /Building\s*\+15,000/i);
    assert.match(crews, /Best average\s*FH Days \/ BH Days/i, 'tied crews share the card');
    assert.match(crews, /Red handoffs\s*2/i);
    assert.match(crews, /BH Days\s+1\s+\+3,000\s+\+3,000/);
    assert.match(crews, /FH Days\s+2\s+\+6,000[^\n]*\s3\.0\n/, 'PS AAs per shift: 2 Transfer Out + 1 Jackpot');
    assert.match(crews, /Month by month[\s\S]*2026-03\s+\+3,000 ★\s*EOS 7,500 · 2 shifts\s+\+2,000\s*EOS 5,600 · 2 shifts\s+\+3,000 ★\s*EOS 9,000 · 1 shift\s+\+2,000\s*EOS 7,100 · 1 shift\s+FH Days \/ BH Days\s+FH Days \+6,000\s+7,050/,
      'month table: tied best averages share the star; most cleared in total; building avg EOS');
    assert.equal(await app.locator('tr[data-level="red"]').count(), 2);
    assert.match(await app.locator('tr[data-level="red"]').first().innerText(), /\+5,900.*Transfer Out \+3,540.*Jackpot \+2,360/s);
    await app.locator('.app').screenshot({ path: shot(build, 'Ledger-Crews') });

    await app.locator('button[data-tab="areas"]').click();
    const areas = await app.locator('#view').innerText();
    assert.match(areas, /Transfer Out\s+[\d,]+\s+[\d,]+\s+\+1,500/);
    assert.match(areas, /Staffing history \(Roster\)[\s\S]*Transfer Out\s+6\s+1\.5\s+1\.5\s+\+1,500\s+\+1,000/,
      'Transfer Out: 9 PS AAs over 6 shifts; 9,000 piles cleared ÷ 9 = +1,000 per PS AA');
    assert.match(areas, /Jackpot\s+6\s+1\.5\s+1\.5/);
    assert.match(areas, /Pick Mod A\s+Pick\s+Z1\s+not matched/);
    assert.match(areas, /Live roster readings[\s\S]*Jackpot\s+1\s+2[\s\S]*RPND\s+3\s+4/);
    await app.locator('h2', { hasText: 'Staffing history' }).scrollIntoViewIfNeeded();
    await app.locator('.app').screenshot({ path: shot(build, 'Ledger-Staffing') });

    // Every count: only the 12 counts in between are read; nothing already saved is read again.
    await app.locator('#detail').selectOption('all');
    await app.locator('#pull').click();
    await app.locator('#status').getByText(/^Up to date\. 12 new counts/).waitFor({ timeout: 15000 });
    assert.deepEqual(requests, { list: 6, report: 25 });
    // A second Update reads nothing new.
    await app.locator('#pull').click();
    await app.locator('#status').getByText(/^Up to date\.$/).waitFor({ timeout: 15000 });
    assert.deepEqual(requests, { list: 6, report: 25 });
    assert.equal(zr.api, 4, 'saved Roster days are not read again');

    // Share data: one file another browser imports with no requests at all; logins become codes.
    const sharing = page.waitForEvent('download');
    await app.locator('#share').click();
    const pack = await sharing;
    assert.match(pack.suggestedFilename(), /^Piles-Ledger-data-SITE1-2026-03-08\.json\.gz$/);
    const packJson = JSON.parse(require('zlib').gunzipSync(fs.readFileSync(await pack.path())).toString('utf8'));
    assert.deepEqual([packJson.format, packJson.site, packJson.reports.length, packJson.staffDays.length], ['piles-ledger-data', 'SITE1', 25, 3]);
    assert.ok(packJson.staffing.every(r => r.who.every(w => /^aa-[0-9a-z]+$/.test(w))), 'logins are replaced by codes');
    assert.ok(!JSON.stringify(packJson).includes('"a103"'), 'no login appears in the file');
    const packPath = path.join(require('os').tmpdir(), 'ledger-pack-' + process.pid + '.json.gz');
    fs.copyFileSync(await pack.path(), packPath);

    let exported = 0;
    page.on('download', () => exported++);
    const downloading = page.waitForEvent('download');
    await app.locator('#export').click();
    const file = await downloading;
    if (XLSX_PATH) {
      assert.match(file.suggestedFilename(), /^Piles-Ledger-2026-03-08\.xlsx$/);
      const XLSX = require(path.join(path.dirname(XLSX_PATH), '..', 'xlsx.js'));
      const book = XLSX.read(fs.readFileSync(await file.path()));
      assert.deepEqual(book.SheetNames, ['README', 'Outlook', 'Shifts', 'Shift areas', 'Handoffs', 'Handoff areas', 'Counts', 'Locations', 'Staffing history', 'Live roster']);
      const rows = name => XLSX.utils.sheet_to_json(book.Sheets[name]);
      assert.deepEqual(rows('Shifts').map(r => r['Net cleared']), [3000, 2000, 3000, 2000, 3000, 2000]);
      assert.equal(rows('Shifts')[2]['EOS count'], 4, 'the blank count 5 is not EOS');
      assert.equal(rows('Locations').length, 75);
      assert.equal(rows('Handoffs').filter(r => r.Level === 'red').length, 2);
      assert.equal(rows('Live roster').length, 3);
      const hist = rows('Staffing history');
      assert.equal(hist.length, 15, '5 Roster locations a day × 3 days');
      const fluid = hist.find(r => r.Date === '2026-03-03' && r.Shift === 'Days' && r.Location === 'Transfer Out Fluid');
      assert.deepEqual([fluid['Piles area'], fluid['PS role'], fluid.AAs, fluid['Staffing moves']], ['Transfer Out', 'Yes', 2, 3]);
      assert.equal(hist.find(r => r.Date === '2026-03-03' && r.Shift === 'Nights' && r.Location === 'RPND').AAs, 2, 'a 02:00 move counts for that night');
      assert.ok(!JSON.stringify(hist).includes('Name a'), 'no names in the workbook');
    } else {
      assert.equal(file.suggestedFilename(), 'Piles-Ledger-2026-03-08-csv.zip', 'without the Excel library: one .zip of CSVs');
      const zip = fs.readFileSync(await file.path());
      assert.equal(zip.readUInt32LE(0), 0x04034b50, 'a ZIP file');
      const names = [];
      for (let i = zip.length - 22, cd = zip.readUInt32LE(i + 16), n = zip.readUInt16LE(i + 10), k = 0; k < n; k++) {
        const len = zip.readUInt16LE(cd + 28); names.push(zip.slice(cd + 46, cd + 46 + len).toString()); cd += 46 + len;
      }
      assert.deepEqual(names, ['README.csv', 'Outlook.csv', 'Shifts.csv', 'Shift-areas.csv', 'Handoffs.csv', 'Handoff-areas.csv', 'Counts.csv',
        'Locations.csv', 'Staffing-history.csv', 'Live-roster.csv']);
      assert.ok(zip.includes('\ufeffDate,Weekday,Shift,Crew,Month'), 'Shifts.csv is inside, readable');
      assert.equal(exported, 1, 'one download only');
    }
    // Clear saved counts asks first, then empties this browser's store.
    page.once('dialog', d => d.accept());
    await app.locator('#wipe').click();
    await app.locator('#coverage').getByText('Nothing saved yet').waitFor();
    assert.match(await app.locator('#status').innerText(), /Saved counts cleared/);

    // A browser that blocks storage says so instead of failing quietly.
    const blocked = await context.newPage();
    await blocked.addInitScript(() => Object.defineProperty(window, 'indexedDB', { get() { throw new Error('blocked by policy'); } }));
    await blocked.goto('https://count-portal.corp.example.com/en/SITE1/icqa/piles');
    const appBlocked = await openLedger(blocked, source);
    await appBlocked.locator('#coverage').getByText('Storage blocked').waitFor();
    assert.match(await appBlocked.locator('#status').innerText(), /blocking site storage/);
    assert.equal(await appBlocked.locator('#pull').isDisabled(), true);
    await blocked.close();
    assert.deepEqual(errors, []);
    await context.close();

    // A teammate's browser: import the file, no pulling.
    const teammate = await newContext(browser, '2026-03-08T15:00:00Z', {});
    let teamRequests = 0;
    await teammate.route('https://count-portal.corp.example.com/**', route => {
      if (/available_reports|\/report/.test(route.request().url())) teamRequests++;
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>' });
    });
    const tPage = await teammate.newPage();
    tPage.on('pageerror', e => errors.push(e.message));
    await tPage.goto('https://count-portal.corp.example.com/en/SITE1/icqa/piles');
    const tApp = await openLedger(tPage, source);
    await tApp.locator('#coverage').getByText('Nothing saved yet').waitFor();
    await tApp.locator('#rangeToggle').click();
    await tApp.locator('#importFile').setInputFiles(packPath);
    await tApp.locator('#status').getByText(/^Imported 25 counts and 3 days of Roster staffing from SITE1/).waitFor({ timeout: 15000 });
    assert.match(await tApp.locator('#coverage').innerText(), /2026-03-03 → 2026-03-05 · 6 shifts/);
    await tApp.locator('button[data-tab="areas"]').click();
    assert.match(await tApp.locator('#view').innerText(), /Staffing history \(Roster\)[\s\S]*Transfer Out\s+6\s+1\.5\s+1\.5\s+\+1,500\s+\+1,000/,
      'imported staffing gives the same AA counts');
    assert.equal(teamRequests, 0, 'importing makes no requests');
    await tApp.locator('#importFile').setInputFiles({ name: 'notes.json', mimeType: 'application/json', buffer: Buffer.from('{"hello":1}') });
    await tApp.locator('#status').getByText(/^Import failed: that is not a Piles Ledger data file/).waitFor();
    fs.unlinkSync(packPath);
    assert.deepEqual(errors, []);
    await teammate.close();

    /* ===== part 2: six weeks saved, two days missed, Outlook ===== */
    context = await newContext(browser, '2026-02-16T15:00:00Z', {});
    const caught = { list: 0, report: 0 };
    await context.route('https://count-portal.corp.example.com/**', route => {
      const url = new URL(route.request().url()), q = url.searchParams, date = q.get('audit_date');
      if (url.pathname.endsWith('/available_reports')) {
        caught.list++;
        return route.fulfill({ status: 200, contentType: 'text/javascript', body: availableJs(date, [['Days', 1], ['Days', 4], ['Nights', 1], ['Nights', 4]]) });
      }
      if (url.pathname.endsWith('/report')) {
        caught.report++;
        return route.fulfill({ status: 200, contentType: 'text/html', body: reportHtml(bigAreas(date, q.get('audit_shift'), Number(q.get('audit_number'))), date) });
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Piles</body></html>' });
    });
    await context.route('https://roster.example.net/**', route => route.fulfill({ status: 403, body: 'sign in', headers: { 'Access-Control-Allow-Origin': '*' } }));
    page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('https://count-portal.corp.example.com/en/SITE1/icqa/piles');
    const seedDates = bigDates('2026-01-01', '2026-02-13');
    const seed = seedDates.flatMap(date => ['Days', 'Nights'].flatMap(shift => [1, 4].map(n => {
      const rows = bigAreas(date, shift, n), areasObj = {};
      rows.forEach(r => { areasObj[r[0]] = r[2]; });
      return { key: `${date}|${shift}|${n}`, date, shift, n, total: rows.reduce((s, r) => s + r[2], 0), areas: areasObj,
        rows: rows.map(r => [r[0], r[1], r[2], r[3]]), completed: true };
    })));
    await page.evaluate(({ seed, days }) => new Promise((resolve, reject) => {
      const open = indexedDB.open('piles-ledger', 1);
      open.onupgradeneeded = () => { open.result.createObjectStore('reports', { keyPath: 'key' }); open.result.createObjectStore('days', { keyPath: 'date' }); };
      open.onsuccess = () => {
        const t = open.result.transaction(['reports', 'days'], 'readwrite');
        seed.forEach(r => t.objectStore('reports').put(r));
        days.forEach(d => t.objectStore('days').put({ date: d, listed: ['Days|1', 'Days|4', 'Nights|1', 'Nights|4'] }));
        t.oncomplete = () => { open.result.close(); resolve(); }; t.onerror = () => reject(t.error);
      };
    }), { seed, days: seedDates });
    app = await openLedger(page, source);
    // Opening catches up Feb 14–15 (yesterday is Feb 15) by itself.
    await app.locator('#status').getByText(/^Up to date\. 8 new counts over 2 of 2 days\./).waitFor({ timeout: 20000 });
    assert.deepEqual(caught, { list: 2, report: 8 });
    assert.match(await app.locator('#status').innerText(), /Roster staffing skipped: Roster needs a sign-in: open roster\.example\.net/,
      'a Roster sign-in problem does not stop the piles');
    const outlook = await app.locator('#view').innerText();
    assert.match(outlook, /As of 2026-02-15 Nights EOS/);
    assert.equal(await app.locator('#range').isVisible(), false, 'Range stays tucked away until asked for');
    assert.match(outlook, /Rising areas\s*1\s*RPND/i);
    assert.match(outlook, /RPND\s+Rising \+\d+%/);
    assert.match(outlook, /UIS\s+Easing -\d+%/);
    assert.match(outlook, /Jackpot\s+Steady[^\n]*grows on Tue Days \(\d of \d\)/);
    assert.match(outlook, /Locations climbing[\s\S]*RPND\s+RPND 1/);
    assert.match(outlook, /Pull last year/);
    assert.match(outlook, /How sure is this\? Replayed on the data saved here: the building forecast missed by ±[\d,]+ piles per shift/);
    await app.locator('.app').screenshot({ path: shot(build, 'Ledger-Outlook') });

    // Window: drag the title bar to move, the corner grip to resize, collapse to the title bar.
    const box = () => app.locator('.app').boundingBox();
    const drag = async (from, dx, dy) => {
      const b = await from.boundingBox(), x = b.x + Math.min(20, b.width / 2), y = b.y + b.height / 2;
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x + dx / 2, y + dy / 2); await page.mouse.move(x + dx, y + dy); await page.mouse.up();
    };
    const start = await box();
    assert.equal(Math.round(start.width), 1180, 'opens at the default size');
    await drag(app.locator('h1'), -80, 30);
    let now = await box();
    assert.deepEqual([Math.round(now.x - start.x), Math.round(now.y - start.y)], [-80, 30], 'the title bar moves the window');
    await drag(app.locator('#grip'), -300, -200);
    now = await box();
    assert.deepEqual([Math.round(now.width), Math.round(now.height)], [Math.round(start.width) - 300, Math.round(start.height) - 200], 'the grip resizes it');
    await drag(app.locator('#grip'), -2000, -2000);
    now = await box();
    assert.deepEqual([Math.round(now.width), Math.round(now.height)], [340, 220], 'it stops at the minimum size');
    await drag(app.locator('#grip'), 560, 480);
    const sized = await box();
    await app.locator('#collapse').click();
    assert.equal(await app.locator('#view').isVisible(), false, 'collapsed hides the body');
    assert.equal(await app.locator('#mini').innerText(), '⚑ Rising: RPND', 'collapsed still says what is rising');
    assert.ok((await box()).height < 90, 'collapsed is just the title bar');
    assert.equal(await app.locator('#collapse').getAttribute('aria-expanded'), 'false');
    await app.locator('.app').screenshot({ path: shot(build, 'Ledger-Collapsed') });
    const saved = await page.evaluate(() => window.__gm.get('ledger-window'));
    assert.deepEqual(saved, { x: Math.round(sized.x), y: Math.round(sized.y), w: Math.round(sized.width), h: Math.round(sized.height), collapsed: true });
    await app.locator('h1').dblclick();
    assert.equal(await app.locator('#view').isVisible(), true, 'double-clicking the title bar expands it');
    assert.equal(Math.round((await box()).height), Math.round(sized.height), 'and it comes back at its size');

    // Remembered on the next visit.
    const again = await context.newPage();
    await again.addInitScript(w => window.__gm.set('ledger-window', w), saved);
    await again.goto('https://count-portal.corp.example.com/en/SITE1/icqa/piles');
    const app2 = await openLedger(again, source);
    await app2.locator('#mini').getByText('⚑ Rising: RPND').waitFor();
    const b2 = await app2.locator('.app').boundingBox();
    assert.deepEqual([Math.round(b2.x), Math.round(b2.y), Math.round(b2.width)], [saved.x, saved.y, saved.w], 'position and size come back');
    assert.equal(await app2.locator('#view').isVisible(), false, 'and so does collapsed');
    await again.close();

    await app.locator('#grip').dblclick();
    assert.equal(Math.round((await box()).width), 1180, 'double-clicking the grip resets the size');
    await page.setViewportSize({ width: 400, height: 860 });
    await app.locator('.app[data-full="true"]').waitFor({ timeout: 3000 }); // resize events arrive a moment later
    assert.equal(Math.round((await box()).width), 400);
    await app.locator('.app').screenshot({ path: shot(build, 'Ledger-Outlook-Phone') });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
  console.log('Piles Ledger checks passed.');
}

main().catch(e => { console.error(e); process.exitCode = 1; });
