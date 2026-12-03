// Slack message format checks for PS Piles: no browser needed.
// Run: node tests/slack-format.test.js
// Loads only the formatter block of "PS Piles.user.js" with small stand-ins for the
// helpers it calls, then checks the 3rd-count post and the shift handoff post.
const fs = require('fs');
const assert = require('assert');
const vm = require('vm');
const { SCRIPT } = require('./paths');

const source = fs.readFileSync(SCRIPT, 'utf8');
const start = source.indexOf('  /* Slack message format v2');
const end = source.indexOf('  // Slack C1 handoff uses completed C4');
assert(start > 0 && end > start, 'formatter block markers are missing');

const areas = ['Transfer Out Dock', 'EOL', 'Inbound Dock', 'Jackpot', 'RME Amnesty', 'RPND', 'Sort'];
const piles = {
  'Transfer Out Dock': [225, 245, 275], EOL: [750, 1050, 1200], 'Inbound Dock': [2745, 2700, 2575],
  Jackpot: [1800, 1500, 1350], 'RME Amnesty': [150, 150, 150], RPND: [1010, 900, 850], Sort: [2065, 2055, 1605]
};
const containers = {
  '2': { 'Transfer Out Dock': { carts: 3, cases: 4 }, EOL: { pallets: 7 }, 'Inbound Dock': { pallets: 15, carts: 6 },
         Jackpot: { pallets: 9, carts: 2 }, RPND: { pallets: 6 }, Sort: { pallets: 5, carts: 16, totes: 4, cases: 13 } },
  '3': { 'Transfer Out Dock': { carts: 3, cases: 10 }, EOL: { pallets: 8 }, 'Inbound Dock': { pallets: 15, carts: 4, cases: 5 },
         Jackpot: { pallets: 8, carts: 2 }, RPND: { pallets: 5, totes: 10 }, Sort: { pallets: 5, carts: 11, totes: 0, cases: 6 } }
};
const sheet = { config: { counts: 4 }, areas: {} };
areas.forEach(function (a) { sheet.areas[a] = { 1: piles[a][0], 2: piles[a][1], 3: piles[a][2] }; });

const context = {
  DEFAULT_AREAS: areas,
  fmt: function (n) { return Number(n).toLocaleString('en-US'); },
  slotLabelOf: function (cfg, i) {
    i = Number(i);
    if (i === 1) return 'SOS';
    if (i === cfg.counts) return 'EOS';
    return ['2nd', '3rd', '4th', '5th'][i - 2];
  },
  sheetSlots: function () { return ['1', '2', '3', '4']; },
  sheetColumn: function (s, slot) {
    const col = {}; let total = 0, any = false;
    Object.keys(s.areas).forEach(function (a) {
      const v = s.areas[a][slot];
      if (v === undefined || v === null || v === '') return;
      col[a] = Number(v); total += Number(v); any = true;
    });
    return any ? { areas: col, total: total } : null;
  },
  shiftName: function (c) { return { FHD: 'FH Days', FHN: 'FH Nights' }[c]; },
  dayNightOf: function (c) { return /N$/.test(c) ? 'Nights' : 'Days'; },
  slackSite: function () { return 'SITE1'; },
  BUILD: '9.9.9 test',
  containerDetailsFor: function (date, code, slot) { return code === 'FHD' ? containers['2'] : containers[slot] || null; }
};
vm.createContext(context);
vm.runInContext(source.slice(start, end), context);

const EMOJI = /\p{Extended_Pictographic}/u;
function blocks(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== '```') continue;
    const j = lines.indexOf('```', i + 1);
    out.push({ title: lines[i - 1], lines: lines.slice(i + 1, j) });
    i = j;
  }
  return out;
}
// Character cells where each `mark` sits, as Slack draws the line: an emoji takes two cells
// (measured about 2.16 in Slack on Windows), a variation selector none, anything else one.
function cellsOf(line, mark) {
  const out = [];
  let at = 0;
  Array.from(line).forEach(function (ch) {
    if (ch === mark) out.push(at);
    at += EMOJI.test(ch) ? 2 : (/[\uFE0F\u200D]/.test(ch) ? 0 : 1);
  });
  return out;
}
// Every | (and the + of each rule) must sit in the header's columns.
function assertAligned(block) {
  const cols = cellsOf(block.lines[0], '|');
  block.lines.forEach(function (line) {
    const mark = /^-+(\+-+)+$/.test(line) ? '+' : '|'; // a rule line marks columns with +
    assert.deepStrictEqual(cellsOf(line, mark), cols, block.title + ': columns out of line: ' + line);
  });
}

