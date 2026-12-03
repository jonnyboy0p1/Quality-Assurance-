const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'PS Piles.user.js'), 'utf8');
const start = source.indexOf('/* ==================== handoff integrity engine ==================== */');
const end = source.indexOf('/* ==================== handoff integrity UI ==================== */');
assert.ok(start >= 0 && end > start, 'integrity engine is embedded in installable userscript');
const values = new Map();
const context = {
  NS: 'bydaytm-', SHIFT_CODES: ['FHD', 'FHN', 'BHD', 'BHN'],
  gGet: (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
  gSet: (key, value) => values.set(key, structuredClone(value)),
  gKeys: () => [...values.keys()],
  normName: s => String(s).toLowerCase().replace(/[^a-z0-9]/g, ''),
  isoAddDays: (iso, days) => new Date(Date.parse(iso + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10),
  nextShiftOf: (date, code) => /N$/.test(code) ? {date: new Date(Date.parse(date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10), dayNight: 'Days'} : {date, dayNight: 'Nights'},
  codeFor: (date, shift) => shift === 'Nights' ? 'FHN' : 'FHD',
  Date, Math, Object, Number, String, Array, JSON, isFinite
};
vm.createContext(context);
vm.runInContext(source.slice(start, end), context);
context.integrityInputTime = local => new Date(Date.parse(local + ':00Z') + 5 * 3600000).toISOString();
const mockReport = text => ({ querySelector: () => null, querySelectorAll: () => [], body: { innerText: text } });
assert.equal(context.integrityAuditTimestamp(mockReport('Audit completed at 05:26'), '2026-10-04', 'Nights'),
  '2026-10-05T10:26:00.000Z', 'night audit after midnight belongs to the next calendar day');
assert.equal(context.integrityAuditTimestamp(mockReport('Audit completed at 09:31'), '2026-10-05', 'Days'),
  '2026-10-05T14:31:00.000Z');
assert.equal(context.integrityAuditTimestamp(mockReport('No completion time'), '2026-10-05', 'Days'), null);

const outgoing = { 'Fluid Load': 375, 'Inbound Dock': 3225, Jackpot: 2100, 'RME Amnesty Pallets': 300, RPND: 3450, Sort: 825, 'Transfer Out Dock': 825 };
const incoming = { 'Fluid': 500, 'IB Dock': 4350, JP: 2100, Amnesty: 450, RPND: 3525, Sort: 1745, 'TO Dock': 1425 };
function audit(date, code, slot, timestamp, areas) {
  return {auditId: `${date}~${code}~${slot}`, date, shift: code, auditNumber: slot,
    timestamp, completed: true, total: Object.values(areas).reduce((a, b) => a + b, 0), areas};
}
const out = audit('2026-10-04', 'FHN', '4', '2026-10-05T10:26:00Z', outgoing);
const inn = audit('2026-10-05', 'FHD', '1', '2026-10-05T14:31:00Z', incoming);
const result = context.integrityCompute(out, inn, [], context.INTEGRITY_DEFAULTS, 'SITE1');
assert.equal(result.rawVariance, 2995);
assert.equal(result.elapsedMinutes, 245);
assert.equal(result.observedRate, 733.469387755102);
assert.equal(result.rawVariancePercent.toFixed(2), '26.98');
assert.equal(result.areas.reduce((sum, row) => sum + row.delta, 0), 2995);
assert.equal(result.areas.find(row => row.area === 'Inbound Dock').delta, 1125);
assert.equal(result.areas.find(row => row.area === 'Sort').delta, 920);
assert.equal(result.areas.find(row => row.area === 'Transfer Out Dock').delta, 600);
assert.equal(result.topDrivers.slice(0, 3).reduce((sum, row) => sum + row.delta, 0), 2645);
assert.equal(result.reconciliationStatus, 'CRITICAL');

const laterNumberEarlierTime = audit('2026-10-04', 'FHN', '5', '2026-10-05T09:00:00Z', outgoing);
assert.equal(context.integrityPickAudit([laterNumberEarlierTime, out], 'last').auditId, out.auditId,
  'latest timestamp wins over highest audit number');
assert.equal(context.integrityPickAudit([inn, audit('2026-10-05', 'FHD', '2', '2026-10-05T13:00:00Z', incoming)], 'first').auditNumber, '2',
  'earliest timestamp wins over lowest audit number');

const missing = structuredClone(inn); delete missing.areas.Sort;
assert.equal(context.integrityCompute(out, missing, [], context.INTEGRITY_DEFAULTS, 'SITE1').reconciliationStatus, 'INSUFFICIENT_DATA');
const duplicate = structuredClone(inn); duplicate.areas['Inbound Dock'] = 1;
assert.equal(context.integrityCompute(out, duplicate, [], context.INTEGRITY_DEFAULTS, 'SITE1').reconciliationStatus, 'INSUFFICIENT_DATA');
const noTimestamp = structuredClone(inn); noTimestamp.timestamp = null;
const untimed = context.integrityCompute(out, noTimestamp, [], context.INTEGRITY_DEFAULTS, 'SITE1');
assert.equal(untimed.rawVariance, 2995, 'completed count comparison survives missing source time');
assert.equal(untimed.elapsedMinutes, null, 'unavailable source time does not invent a gap');
assert.equal(untimed.observedRate, null, 'unavailable source time does not invent a rate');
assert.match(untimed.issues.join(' '), /time unavailable.*audit number/i);
const untimedOut = structuredClone(out); untimedOut.timestamp = null;
assert.equal(context.integrityPickAudit([audit('2026-10-04', 'FHN', '2', null, outgoing), untimedOut], 'last').auditNumber,
  '4', 'latest completed audit falls back to audit number when the site has no times');

const events = [
  {eventType: 'DOWNSTACK_ADDED', area: 'Inbound Dock', amount: 1200, timestamp: '2026-10-05T12:00:00Z'},
  {eventType: 'PROCESSED', area: 'Sort', amount: 500, timestamp: '2026-10-05T13:00:00Z'}
];
const reconciled = context.integrityCompute(out, inn, events, context.INTEGRITY_DEFAULTS, 'SITE1');
assert.equal(reconciled.knownAdds, 1200);
assert.equal(reconciled.knownReductions, 500);
assert.equal(reconciled.expectedIncoming, 11800);
assert.equal(reconciled.unexplainedVariance, 2295);
const transferred = context.integrityCompute(out, inn, [{eventType: 'AREA_TRANSFER', area: 'Sort',
  toArea: 'Inbound Dock', amount: 100, timestamp: '2026-10-05T12:00:00Z'}], context.INTEGRITY_DEFAULTS, 'SITE1');
assert.equal(transferred.expectedIncoming, 11100, 'internal transfers preserve the building total');
assert.equal(transferred.areas.find(row => row.area === 'Sort').expected, 725);
assert.equal(transferred.areas.find(row => row.area === 'Inbound Dock').expected, 3325);
const outOfGap = context.integrityCompute(out, inn, [{eventType: 'DOWNSTACK_ADDED', area: 'Sort',
  amount: 100, timestamp: '2026-10-05T15:00:00Z'}], context.INTEGRITY_DEFAULTS, 'SITE1');
assert.equal(outOfGap.expectedIncoming, 11100);
assert.ok(outOfGap.issues.includes('Movement event outside audit interval ignored'));

const sourceReport = {areaRows: Object.entries(outgoing).map(([area, adjusted]) =>
  ({area, location: area, adjusted, total: adjusted + 10}))};
const snapshot = context.integrityFromReport(sourceReport, '2026-10-04', 'FHN', '4', true, out.timestamp);
assert.equal(snapshot.total, 11100, 'uses Adjusted Total, not raw Total');
assert.equal(snapshot.areas['Fluid Load'], 375);
const realAreaReport = {integrityAreaRows: Object.entries(outgoing).map(([area, adjusted]) =>
  ({area, adjusted, total: adjusted + 10})), integrityAdjustedTotal: 11100, areaRows: []};
const realSnapshot = context.integrityFromReport(realAreaReport, '2026-10-04', 'FHN', '4', true, null);
assert.equal(realSnapshot.total, 11100, 'uses Area Breakdown adjusted total from the real report layout');
assert.equal(realSnapshot.areas['Inbound Dock'], 3225);
assert.equal(realSnapshot.issues.length, 0);
assert.equal(context.integrityFromReport({areaRows: [{area: 'Sort', location: 'Sort', total: 5, adjusted: null}]},
  '2026-10-04', 'FHN', '1', true, out.timestamp).issues.includes('Adjusted Total missing'), true);
const mismatchReport = structuredClone(sourceReport);
mismatchReport.areaRows.push({area: 'Grand Total', location: '', adjusted: 11200, total: 11270});
assert.equal(context.integrityAuditIssues(context.integrityFromReport(mismatchReport,
  '2026-10-04', 'FHN', '4', true, out.timestamp)).includes('AUDIT STRUCTURE MISMATCH'), true,
  'source adjusted grand total must agree with seven area subtotals');

context.integrityCapture(out, 'source');
const corrected = structuredClone(out); corrected.areas.Sort = 25; corrected.total = 10300;
context.integrityCapture(corrected, 'source');
const history = values.get('bydaytm-integrity-audit-' + out.auditId);
assert.equal(history.revisions.length, 2);
assert.equal(history.revisions[0].total, 11100);
assert.equal(history.revisions[1].total, 10300);
assert.equal(history.revisions[1].total - history.revisions[0].total, -800);
context.integrityCapture(corrected, 'source');
assert.equal(values.get('bydaytm-integrity-audit-' + out.auditId).revisions.length, 2,
  'repeat pulls do not invent corrections');
context.integrityCapture(inn, 'count-portal');
const manual = structuredClone(inn); manual.areas.Sort += 100; manual.total += 100;
context.integrityCapture(manual, 'Joña', 'Verified recount');
context.integrityCapture(inn, 'count-portal');
assert.equal(values.get('bydaytm-integrity-audit-' + inn.auditId).revisions.length, 2,
  'an unchanged source pull must not overwrite a manual correction');
assert.equal(values.get('bydaytm-integrity-audit-' + inn.auditId).revisions.at(-1).total, 14195);

const patternRecords = [0, 1, 2].map(n => ({ ...result, handoffId: `2026-10-0${n + 1}~FHN`,
  date: `2026-10-0${n + 1}`, outgoingShift: 'FHN', incomingShift: 'FHD' }));
const shortAudit = audit('2026-10-04', 'FHN', '3', '2026-10-05T10:24:00Z', outgoing);
const patterns = context.integrityPatterns(patternRecords,
  [history, {auditId: shortAudit.auditId, revisions: [shortAudit]},
    {auditId: 'missing', revisions: [missing]}], context.INTEGRITY_DEFAULTS, '2026-10');
const findings = patterns.map(window => window.findings.join(' ')).join(' ');
assert.match(findings, /consistent positive/i);
assert.match(findings, /recurring area/i);
assert.match(findings, /repeated unresolved/i);
assert.match(findings, /audit corrections/i);
assert.match(findings, /missing areas/i);
assert.match(findings, /short audit interval/i);

const reviewRecords = [
  {...result, handoffId: '2026-10-04~FHN', date: '2026-10-04', outgoingShift: 'FHN', incomingShift: 'FHD'},
  {...result, handoffId: '2026-10-05~FHD', date: '2026-10-05', outgoingShift: 'FHD', incomingShift: 'FHN',
    rawVariance: -500, unexplainedVariance: -300, reconciliationStatus: 'REVIEW'},
  {...result, handoffId: '2026-10-06~FHN', date: '2026-10-06', outgoingShift: 'FHN', incomingShift: 'FHD',
    rawVariance: 1000, unexplainedVariance: 800, reconciliationStatus: 'UNRESOLVED'}
];
const dayView = context.integrityReviewData(reviewRecords, '2026-10-05', 'day', 'all', 'either');
assert.equal(dayView.records.length, 1);
assert.equal(dayView.totals.netVariance, -500);
const weekView = context.integrityReviewData(reviewRecords, '2026-10-05', 'week', 'all', 'either');
assert.equal(weekView.start, '2026-10-04');
assert.equal(weekView.end, '2026-10-10');
assert.equal(weekView.records.length, 3);
assert.equal(weekView.totals.netVariance, 3495);
assert.equal(weekView.totals.absoluteVariance, 4495);
assert.equal(weekView.daily.length, 3);
assert.equal(weekView.weekly.find(row => row.start === '2026-10-04').count, 3);
const shiftView = context.integrityReviewData(reviewRecords, '2026-10-05', 'week', 'FHN', 'outgoing');
assert.equal(shiftView.records.length, 2);
assert.equal(shiftView.totals.netVariance, 3995);
const receivedView = context.integrityReviewData(reviewRecords, '2026-10-05', 'week', 'FHN', 'incoming');
assert.equal(receivedView.records.length, 1);
assert.equal(receivedView.totals.netVariance, -500);

// Count times come from the report's photo stamps (Central wall time) and its "Complete by" line.
const photoReport = (stamps, text) => ({
  querySelectorAll: selector => selector === 'img[data-title]'
    ? stamps.map(stamp => ({ getAttribute: () => stamp })) : [],
  body: { innerText: text }
});
assert.deepEqual(JSON.parse(JSON.stringify(context.reportCountTimes(photoReport(
  ['2026-10-05 17:10:00', '2026-10-05 15:58:30', 'not a time', '2026-10-05 16:05:43'],
  '2026-10-05 Days Audit #4\nAudit Is Complete by adriaroo\nDepartment Overview')))),
  { start: '2026-10-05T20:58:30.000Z', end: '2026-10-05T22:10:00.000Z', photos: 3, by: 'adriaroo' },
  'first and last photo bracket the count; the completer is named');
assert.deepEqual(JSON.parse(JSON.stringify(context.reportCountTimes(photoReport([], 'Audit Is Incomplete')))),
  { start: null, end: null, photos: 0, by: null }, 'a report without photos has no count times');

// Re-reading an untimed source audit only to add its photo time is not an audit correction.
const untimedEos = audit('2026-10-06', 'FHD', '4', null, outgoing);
context.integrityCapture(untimedEos, 'count-portal');
context.integrityCapture(Object.assign({}, untimedEos, { timestamp: '2026-10-06T22:10:00.000Z' }), 'count-portal');
const filled = values.get('bydaytm-integrity-audit-2026-10-06~FHD~4');
assert.equal(filled.revisions.length, 1, 'the photo time fills the original revision');
assert.equal(filled.revisions[0].timestamp, '2026-10-06T22:10:00.000Z');
context.integrityCapture(Object.assign({}, untimedEos, { timestamp: '2026-10-06T22:10:00.000Z', total: untimedEos.total + 75 }), 'count-portal');
assert.equal(values.get('bydaytm-integrity-audit-2026-10-06~FHD~4').revisions.length, 2, 'a changed count is still a new revision');

console.log('Handoff integrity acceptance, validation, movement, and immutable history checks passed.');
