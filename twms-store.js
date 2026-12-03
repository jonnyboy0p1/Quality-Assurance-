'use strict';

const fs = require('fs');
const path = require('path');
const tp = require('./twms-periods');

const STORE_FILE = path.join(__dirname, 'twms-store.json');
const CUTOFF_DAYS = 14;

function loadTwmsStore() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('[twms] load failed:', e.message);
  }
  return { byPeriod: {} };
}

function saveTwmsStore(store) {
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
}

function pruneTwmsStore(store) {
  const cutoff = Date.now() - CUTOFF_DAYS * 86400000;
  Object.keys(store.byPeriod || {}).forEach(k => {
    const e = store.byPeriod[k];
    const ts = e && (e.updatedAt || e.receivedAt);
    if (ts && new Date(ts).getTime() < cutoff) delete store.byPeriod[k];
  });
}

function twmsRichness(data) {
  if (!data || !data.twmsReport) return 0;
  const st = data.twmsReport.stations || [];
  const hasMetrics = st.some(s => (s.totalSorted || 0) > 0 || (s.missedSorts || 0) > 0);
  const n = st.filter(s => s.pct != null).length;
  return (data.source === 'quicksight' ? 1000 : 0) + (hasMetrics ? 500 : 0) + n;
}

function attachPeriod(data, timestamp) {
  if (!data) return data;
  if (data.period && data.period.id) return data;
  const met = data.met !== false;
  const period = tp.resolveTwmsPeriod(timestamp ? new Date(timestamp).getTime() : Date.now(), met);
  data.period = period;
  data.periodKey = tp.periodStoreKey(period);
  return data;
}

  function mergeTwmsPost(store, entry) {
    const data = attachPeriod(entry.data, entry.timestamp);
    entry.data = data;

    const key = data.periodKey || tp.periodStoreKey(data.period);
    if (!key) {
      return { key: null, entry, skipped: false, gap: true };
    }

  store.byPeriod = store.byPeriod || {};
  const bucket = store.byPeriod[key] || {
    key,
    shiftDay: data.period.shiftDay,
    shiftCode: data.period.shiftCode,
    periodId: data.period.id,
    quicksight: null,
    robomonitor: null
  };

  const src = data.source || 'unknown';
  const prev = bucket[src];
  if (prev && twmsRichness(prev.data) > twmsRichness(data)) {
    return { key, entry, skipped: true, reason: 'richer ' + src + ' already stored' };
  }

  bucket[src] = entry;
  bucket.merged = tp.mergePeriodBucket(bucket);
  bucket.updatedAt = entry.receivedAt || new Date().toISOString();
  store.byPeriod[key] = bucket;
  pruneTwmsStore(store);
  saveTwmsStore(store);
  return { key, entry, skipped: false, bucket };
}

function listTwmsPeriods(store, shiftDay, shiftCode) {
  const out = [];
  Object.keys(store.byPeriod || {}).forEach(k => {
    const b = store.byPeriod[k];
    if (shiftDay && b.shiftDay !== shiftDay) return;
    if (shiftCode && b.shiftCode !== shiftCode) return;
    out.push(b);
  });
  return out.sort((a, b) => {
    const o = { P1: 1, P2: 2, P3: 3 };
    return (o[a.periodId] || 9) - (o[b.periodId] || 9);
  });
}

module.exports = {
  loadTwmsStore,
  saveTwmsStore,
  mergeTwmsPost,
  attachPeriod,
  listTwmsPeriods,
  twmsRichness
};
