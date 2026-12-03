'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const compliance = require('../qms-compliance');

function freshStore() {
  return {
    frxByKey: {},
    qmsPpaByKey: {},
    qmsMrByKey: {},
    qmsEppByKey: {},
    updatedAt: null
  };
}

test('importJson stores Defects metrics under the selected shift key', () => {
  const store = freshStore();
  const result = compliance.importJson('qms-mr', {
    shiftDay: '2026-09-02',
    shift: 'FHN',
    metrics: {
      totalEvents: 6967,
      multiReads: 73,
      multiReadPct: 1.05,
      noCsx: 77,
      noCsxPct: 1.11,
      wrongFrx: 20,
      wrongFrxPct: 1.81,
      judgedCartons: 1102,
      judgedCoveragePct: 15.82,
      unjudgedCartons: 2809
    }
  }, store);

  assert.equal(result.merged, 1);
  assert.equal(store.qmsMrByKey['2026-09-02|FHN'].data.metrics.wrongFrx, 20);
});

test('importJson stores QMS EPP separately from housed EPP metrics', () => {
  const store = freshStore();
  store.eppByKey = { '2026-09-06|FHN': { existing: true } };
  const result = compliance.importJson('qms-epp', {
    shiftDay: '2026-09-02',
    shift: 'FHN',
    metrics: {
      totalPallets: 697,
      missingIsa: 236,
      withIsa: 461,
      compliancePct: 66.1
    }
  }, store);

  assert.equal(result.merged, 1);
  assert.equal(store.qmsEppByKey['2026-09-02|FHN'].data.metrics.withIsa, 461);
  assert.deepEqual(store.eppByKey, { '2026-09-06|FHN': { existing: true } });
});

test('summarize reports counts for all four QMS maps', () => {
  const store = freshStore();
  store.frxByKey.a = {};
  store.qmsPpaByKey.a = {};
  store.qmsMrByKey.a = {};
  store.qmsEppByKey.a = {};
  assert.deepEqual(compliance.summarize(store), {
    frxKeys: 1,
    qmsPpaKeys: 1,
    qmsMrKeys: 1,
    qmsEppKeys: 1,
    updatedAt: null
  });
});
