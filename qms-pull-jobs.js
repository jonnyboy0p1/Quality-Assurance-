'use strict';

const reports = require('./qms-report-defs');
const REPORT_KINDS = reports.REPORT_KINDS.slice();
const LEASE_MS = 180000;

function isoNow(now) {
  const date = now == null ? new Date() : new Date(now);
  return date.toISOString();
}

function unique(values) {
  return Array.from(new Set((values || []).filter(Boolean)));
}

function updateSummary(group, now) {
  const list = Object.values(group.jobs || {});
  const terminal = list.filter((job) => job.status === 'done' || job.status === 'error');
  const errors = list.filter((job) => job.status === 'error');
  group.completedReports = terminal.length;
  if (terminal.length === list.length && list.length) group.status = errors.length ? 'partial' : 'done';
  else if (list.some((job) => job.status === 'running' || job.status === 'done' || job.status === 'error')) group.status = 'running';
  else group.status = 'pending';
  group.updatedAt = isoNow(now);
  return group;
}

function createPullGroup(options) {
  const opts = options || {};
  const requestedAt = isoNow(opts.now);
  const days = unique(opts.days && opts.days.length ? opts.days.map(String) : [String(opts.shiftDay || '')]);
  const corners = unique(opts.corners || []);
  const kinds = unique(opts.kinds && opts.kinds.length
    ? opts.kinds.map(reports.normalizeKind).filter(Boolean)
    : REPORT_KINDS);
  const items = [];
  days.forEach((shiftDay) => corners.forEach((corner) => items.push({ shiftDay: shiftDay, corner: corner })));
  const id = 'qms-group-' + new Date(requestedAt).getTime();
  const group = {
    id: id,
    action: 'qms-pull-group',
    status: 'pending',
    shiftDay: days[0] || null,
    days: days,
    corners: corners,
    kinds: kinds,
    met: !!opts.met,
    requestedAt: requestedAt,
    updatedAt: requestedAt,
    totalReports: kinds.length,
    completedReports: 0,
    jobs: {}
  };
  kinds.forEach((kind) => {
    group.jobs[kind] = {
      id: id + ':' + kind,
      groupId: id,
      kind: kind,
      status: 'pending',
      items: items.map((item) => ({ shiftDay: item.shiftDay, corner: item.corner })),
      done: 0,
      total: items.length,
      workerId: null,
      leaseUntil: null,
      error: null
    };
  });
  return group;
}

function claimJob(group, value, workerId, now) {
  const kind = reports.normalizeKind(value);
  const job = group && kind && group.jobs && group.jobs[kind];
  if (!job || !workerId || job.status === 'done' || job.status === 'error') return { claimed: false, job: job || null };
  const at = new Date(isoNow(now)).getTime();
  const leaseExpired = job.status === 'running' && (!job.leaseUntil || new Date(job.leaseUntil).getTime() <= at);
  if (job.status === 'running' && job.workerId !== workerId && !leaseExpired) return { claimed: false, job: job };
  job.status = 'running';
  job.workerId = workerId;
  job.startedAt = job.startedAt || isoNow(now);
  job.leaseUntil = new Date(at + LEASE_MS).toISOString();
  updateSummary(group, now);
  return { claimed: true, job: job };
}

function ackJob(group, payload, now) {
  const p = payload || {};
  const kind = reports.normalizeKind(p.kind);
  const job = group && kind && group.jobs && group.jobs[kind];
  if (!job) return { ok: false, reason: 'job-not-found' };
  if (job.workerId && p.workerId && job.workerId !== p.workerId) return { ok: false, reason: 'worker-mismatch' };
  const status = String(p.status || 'progress');
  if (status === 'done' || status === 'error') {
    job.status = status;
    job.done = status === 'done' ? (Number(p.done) || job.total) : (Number(p.done) || job.done || 0);
    job.error = status === 'error' ? String(p.error || 'Unknown error') : null;
    job.finishedAt = isoNow(now);
    job.leaseUntil = null;
  } else {
    job.status = 'running';
    job.done = Number(p.done) || 0;
    job.total = Number(p.total) || job.total;
    job.leaseUntil = new Date(new Date(isoNow(now)).getTime() + LEASE_MS).toISOString();
  }
  updateSummary(group, now);
  return { ok: true, job: job, group: group };
}

function isTerminal(group) {
  return !!group && (group.status === 'done' || group.status === 'partial');
}

module.exports = {
  REPORT_KINDS,
  LEASE_MS,
  createPullGroup,
  claimJob,
  ackJob,
  updateSummary,
  isTerminal
};
