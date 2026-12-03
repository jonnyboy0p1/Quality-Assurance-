'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shifts = require('../qms-shifts');

test('qmsUrl maps every supported report to its AppHub URL', () => {
  assert.equal(shifts.qmsUrl('frx'), 'https://quality-reports.apphub.example.org/reports/frx');
  assert.equal(shifts.qmsUrl('qms-ppa'), 'https://quality-reports.apphub.example.org/reports/ppa');
  assert.equal(shifts.qmsUrl('qms-mr'), 'https://quality-reports.apphub.example.org/reports/mr');
  assert.equal(shifts.qmsUrl('qms-epp'), 'https://quality-reports.apphub.example.org/reports/epp');
});

test('Wednesday is scheduled for both front half and back half', () => {
  assert.deepEqual(shifts.halvesForShiftDay('2026-09-02'), ['FH', 'BH']);
  assert.equal(shifts.isShiftScheduled('FHN', '2026-09-02'), true);
  assert.equal(shifts.isShiftScheduled('BHN', '2026-09-02'), true);
});

test('FHN remains the personal default during the Wednesday night overlap', () => {
  assert.equal(shifts.autoShiftCode(new Date('2026-09-03T01:00:00-05:00')), 'FHN');
});

test('shift windows keep the requested CT boundaries', () => {
  const day = shifts.qmsPickerFields('FHD', '2026-09-01', false);
  const night = shifts.qmsPickerFields('FHN', '2026-09-01', false);
  assert.equal(day.startTime, '07:00:00');
  assert.equal(day.endTime, '17:30:00');
  assert.equal(night.startTime, '19:00:00');
  assert.equal(night.endTime, '05:30:00');
  assert.equal(night.endDate, '2026/09/02');
});