// 3rd count (C3) of FH Nights, the numbers from the 2026-11-24 post.
const count = context.slackCountText('2026-11-24', 'FHN', sheet, '3');
const countLines = count.split('\n');
assert.strictEqual(countLines[0], '*SITE1 Piles · FH Nights · 3rd count (C3) · 2026-11-24*');
assert.strictEqual(countLines[1], 'Total *8,005* (down 595 since 2nd · down 740 since SOS)');
assert.strictEqual(countLines[2], '🟢 Cleared: Sort -450 · Jackpot -150 · Inbound Dock -125 · RPND -50');
assert.strictEqual(countLines[3], '🔴 Grew: EOL +150 · Transfer Out Dock +30');
const countBlocks = blocks(count);
assert.strictEqual(countBlocks.length, 2);
assert.strictEqual(countBlocks[0].title, '*PILE COUNT*');
assert.strictEqual(countBlocks[0].lines[0], 'Area              |   SOS |   2nd |   3rd | Change');
assert(countBlocks[0].lines.indexOf('Sort              | 2,065 | 2,055 | 1,605 |   -450 🟢') !== -1, 'Sort row');
assert(countBlocks[0].lines.indexOf('Total             | 8,745 | 8,600 | 8,005 |   -595 🟢') !== -1, 'Total row');
assert.strictEqual(countBlocks[1].title, '*AREAS AT 3RD* (change since 2nd)');
const areaRows = countBlocks[1].lines;
assert.strictEqual(areaRows[0], 'Area              | Pallets    | Carts      | Totes       | Cases');
assert(areaRows.indexOf('Transfer Out Dock |            |  3         |             | 10 (+6) 🔴') !== -1, 'TOD containers');
assert(areaRows.indexOf('Inbound Dock      | 15         |  4 (-2) 🟢 |             |  5 (+5) 🔴') !== -1, 'Inbound containers');
assert(areaRows.indexOf('Sort              |  5         | 11 (-5) 🟢 |  0 (-4)  🟢 |  6 (-7) 🟢') !== -1, 'Sort containers');
// Each change carries its dot: red when that container grew, green when it cleared.
areaRows.slice(2).forEach(function (line) {
  (line.match(/\(([+-])\d[\d,]*\) +(\S+)/gu) || []).forEach(function (cell) {
    const m = /\(([+-])[\d,]+\) +(\S+)/u.exec(cell);
    assert.strictEqual(m[2], m[1] === '+' ? '🔴' : '🟢', 'dot for ' + cell + ' in: ' + line);
  });
  assert(!/⚪/.test(line), 'an unchanged container has no dot: ' + line);
});
countBlocks.forEach(assertAligned);
assert(!/piles grew · /.test(count), 'the legend line is gone');

// A count with no earlier count: no Change column, no moved lines.
const lone = { config: { counts: 4 }, areas: { EOL: { 2: 300 }, Sort: { 2: 1200 } } };
const loneText = context.slackCountText('2026-11-24', 'FHN', lone, '2');
assert(!/Cleared|Grew|Change/.test(loneText), 'single count has nothing to compare');
blocks(loneText).forEach(assertAligned);

// Shift handoff: Days EOS -> Nights SOS.
const rows = [['Transfer Out Dock', 300, 225], ['EOL', 700, 750], ['Inbound Dock', 2800, 2745],
  ['Jackpot', 1800, 1800], ['RME Amnesty', 150, 150], ['RPND', 1075, 1010], ['Sort', 2065, 2065]]
  .map(function (r) { return { area: r[0], from: r[1], to: r[2], delta: r[2] - r[1] }; });
const handoff = context.slackHandoffText({
  fromShift: { date: '2026-11-24', code: 'FHD' }, toShift: { date: '2026-11-24', code: 'FHN' },
  from: { slot: '4', label: 'EOS', total: 8890 }, to: { slot: '1', label: 'SOS', total: 8745 },
  delta: -145, gap: '1h 05m', rows: rows
});
const handoffLines = handoff.split('\n');
assert.strictEqual(handoffLines[0], '*SITE1 Piles · Shift handoff: FH Days → FH Nights · 2026-11-24*');
assert.strictEqual(handoffLines[1], 'Piles *down 145* between Days EOS (8,890) and Nights SOS (8,745) · 1h 05m apart');
assert.strictEqual(handoffLines[2], '🟢 Cleared: Transfer Out Dock -75 · RPND -65 · Inbound Dock -55');
assert.strictEqual(handoffLines[3], '🔴 Grew: EOL +50');
const handoffBlocks = blocks(handoff);
assert.strictEqual(handoffBlocks[0].lines[0], 'Area              | Days EOS | Nights SOS | Change');
assert.strictEqual(handoffBlocks[1].title, '*AREAS AT NIGHTS SOS* (change since Days EOS)');
handoffBlocks.forEach(assertAligned);

// The Slack test post: the same sample 3rd count, titled TEST, laid out like a real one.
const sample = context.slackSampleText();
const sampleLines = sample.split('\n');
assert.strictEqual(sampleLines[0], '*SITE1 Piles · TEST · FH Nights · 3rd count (C3) · 2026-11-24*');
assert(/^Test post from PS Piles 9\.9\.9 test at .+\. Sample numbers, not a live count\.$/.test(sampleLines[1]), sampleLines[1]);
assert.deepStrictEqual(sampleLines.slice(2), countLines.slice(1), 'the test post matches the real 3rd count below its title');
blocks(sample).forEach(assertAligned);

console.log('slack-format: 3rd count, single count, handoff and test posts are aligned, with dots on every change');
