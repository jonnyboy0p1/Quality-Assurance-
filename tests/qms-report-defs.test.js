'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const reports = require('../qms-report-defs');

test('detectSource identifies each QMS report from its exact pathname', () => {
  const cases = [
    ['https://quality-reports.apphub.example.org/reports/frx', 'frx'],
    ['https://quality-reports.apphub.example.org/reports/ppa', 'qms-ppa'],
    ['https://quality-reports.apphub.example.org/reports/mr', 'qms-mr'],
    ['https://quality-reports.apphub.example.org/reports/epp', 'qms-epp']
  ];

  for (const [url, expected] of cases) {
    assert.equal(reports.detectSource(url), expected, url);
  }
  assert.equal(reports.detectSource('https://example.com/reports/frx'), null);
});

test('parsePageText reads FRX headline metrics without confusing chart values', () => {
  const text = `
    Compliance Metrics — SITE1
    Total Cartons
    6,949
    Total Eligible Cartons
    1,038
    Palletized loads only
    Missing Labels
    16
    Compliant
    1,022
    Eligible Rate
    98.46 %
    Compliant / eligible
    Queried: 1:21:58 AM CDT
    Compliant (1022)
    Missing Label (16)
  `;

  assert.deepEqual(reports.parsePageText('frx', text), {
    kind: 'frx',
    totalCartons: 6949,
    totalEligible: 1038,
    missingLabels: 16,
    compliant: 1022,
    compliancePct: 98.46,
    queriedAt: '1:21:58 AM CDT'
  });
});

test('parsePageText reads PPA headline metrics', () => {
  const text = `
    Compliance Metrics — SITE1
    Total Pallets
    103
    Non-Compliant
    0
    Compliant
    103
    Compliance Rate
    100 %
    Queried: 1:21:49 AM CDT
  `;

  assert.deepEqual(reports.parsePageText('qms-ppa', text), {
    kind: 'qms-ppa',
    totalPallets: 103,
    nonCompliant: 0,
    compliant: 103,
    compliancePct: 100,
    queriedAt: '1:21:49 AM CDT'
  });
});

test('parsePageText reads Defects headline counts and rates', () => {
  const text = `
    Defect Metrics — SITE1
    Total Events
    6,967
    Multi-Reads
    73
    Multi-Read Rate
    1.05 %
    Multi-reads / total events
    No csX
    77
    No csX Rate
    1.11 %
    No csX / total events
    Wrong FRX
    20
    Wrong FRX Rate (partial)
    1.81 %
    Wrong FRX / judged cartons
    Wrong-FRX judged 1,102 of 6,967 cartons (15.82% coverage) — 2,809 could not be judged (no comparable identity on the pallet).
    Queried: 1:22:08 AM CDT
  `;

  assert.deepEqual(reports.parsePageText('qms-mr', text), {
    kind: 'qms-mr',
    totalEvents: 6967,
    multiReads: 73,
    multiReadPct: 1.05,
    noCsx: 77,
    noCsxPct: 1.11,
    wrongFrx: 20,
    wrongFrxPct: 1.81,
    judgedCartons: 1102,
    judgedCoveragePct: 15.82,
    unjudgedCartons: 2809,
    queriedAt: '1:22:08 AM CDT'
  });
});

test('parsePageText reads EPP headline metrics instead of hourly table values', () => {
  const text = `
    EPP Compliance — SITE1
    Pallets with ISA attached vs total pallets processed
    Total Pallets
    697
    Missing ISA
    236
    With ISA
    461
    EPP Compliance
    66.1 %
    Queried: 1:16:50 AM · Target: ≥ 95%
    Hourly Breakdown
    01:00 AM 64 21 43 32.8 %
  `;

  assert.deepEqual(reports.parsePageText('qms-epp', text), {
    kind: 'qms-epp',
    totalPallets: 697,
    missingIsa: 236,
    withIsa: 461,
    compliancePct: 66.1,
    queriedAt: '1:16:50 AM'
  });
});

test('metricsReady requires the defining headline fields for each report', () => {
  assert.equal(reports.metricsReady('frx', { totalEligible: 10, compliant: 9, compliancePct: 90 }), true);
  assert.equal(reports.metricsReady('qms-ppa', { totalPallets: 10, compliancePct: 100 }), true);
  assert.equal(reports.metricsReady('qms-mr', { totalEvents: 10, multiReads: 1, noCsx: 0 }), true);
  assert.equal(reports.metricsReady('qms-epp', { totalPallets: 10, withIsa: 9, compliancePct: 90 }), true);
  assert.equal(reports.metricsReady('qms-epp', { totalPallets: 10 }), false);
});
