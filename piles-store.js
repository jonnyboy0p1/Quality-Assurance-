'use strict';

const fs = require('fs');
const path = require('path');

const STORE_FILE = path.join(__dirname, 'piles-store.json');
// Keep ~4 months so Avg-for-all-4 / monthly logs can still pull last month.
const CUTOFF_DAYS = 120;

function normAuditShift(s) {
  return /night/i.test(String(s || '')) ? 'Nights' : 'Days';
}

function auditKey(data) {
  if (!data || !data.auditDate || data.auditNumber === null || data.auditNumber === undefined) {
    return null;
  }
  return [data.auditDate, normAuditShift(data.auditShift), String(data.auditNumber)].join('|');
}

function loadPilesStore() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const d = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      return { audits: d.audits || {}, piles: d.piles || null };
    }
  } catch (e) {
    console.warn('[piles] load failed:', e.message);
  }
  return { audits: {}, piles: null };
}

function savePilesStore(audits, piles) {
  fs.writeFileSync(STORE_FILE, JSON.stringify({
    audits: audits || {},
    piles: piles || null,
    savedAt: new Date().toISOString()
  }, null, 2));
}

function pruneAudits(audits) {
  const cutoff = Date.now() - CUTOFF_DAYS * 86400000;
  Object.keys(audits || {}).forEach(k => {
    const d = new Date(k.split('|')[0] + 'T00:00:00');
    if (!isNaN(d.getTime()) && d.getTime() < cutoff) delete audits[k];
  });
}

/** Replay quality-log jsonl — keeps newest payload per audit key. */
function ingestPilesLogs(logDir, audits) {
  if (!fs.existsSync(logDir)) return 0;
  let merged = 0;
  const files = fs.readdirSync(logDir).filter(f => f.endsWith('.jsonl')).sort();
  files.forEach(file => {
    fs.readFileSync(path.join(logDir, file), 'utf8').split('\n').forEach(line => {
      if (!line.trim()) return;
      try {
        const row = JSON.parse(line);
        if (row.source !== 'piles') return;
        const payload = row.payload || {};
        const data = payload.data;
        if (!data || !data.report) return;
        const key = auditKey(data);
        if (!key) return;
        const receivedAt = row.ts || payload.timestamp || new Date().toISOString();
        const prev = audits[key];
        const prevTs = prev && (prev.receivedAt || prev.timestamp || '');
        if (!prev || String(receivedAt) >= String(prevTs)) {
          audits[key] = {
            key,
            data,
            shift: payload.shift,
            timestamp: payload.timestamp,
            receivedAt
          };
          merged++;
        }
      } catch (e) { /* skip malformed line */ }
    });
  });
  return merged;
}

function latestPilesEntry(audits) {
  let best = null;
  Object.keys(audits || {}).forEach(k => {
    const e = audits[k];
    const ts = e && (e.receivedAt || e.timestamp);
    if (!ts) return;
    if (!best || String(ts) > String(best.receivedAt || best.timestamp || '')) best = e;
  });
  return best;
}

module.exports = {
  auditKey,
  loadPilesStore,
  savePilesStore,
  pruneAudits,
  ingestPilesLogs,
  latestPilesEntry,
  normAuditShift
};
