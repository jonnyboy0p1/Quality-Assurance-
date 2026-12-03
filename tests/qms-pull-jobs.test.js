'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jobs = require('../qms-pull-jobs');

test('createPullGroup creates one independently claimable job per report', () => {
  const group = jobs.createPullGroup({
    shiftDay: '2026-09-02',
    corners: ['FHN'],
    now: '2026-09-03T06:30:00.000Z'
  });

  assert.equal(group.totalReports, 4);
  assert.deepEqual(Object.keys(group.jobs), ['frx', 'qms-ppa', 'qms-mr', 'qms-epp']);
  assert.deepEqual(group.jobs['qms-mr'].items, [{ shiftDay: '2026-09-02', corner: 'FHN' }]);
});

test('claimJob gives a report job to only one active worker', () => {
  const group = jobs.createPullGroup({ shiftDay: '2026-09-02', corners: ['FHN'], now: '2026-09-03T06:30:00.000Z' });
  const first = jobs.claimJob(group, 'qms-epp', 'worker-a', '2026-09-03T06:30:01.000Z');
  const second = jobs.claimJob(group, 'qms-epp', 'worker-b', '2026-09-03T06:30:02.000Z');

  assert.equal(first.claimed, true);
  assert.equal(second.claimed, false);
  assert.equal(group.jobs['qms-epp'].workerId, 'worker-a');
});

test('ackJob completes the group only after all four reports finish', () => {
  const group = jobs.createPullGroup({ shiftDay: '2026-09-02', corners: ['FHN'], now: '2026-09-03T06:30:00.000Z' });
  for (const [index, kind] of jobs.REPORT_KINDS.entries()) {
    jobs.claimJob(group, kind, `worker-${index}`, `2026-09-03T06:30:0${index + 1}.000Z`);
    jobs.ackJob(group, { kind, workerId: `worker-${index}`, status: 'done', done: 1, total: 1 }, `2026-09-03T06:31:0${index + 1}.000Z`);
  }

  assert.equal(group.status, 'done');
  assert.equal(group.completedReports, 4);
});

test('ackJob records one report error without hiding successful reports', () => {
  const group = jobs.createPullGroup({ shiftDay: '2026-09-02', corners: ['FHN'], now: '2026-09-03T06:30:00.000Z' });
  jobs.claimJob(group, 'frx', 'worker-a', '2026-09-03T06:30:01.000Z');
  jobs.ackJob(group, { kind: 'frx', workerId: 'worker-a', status: 'done', done: 1, total: 1 }, '2026-09-03T06:31:01.000Z');
  jobs.claimJob(group, 'qms-mr', 'worker-b', '2026-09-03T06:30:02.000Z');
  jobs.ackJob(group, { kind: 'qms-mr', workerId: 'worker-b', status: 'error', error: 'range failed' }, '2026-09-03T06:31:02.000Z');

  assert.equal(group.jobs.frx.status, 'done');
  assert.equal(group.jobs['qms-mr'].status, 'error');
  assert.equal(group.jobs['qms-mr'].error, 'range failed');
  assert.equal(group.status, 'running');
});
